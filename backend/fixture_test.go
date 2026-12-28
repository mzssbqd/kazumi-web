package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// This adapter exists only in a test binary. All fixture traffic, including
// direct metadata and media transports, is restricted to one loopback server.
func TestParityServer(t *testing.T) {
	port := os.Getenv("PARITY_PORT")
	if port == "" {
		t.Skip("started by test/go-parity.mjs")
	}
	configureParallelism()
	n, err := strconv.Atoi(port)
	if err != nil || n <= 0 || n > 65535 {
		t.Fatal("invalid port")
	}
	dir := os.Getenv("PARITY_DIR")
	if !filepath.IsAbs(dir) {
		t.Fatal("invalid test directory")
	}
	const origin = "https://player.example.org"
	c := config{origin: origin, official: true}
	if os.Getenv("PARITY_SIGNED") == "1" {
		c.dandanID = "fixture"
		c.dandanKey = "fixture-secret"
	}
	ask, e := newAsk(filepath.Join(dir, "ask.sock"), dir, os.Getenv("KAZUMI_AI_SECRET"))
	if e != nil {
		t.Fatal(e)
	}
	a, e := newApp(c, "dist", "", ask)
	if e != nil {
		t.Fatal(e)
	}
	defer a.files.Close()
	base := transport()
	fake := transportFunc(func(r *http.Request) (*http.Response, error) {
		copy := r.Clone(r.Context())
		copy.Header.Set("X-Fixture-Host", r.URL.Host)
		copy.URL.Host = "127.0.0.1:" + port
		copy.Host = copy.URL.Host
		copy.URL.Scheme = "http"
		return base.RoundTrip(copy)
	})
	setup := func(a *app) {
		a.net.public = fake
		a.net.dav = fake
		a.net.remote = fake
		a.net.proxy = fake
		a.cast.rt = fake
		a.resolver.net = a.net
	}
	setup(a)
	local, e := newApp(config{}, "dist", "", &askGate{local: map[string]*modelConfig{}, rt: unixTransport(filepath.Join(dir, "ask.sock"))})
	if e != nil {
		t.Fatal(e)
	}
	defer local.files.Close()
	setup(local)
	login, e := newLogin(origin, filepath.Join(dir, "verify.sock"), dir, "", ask)
	if e != nil {
		t.Fatal(e)
	}
	if os.Getenv("PARITY_ADMIN") == "1" {
		store, e := openMembers(filepath.Join(dir, "accounts"), []string{"demo", "other"})
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { store.db.Close() })
		t.Cleanup(store.startCounters())
		login.store, login.sessionBook = store, store.sessionBook
		a.ops = store
	}
	start := func(l net.Listener, h http.Handler) {
		s := &http.Server{Handler: h}
		if service, ok := h.(*app); ok && service.ops != nil {
			l = service.ops.trackWeb(s, l)
		}
		t.Cleanup(func() { s.Close() })
		go s.Serve(l)
	}
	sock, e := listenPrivate(filepath.Join(dir, "login.sock"))
	if e != nil {
		t.Fatal(e)
	}
	start(sock, login)
	serve := func(h http.Handler) int {
		l, e := net.Listen("tcp", "127.0.0.1:0")
		if e != nil {
			t.Fatal(e)
		}
		start(l, h)
		return l.Addr().(*net.TCPAddr).Port
	}
	fmt.Printf("ready %d %d %d\n", serve(a), serve(local), runtime.GOMAXPROCS(0))
	io.Copy(io.Discard, os.Stdin)
}

func TestIsolatedChromium(t *testing.T) {
	if os.Getenv("KAZUMI_TEST_CHROMIUM") != "1" {
		t.Skip("set KAZUMI_TEST_CHROMIUM=1 for the headless browser test")
	}
	for name, markup := range map[string]string{
		"video": `<script>setTimeout(()=>{const m=document.createElement('video');m.src='/movie.mp4';document.body.append(m)},40)</script>`,
		"xhr":   `<script>fetch('/movie.mp4')</script>`,
		"frame": `<iframe src="https://frame.example.net/child"></iframe>`,
	} {
		t.Run(name, func(t *testing.T) {
			b := browserResolver{}
			b.net.public = transportFunc(func(r *http.Request) (*http.Response, error) {
				body := markup
				if r.URL.Host == "frame.example.net" {
					body = `<video src="https://video.example.org/movie.mp4"></video>`
				}
				if r.URL.Path != "/dynamic" && r.URL.Path != "/child" {
					t.Errorf("unexpected browser request: %s", r.URL.Path)
				}
				return fakeResponse(200, "text/html", "<!doctype html><body>"+body+"</body>"), nil
			})
			result, err := b.resolve(context.Background(), object{"url": "https://video.example.org/dynamic"})
			if err != nil || obj(result)["url"] != "https://video.example.org/movie.mp4" || obj(result)["hls"] != false {
				t.Fatalf("resolve: %v %v", result, err)
			}
		})
	}
}

func fakeResponse(status int, mime, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {mime}}, Body: io.NopCloser(strings.NewReader(body))}
}

// The browser suite can replace the temporary pairing state without opening
// a LAN listener. Restarting must revoke the old cookie and WSS access.
func TestBrowserPairing(t *testing.T) {
	if os.Getenv("KAZUMI_TEST_PAIR") != "1" {
		t.Skip("started by test/go-browser.mjs")
	}
	files, err := openWeb("")
	if err != nil {
		t.Fatal(err)
	}
	defer files.Close()
	var active atomic.Pointer[app]
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/trending" || r.URL.Path == "/api/calendar" {
			jsonReply(w, r, 200, []any{}, false)
			return
		}
		active.Load().ServeHTTP(w, r)
	}))
	// Browsers may probe the temporary self-signed certificate before the
	// test context accepts it. Keep TLS diagnostics with the test output.
	srv.Config.ErrorLog = log.New(t.Output(), "", 0)
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	reset := func() *pairing {
		p := newPairing("127.0.0.1", port)
		active.Store(&app{config: config{pair: p}, files: files})
		return p
	}
	pair := reset()
	srv.StartTLS()
	defer srv.Close()
	fmt.Println(pair.origin, pair.code)
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		if in.Text() != "reset" {
			t.Fatal("unknown command")
		}
		pair = reset()
		fmt.Println(pair.origin, pair.code)
	}
	if err := in.Err(); err != nil {
		t.Fatal(err)
	}
}
