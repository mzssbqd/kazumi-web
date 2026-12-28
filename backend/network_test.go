package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/zstd"
)

func expectCode(t *testing.T, err error, code int) {
	t.Helper()
	var se *serviceError
	if !errors.As(err, &se) || se.code != code {
		t.Fatalf("expected status %d, got %v", code, err)
	}
}

func TestPublicDestinations(t *testing.T) {
	for _, raw := range []string{"file:///tmp/data", "javascript:void(0)", "ftp://files.example.org", "https://localhost", "https://host.local",
		"http://abc.lan", "http://192.168.1.2", "http://[::1]", "http://0x7f000001", "http://0x7f.1", "http://127.1",
		"http://127.0.0.1.nip.test", "https://host.example.org:80", "https://user:pass@example.org", "http://user@example.org",
		"http://foo.example.org:9999", "https://foo.example.org./", "http://bad..example.org", "https://bad.example.org\\@host.invalid"} {
		if _, e := publicURL(raw); e == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	for raw, want := range map[string]string{"https://EXAMPLE.org:443": "https://example.org/", "http://example.org:80/a": "http://example.org/a",
		"https://例子.中国/影片?a=b c": "https://xn--fsqu00a.xn--fiqs8s/%E5%BD%B1%E7%89%87?a=b%20c"} {
		u, e := publicURL(raw)
		if e != nil || u.String() != want {
			t.Errorf("%q => %v, %v", raw, u, e)
		}
	}
	for _, host := range []string{"0.0.0.0", "10.2.3.4", "192.168.0.1", "169.254.169.254", "127.1.1.1", "100.64.0.2", "198.19.1.0", "203.0.113.1", "255.255.255.255",
		"::1", "::ffff:169.254.169.254", "::ffff:10.1.0.1", "2001:db8::1", "fe80::1%en0", "ff02::1", "fc00::3", "64:ff9b::7f00:1", "::ffff:0:7f00:1", "2002:c0a8:0101::"} {
		if publicIP(netip.MustParseAddr(host), false) {
			t.Errorf("accepted %s", host)
		}
	}
	for _, host := range []string{"8.8.8.8", "::ffff:8.8.4.4", "2606:4700:4700::1111"} {
		if !publicIP(netip.MustParseAddr(host), false) {
			t.Errorf("rejected %s", host)
		}
	}
	for _, raw := range []string{"https://localhost:9000", "http://proxy.example.org", "http://127.0.0.1/path", "http://user@localhost:9000"} {
		if _, err := newNetwork(raw); err == nil {
			t.Errorf("allowed proxy %s", raw)
		}
	}
	n, err := newNetwork("http://127.0.0.1:8888")
	if err != nil {
		t.Fatal(err)
	}
	for _, rt := range []http.RoundTripper{n.proxy, n.dav} {
		p := rt.(*http.Transport).Protocols
		if p == nil || !p.HTTP1() || p.HTTP2() {
			t.Fatal("expected an HTTP/1.1 connection pool")
		}
	}
	if n.dav == n.proxy || n.dav == n.public || n.dav.(*http.Transport).Proxy != nil {
		t.Fatal("WebDAV must have an independent direct transport")
	}
}

func TestValidateAllAnswersAndRecheckEveryConnection(t *testing.T) {
	ip := netip.MustParseAddr
	replies := []netip.Addr{ip("8.8.8.8")}
	var probes atomic.Int32
	d := publicDialer{lookup: func(_ context.Context, family, name string) ([]netip.Addr, error) {
		if name == "api.bgm.tv" && family == "ip" {
			probes.Add(1)
			return []netip.Addr{ip("198.19.0.1")}, nil
		}
		return replies, nil
	}}
	check := func(ok bool) {
		t.Helper()
		_, e := d.addresses(t.Context(), "media.example.org")
		if (e == nil) != ok {
			t.Fatalf("answers %v: %v", replies, e)
		}
	}
	check(true)
	replies = append(replies, ip("::ffff:127.0.0.1"))
	check(false)
	replies = nil
	check(false)
	replies = []netip.Addr{ip("198.18.0.3")}
	check(true)
	check(true)
	if probes.Load() != 1 {
		t.Fatalf("unexpected probe count: %d", probes.Load())
	}
	replies = append(replies, ip("192.168.0.1"))
	check(false)
	plain := publicDialer{lookup: func(_ context.Context, _, name string) ([]netip.Addr, error) {
		if name == "api.bgm.tv" {
			return []netip.Addr{ip("8.8.8.8")}, nil
		}
		return []netip.Addr{ip("198.18.0.3")}, nil
	}}
	if _, e := plain.addresses(t.Context(), "media.example.org"); e == nil {
		t.Fatal("accepted reserved addresses without a mapped resolver")
	}
}

func TestRedirectAndRetryScope(t *testing.T) {
	const source = "https://a.example.org/doc"
	for _, test := range []struct {
		name, method              string
		noRedirect, authenticated bool
		want                      int
	}{
		{"read", "GET", false, false, 2}, {"credentials", "GET", false, true, 1}, {"write", "POST", false, false, 1},
		{"dav", "GET", true, false, 1}, {"head", "HEAD", false, false, 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			attempts := 0
			n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
				attempts++
				if attempts == 1 {
					return nil, syscall.ECONNRESET
				}
				return fakeResponse(200, "text/plain", "ok"), nil
			})}
			n.dav = n.public
			h := http.Header{}
			if test.authenticated {
				h.Set("Authorization", "test")
			}
			res, e := n.outgoing(t.Context(), source, test.method, h, nil, test.noRedirect)
			if res != nil {
				res.Body.Close()
			}
			if attempts != test.want || (e == nil) != (test.want == 2) {
				t.Fatalf("%d attempts: %v", attempts, e)
			}
		})
	}
	n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "a.example.org" {
			if r.Header.Get("X-Client") != "fixture" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Proxy-Host") != "" {
				t.Fatal("wrong header filter")
			}
			res := fakeResponse(302, "text/plain", "")
			res.Header.Set("Location", "https://b.example.org/final")
			return res, nil
		}
		if r.URL.String() != "https://b.example.org/final" || r.Header.Get("X-Client") != "" || r.Header.Get("Referer") != "" {
			t.Fatal("cross-origin header leak")
		}
		return fakeResponse(200, "text/html", "\ufeffhello"), nil
	})}
	v, e := n.document(t.Context(), object{"url": source, "headers": object{"X-Client": "fixture", "Cookie": "private", "X-Proxy-Host": "private", "Referer": source}})
	if e != nil || obj(v)["content"] != "hello" {
		t.Fatal(v, e)
	}
	for _, dst := range []string{"http://127.0.0.1/", "http://file.local", "https://b.example.org/"} {
		attempts := 0
		n.public = transportFunc(func(r *http.Request) (*http.Response, error) {
			attempts++
			res := fakeResponse(307, "text/plain", "")
			res.Header.Set("Location", dst)
			return res, nil
		})
		_, e := n.outgoing(t.Context(), source, "POST", nil, []byte("private"), false)
		expectCode(t, e, 400)
		n.dav = n.public
		_, e = n.outgoing(t.Context(), source, "GET", nil, nil, true)
		expectCode(t, e, 400)
		if attempts != 2 {
			t.Fatal("followed blocked redirect")
		}
	}
}

func TestDAVConflictFollowedByRead(t *testing.T) {
	// Exercise real TLS negotiation and chunked replies against a server
	// that supports both protocols. No request leaves the loopback interface.
	var reads, writes atomic.Int32
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 1 || r.URL.Path != "/dav/kazumi-web-v1.json" || r.Header.Get("Authorization") == "" {
			t.Error("unexpected WebDAV protocol, target or authentication")
		}
		if r.Method == "PUT" {
			writes.Add(1)
			if r.Header.Get("If-Match") != `"old"` {
				t.Error("missing precondition")
			}
			io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusPreconditionFailed)
			w.(http.Flusher).Flush()
			io.WriteString(w, "revision changed")
			return
		}
		reads.Add(1)
		w.Header().Set("ETag", `"new"`)
		io.WriteString(w, `{"version":2}`)
	}))
	s.EnableHTTP2 = true
	s.StartTLS()
	defer s.Close()
	n, err := newNetwork("")
	if err != nil {
		t.Fatal(err)
	}
	dav := n.dav.(*http.Transport)
	defer dav.CloseIdleConnections()
	dav.TLSClientConfig.RootCAs = x509.NewCertPool()
	dav.TLSClientConfig.RootCAs.AddCert(s.Certificate())
	dav.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "example.com:443" {
			return nil, errors.New("unexpected destination")
		}
		return new(net.Dialer).DialContext(ctx, network, s.Listener.Addr().String())
	}
	p := object{"url": "https://example.com/dav", "name": "fixture", "etag": `"old"`, "data": object{"version": 1}}
	for range 32 {
		p["op"] = "write"
		_, err := n.webdav(t.Context(), p, true)
		expectCode(t, err, 409)
		p["op"] = "read"
		v, err := n.webdav(t.Context(), p, true)
		if err != nil || obj(v)["etag"] != `"new"` || obj(obj(v)["data"])["version"] != float64(2) {
			t.Fatalf("conflict readback: %v, %v", v, err)
		}
	}
	if writes.Load() != 32 || reads.Load() != 32 {
		t.Fatalf("unexpected upstream counts: %d writes, %d reads", writes.Load(), reads.Load())
	}
}

func TestSubmittedWritesCannotBeReplayed(t *testing.T) {
	for _, method := range []string{"POST", "PUT"} {
		calls := 0
		rt := transportFunc(func(req *http.Request) (*http.Response, error) {
			calls++
			if req.GetBody != nil {
				t.Errorf("%s body can be replayed", req.Method)
			}
			return nil, syscall.ECONNRESET
		})
		n := network{public: rt, dav: rt}
		_, err := n.outgoing(t.Context(), "https://example.com/write", method, nil, []byte("{}"), method == "PUT")
		if !errors.Is(err, syscall.ECONNRESET) || calls != 1 {
			t.Fatalf("%s attempts %d, err %v", method, calls, err)
		}
	}
}

func TestStackedAndZstandardResponses(t *testing.T) {
	payload := bytes.Repeat([]byte("第 1 集 "), 1024)
	var gz, br bytes.Buffer
	out := gzip.NewWriter(&gz)
	out.Write(payload)
	out.Close()
	outer := brotli.NewWriter(&br)
	outer.Write(gz.Bytes())
	outer.Close()
	z, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	encoded := z.EncodeAll(payload, nil)
	z.Close()
	for _, row := range []struct {
		codings []string
		input   []byte
	}{
		{[]string{"x-gzip", "BR"}, br.Bytes()},
		{[]string{"gzip, br"}, br.Bytes()},
		{[]string{"zstd"}, encoded},
	} {
		for _, limit := range []int64{512, 1 << 20} {
			res := &http.Response{Header: http.Header{"Content-Encoding": row.codings}, Body: io.NopCloser(bytes.NewReader(row.input))}
			if err := decodeResponse(res); err != nil {
				t.Fatal(err)
			}
			got, err := limited(res.Body, limit)
			res.Body.Close()
			if limit == 512 {
				expectCode(t, err, 413)
			} else if err != nil || !bytes.Equal(got, payload) {
				t.Fatalf("%v: %d bytes, %v", row.codings, len(got), err)
			}
		}
	}
	res := fakeResponse(200, "text/plain", "raw")
	res.Header.Set("Content-Encoding", "br,gzip,br,gzip,br,gzip")
	if decodeResponse(res) == nil {
		t.Fatal("accepted more than five layers")
	}
	res.Header.Set("Content-Encoding", "unknown, gzip")
	if err := decodeResponse(res); err != nil {
		t.Fatal(err)
	}
	b, e := io.ReadAll(res.Body)
	res.Body.Close()
	if e != nil || string(b) != "raw" {
		t.Fatal("partially decoded an unknown coding")
	}
}

func TestCompressionNegotiation(t *testing.T) {
	for _, tc := range []struct{ target, ranges, want string }{
		{"https://example.com", "", "br, gzip, deflate"},
		{"http://example.com", "", "gzip, deflate"},
		{"https://example.com", "bytes=0-255", "identity"},
	} {
		rt := transportFunc(func(r *http.Request) (*http.Response, error) {
			if got := r.Header.Get("Accept-Encoding"); got != tc.want {
				t.Errorf("negotiation %q, expected %q", got, tc.want)
			}
			return fakeResponse(200, "text/plain", "ok"), nil
		})
		h := http.Header{}
		if tc.ranges != "" {
			h.Set("Range", tc.ranges)
		}
		r, e := request(t.Context(), rt, "GET", tc.target, h, nil)
		if e != nil {
			t.Fatal(e)
		}
		r.Body.Close()
	}
}

func TestBodyLimitsAndContentCodings(t *testing.T) {
	for _, coding := range []string{"gzip", "deflate", "raw"} {
		var buf bytes.Buffer
		var output io.WriteCloser
		switch coding {
		case "gzip":
			output = gzip.NewWriter(&buf)
		case "deflate":
			output = zlib.NewWriter(&buf)
		default:
			output, _ = flate.NewWriter(&buf, flate.BestSpeed)
		}
		io.WriteString(output, strings.Repeat("abc", 1024))
		output.Close()
		rt := transportFunc(func(r *http.Request) (*http.Response, error) {
			res := fakeResponse(200, "text/plain", buf.String())
			if coding == "gzip" {
				res.Header.Set("Content-Encoding", "gzip")
			} else {
				res.Header.Set("Content-Encoding", "deflate")
			}
			return res, nil
		})
		res, e := request(t.Context(), rt, "GET", "https://example.org/", nil, nil)
		if e != nil {
			t.Fatal(e)
		}
		_, e = limited(res.Body, 1024)
		res.Body.Close()
		expectCode(t, e, 413)
	}
	for _, size := range []int64{-1, 5} {
		r := httptest.NewRequest("POST", "/", strings.NewReader("abcde"))
		r.ContentLength = size
		_, err := readBody(httptest.NewRecorder(), r, 4, "too large")
		expectCode(t, err, 413)
	}
	r := httptest.NewRequest("POST", "/", strings.NewReader("ab"))
	r.ContentLength = 3
	if _, err := readBody(httptest.NewRecorder(), r, 4, "too large"); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal("accepted short body", err)
	}
}

func TestCacheConcurrentWaitersAndEviction(t *testing.T) {
	var c responseCache
	var count atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	load := func(ctx context.Context) (any, error) {
		if count.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			return encodedJSON("true"), nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	var group sync.WaitGroup
	group.Go(func() {
		_, e := c.get(ctx, "same", time.Minute, load)
		if !errors.Is(e, context.Canceled) {
			t.Errorf("waiter not cancelled: %v", e)
		}
	})
	<-started
	cancel()
	group.Wait()
	for range 32 {
		group.Go(func() {
			v, e := c.get(t.Context(), "same", time.Minute, load)
			if e != nil || string(v.(encodedJSON)) != "true" {
				t.Errorf("cache %v %v", v, e)
			}
		})
	}
	close(release)
	group.Wait()
	if count.Load() != 1 {
		t.Fatalf("%d independent loads", count.Load())
	}
	badLoad := func(context.Context) (any, error) { return nil, errors.New("fixture") }
	if _, e := c.get(t.Context(), "retry", time.Minute, badLoad); e == nil {
		t.Fatal("missing failure")
	}
	if _, e := c.get(t.Context(), "retry", time.Minute, load); e != nil {
		t.Fatal("failed value retained", e)
	}
	if _, e := c.get(t.Context(), "daily:today", time.Minute, badLoad); e == nil {
		t.Fatal("missing daily failure")
	}
	if _, e := c.get(t.Context(), "daily:today", time.Minute, load); e == nil {
		t.Fatal("daily failure should back off")
	}
	// Use a shared slice to check the byte budget without allocating 32 MiB.
	block := make(encodedJSON, MiB)
	for i := range maxCacheEntries + 1 {
		_, e := c.get(t.Context(), strconv.Itoa(i), time.Minute, func(context.Context) (any, error) { return block, nil })
		if e != nil {
			t.Fatal(e)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) != maxCacheBytes/MiB || c.size != maxCacheBytes || len(c.order) != len(c.entries) {
		t.Fatal(len(c.entries), c.size)
	}
}

func TestMappedResolverSkipsOnlyItsOwnReservedPlaceholder(t *testing.T) {
	ip := netip.MustParseAddr
	mapped, placeholder := ip("198.18.0.2"), ip("2001:2::c612:2")
	answers := []netip.Addr{placeholder, mapped}
	d := publicDialer{lookup: func(_ context.Context, family, name string) ([]netip.Addr, error) {
		if name == "api.bgm.tv" {
			return []netip.Addr{ip("198.19.0.42"), ip("2001:2::c613:2a")}, nil
		}
		return answers, nil
	}}
	checked, e := d.addresses(t.Context(), "media.example.org")
	if e != nil || len(checked) != 1 || checked[0] != mapped {
		t.Fatal(checked, e)
	}
	for _, bad := range [][]netip.Addr{{placeholder}, {ip("8.8.8.8"), placeholder}, {mapped, ip("2001:2:1::1")}, {mapped, placeholder, ip("::1")}, {mapped, placeholder, ip("10.0.0.1")}} {
		answers = bad
		if _, err := d.addresses(t.Context(), "media.example.org"); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
}

func TestSourceQueriesKeepEscapesAndRepeatedKeys(t *testing.T) {
	u, e := publicURL("https://example.org/a/%2e%2e/搜索?name=冰菓 &type=01&q=x%2Fy&q='a'+<>")
	if e != nil || u.String() != "https://example.org/%E6%90%9C%E7%B4%A2?name=%E5%86%B0%E8%8F%93%20&type=01&q=x%2Fy&q=%27a%27+%3C%3E" {
		t.Fatal(u, e)
	}
	for _, raw := range []string{"https://example.org/a//b/%2F", "https://example.org/a/b?q=a+b%2B", "https://example.org/a/.hidden?q=%20"} {
		u, e := publicURL(raw)
		if e != nil || u.String() != raw {
			t.Fatal(u, e)
		}
	}
}

func TestMappedResolverRetriesAndNetworkChanges(t *testing.T) {
	ip := netip.MustParseAddr
	var probes atomic.Int32
	d := publicDialer{lookup: func(ctx context.Context, family, name string) ([]netip.Addr, error) {
		if name != "api.bgm.tv" {
			return []netip.Addr{ip("198.18.0.5")}, nil
		}
		switch probes.Add(1) {
		case 1:
			return nil, context.Canceled
		case 2:
			return []netip.Addr{ip("198.19.0.7")}, nil
		default:
			return []netip.Addr{ip("198.19.0.7"), ip("8.8.8.8")}, nil
		}
	}}
	if _, err := d.addresses(t.Context(), "media.example.org"); err == nil {
		t.Fatal("failed control lookup must fail closed")
	}
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			if _, err := d.addresses(t.Context(), "media.example.org"); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if probes.Load() != 2 {
		t.Fatal("control query not shared", probes.Load())
	}
	d.validUntil = time.Time{}
	if _, err := d.addresses(t.Context(), "media.example.org"); err == nil {
		t.Fatal("stale resolver mode survived a network change")
	}
}
