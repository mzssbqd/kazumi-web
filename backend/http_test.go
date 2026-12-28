package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	assets "kazumi/web"
)

func staticResponse(a *app, method, path, coding, etag string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.Host = "127.0.0.1:4173"
	req.Header.Set("Accept-Encoding", coding)
	req.Header.Set("If-None-Match", etag)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, req)
	return w
}

func TestSiteOrigin(t *testing.T) {
	const origin = "https://player.example.org"
	if err := siteOrigin(origin); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"", origin + "/", origin + "/account", origin + "?a=1", origin + "#x", origin + ":443", "http://player.example.org", "https://user@player.example.org", "https://127.0.0.1"} {
		if siteOrigin(s) == nil {
			t.Errorf("accepted %q", s)
		}
	}
}

func TestStaticDirectoryAndEncoding(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "dist")
	if e := os.MkdirAll(filepath.Join(dir, "assets"), 0700); e != nil {
		t.Fatal(e)
	}
	var buf bytes.Buffer
	z := gzip.NewWriter(&buf)
	z.Write([]byte("const test = 1"))
	if e := z.Close(); e != nil {
		t.Fatal(e)
	}
	for name, data := range map[string]string{
		"private.txt": "secret", "dist/assets/test.js": "const test = 1", "dist/assets/test.js.gz": buf.String(),
		"dist/index.html": "<h1>home</h1>",
	} {
		if e := os.WriteFile(filepath.Join(parent, name), []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
	}
	files, e := openWeb(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer files.Close()
	a := &app{files: files}
	for _, path := range []string{"/assets", "/missing.js", "/../private.txt", "/%2e%2e/private.txt", "/assets/%5c..%5cprivate.txt", "/%00bad"} {
		if res := staticResponse(a, "GET", path, "", ""); res.Code != 404 || strings.Contains(res.Body.String(), "secret") {
			t.Fatal(path, res.Code)
		}
	}
	if runtime.GOOS != "windows" {
		if e := os.Symlink(filepath.Join(parent, "private.txt"), filepath.Join(dir, "link")); e != nil {
			t.Fatal(e)
		}
		if res := staticResponse(a, "GET", "/link", "", ""); res.Code != 404 {
			t.Fatal(res.Code)
		}
	}
	for _, encoding := range []string{"gzip", "identity", "gzip;q=0", "br, gzip;q=0.3"} {
		compressed := encoding == "gzip" || strings.HasPrefix(encoding, "br")
		res := staticResponse(a, "GET", "/assets/test.js", encoding, "")
		h := res.Header()
		if res.Code != 200 || (h.Get("Content-Encoding") == "gzip") != compressed || h.Get("Vary") != "Accept-Encoding" || !strings.Contains(h.Get("Cache-Control"), "immutable") {
			t.Fatal(h)
		}
		expected := "const test = 1"
		if compressed {
			expected = buf.String()
		}
		if res.Body.String() != expected {
			t.Fatal("wrong representation")
		}
		tag := h.Get("ETag")
		if tag == "" {
			t.Fatal("missing etag")
		}
		head := staticResponse(a, "HEAD", "/assets/test.js", encoding, "")
		if head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("Content-Length") != strconv.Itoa(len(expected)) {
			t.Fatal(head.Header())
		}
		cached := staticResponse(a, "GET", "/assets/test.js", encoding, tag)
		if cached.Code != 304 || cached.Body.Len() != 0 {
			t.Fatal("cache miss")
		}
	}
}

func TestStandaloneAssets(t *testing.T) {
	if assets.Web == nil {
		t.Skip("build with -tags=webui after npm run build")
	}
	files, e := openWeb("")
	if e != nil {
		t.Fatal(e)
	}
	defer files.Close()
	a := &app{files: files}
	// Compare the actual Vite output to the embedded service, including its
	// validators. A new hidden or nested asset must not disappear silently.
	dist := os.DirFS("../dist")
	count := 0
	e = fs.WalkDir(dist, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		original, err := fs.ReadFile(dist, name)
		if err != nil {
			return err
		}
		path := (&url.URL{Path: "/" + name}).EscapedPath()
		response := staticResponse(a, "GET", path, "identity", "")
		tag := fmt.Sprintf(`"%x"`, sha256.Sum256(original))
		if response.Code != 200 || !bytes.Equal(response.Body.Bytes(), original) || response.Header().Get("ETag") != tag {
			t.Fatalf("asset %s: status %d", name, response.Code)
		}
		cached := staticResponse(a, "GET", path, "identity", tag)
		if cached.Code != 304 || cached.Body.Len() != 0 {
			t.Fatalf("conditional GET %s", name)
		}
		count++
		return nil
	})
	if e != nil || count == 0 {
		t.Fatal(e, count)
	}
	t.Logf("checked %d files", count)
}

func TestPairOverHTTPSAndWSS(t *testing.T) {
	a := &app{}
	srv := httptest.NewUnstartedServer(a)
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	a.pair = newPairing("127.0.0.1", port)
	srv.StartTLS()
	defer srv.Close()
	client := srv.Client()
	client.Timeout = 3 * time.Second
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	call := func(path, origin, cookie, body string, code int) *http.Response {
		t.Helper()
		r, e := http.NewRequest("POST", srv.URL+path, strings.NewReader(body))
		if e != nil {
			t.Fatal(e)
		}
		r.Header.Set("Cookie", cookie)
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Kazumi", "web")
		if path == "/pair" {
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		} else {
			r.Header.Set("Content-Type", "application/json")
		}
		res, e := client.Do(r)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		data, e := io.ReadAll(res.Body)
		if e != nil || res.StatusCode != code {
			t.Fatal(path, code, res.StatusCode, string(data), e)
		}
		return res
	}
	testSocket := func(cookie string, code int) {
		t.Helper()
		dial := websocket.Dialer{TLSClientConfig: client.Transport.(*http.Transport).TLSClientConfig, HandshakeTimeout: 3 * time.Second}
		ws, r, err := dial.Dial("wss"+strings.TrimPrefix(srv.URL, "https")+"/together", http.Header{"Origin": {srv.URL}, "Cookie": {cookie}})
		if r != nil {
			defer r.Body.Close()
		}
		if ws != nil {
			defer ws.Close()
		}
		if r == nil || r.StatusCode != code || (err == nil) != (code == 101) {
			t.Fatal(code, r, err)
		}
		if code == 101 {
			ws.SetReadDeadline(time.Now().Add(2 * time.Second))
			if e := ws.WriteJSON(object{"kind": "join", "room": "local", "name": "phone", "position": position{Paused: true, Rate: 1}}); e != nil {
				t.Fatal(e)
			}
			var msg object
			if e := ws.ReadJSON(&msg); e != nil || msg["kind"] != "joined" {
				t.Fatal(msg, e)
			}
		}
	}
	call("/api/capabilities", srv.URL, "", "{}", 401)
	code := a.pair.code
	form := "code=" + strings.ToUpper(code[:4]) + "+" + code[4:8] + "-" + code[8:]
	call("/pair", "https://other.example.org", "", form, 403)
	call("/pair", srv.URL, "", "code=wrong", 401)
	testSocket("", 401)
	paired := call("/pair", srv.URL, "", form, 303)
	cookies := paired.Cookies()
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Path != "/" || cookies[0].MaxAge <= 0 {
		t.Fatal("unsafe pairing cookie")
	}
	cookie := cookies[0].Name + "=" + cookies[0].Value
	call("/api/capabilities", srv.URL, cookie, "{}", 200)
	testSocket(cookie, 101)
	a.pair.mu.Lock()
	a.pair.expires = time.Now().Add(-time.Minute)
	a.pair.mu.Unlock()
	call("/api/capabilities", srv.URL, cookie, "{}", 401)
	testSocket(cookie, 401)
	fresh := call("/pair", srv.URL, "", form, 303)
	if len(fresh.Cookies()) != 1 || fresh.Cookies()[0].Value == cookies[0].Value {
		t.Fatal("expired session was reused")
	}
	call("/api/capabilities", srv.URL, cookie, "{}", 401)
}
