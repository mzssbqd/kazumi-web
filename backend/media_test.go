package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func addStream(t *testing.T, m *mediaStore, raw string, filter bool) (string, *streamSession, string) {
	t.Helper()
	v, e := m.create(object{"url": raw, "filter": filter, "ua": "custom", "referer": "https://example.org/"})
	if e != nil {
		t.Fatal(e)
	}
	path := str(obj(v)["url"])
	s, id, url, e := m.lookup(path)
	if e != nil || url != raw || len(id) != 32 {
		t.Fatalf("session: %v %s", e, path)
	}
	return path, s, id
}

func TestLivePlaylistRefreshAndRollback(t *testing.T) {
	const source = "https://example.org/v/movie.m3u8"
	var store mediaStore
	path, s, id := addStream(t, &store, source, true)
	base, _ := publicURL(source)
	list := []byte("\ufeff#EXTM3U\r\n#EXT-X-KEY:URI=\"\",URI=\"../key?a=1&b=2\"\r\n#EXT-X-CUE-OUT:20\r\nad.ts\r\n#EXT-X-CUE-IN\r\npart/1.ts?x=2\r\npart/1.ts?x=2\r\n")
	v, e := s.rewrite(list, base, id)
	if e != nil {
		t.Fatal(e)
	}
	expected := "#EXTM3U\n#EXT-X-KEY:URI=\"\",URI=\"/media/" + id + "/1\"\n" + strings.Repeat("/media/"+id+"/2.ts\n", 2)
	if string(v) != expected || len(s.urls) != 3 || s.urls[1] != "https://example.org/key?a=1&b=2" || s.urls[2] != "https://example.org/v/part/1.ts?x=2" {
		t.Fatalf("%q %v", v, s.urls)
	}
	duplicate, e := s.rewrite(bytes.Clone(list), base, id)
	if e != nil || !bytes.Equal(v, duplicate) || len(s.urls) != 3 {
		t.Fatalf("duplicate %q %v", duplicate, e)
	}
	for _, raw := range []string{"<html>", " #EXTM3U\nnext.ts\nhttp://127.0.0.1/", "#EXTM3U\nx.ts\n#EXT-X-MAP:URI=\"//user:pass@foo.example.org/video\""} {
		_, e = s.rewrite([]byte(raw), base, id)
		expectCode(t, e, 400)
		if len(s.urls) != 3 || len(s.index) != 3 {
			t.Fatal("partial references survived failure")
		}
	}
	next := []byte("#EXTM3U\nnext.ts\n")
	v, e = s.rewrite(next, base, id)
	if e != nil || string(v) != "#EXTM3U\n/media/"+id+"/3.ts\n" {
		t.Fatal("stale playlist", string(v), e)
	}
	target, _ := publicURL("https://cdn.example.org/different/track.m3u8")
	v, e = s.rewrite(next, target, id)
	if e != nil || string(v) != "#EXTM3U\n/media/"+id+"/4.ts\n" || s.urls[4] != "https://cdn.example.org/different/next.ts" {
		t.Fatal("stale final URL", string(v), e)
	}
	_, _, _, e = store.lookup(strings.Replace(path, "/0.", "/5.", 1))
	expectCode(t, e, 410)
	s.at = time.Now().Add(-mediaLifetime - time.Minute)
	_, _, _, e = store.lookup(path)
	expectCode(t, e, 410)
}

func TestConcurrentPlaylistsAndSessionLimits(t *testing.T) {
	const raw = "https://example.org/dir/list.m3u8"
	var store mediaStore
	path, s, id := addStream(t, &store, raw, false)
	base, _ := publicURL(raw)
	var group sync.WaitGroup
	for n := range 48 {
		group.Go(func() {
			body := fmt.Sprintf("#EXTM3U\npart/%d.ts\naudio.aac", n)
			v, err := s.rewrite([]byte(body), base, id)
			if err != nil {
				t.Error(err)
				return
			}
			refs := strings.Split(string(v), "\n")
			if len(refs) != 3 {
				t.Errorf("bad output %q", v)
				return
			}
			_, _, href, e := store.lookup(refs[1])
			if e != nil || href != fmt.Sprintf("https://example.org/dir/part/%d.ts", n) {
				t.Error(href, e)
			}
		})
	}
	group.Wait()
	if len(s.index) != 50 || len(s.urls) != 50 {
		t.Fatal("duplicate slots", len(s.index), len(s.urls))
	}
	s.urls = append(s.urls, make([]string, maxChildren+1-len(s.urls))...)
	_, e := s.rewrite([]byte("#EXTM3U\none-more.ts"), base, id)
	expectCode(t, e, 400)
	for range maxSessions {
		addStream(t, &store, raw, false)
	}
	_, _, _, e = store.lookup(path)
	expectCode(t, e, 410)
	if len(store.sessions) != maxSessions {
		t.Fatal(len(store.sessions))
	}
}

func TestPlaylistUsesFinalOriginAndRechecksEveryRead(t *testing.T) {
	var store mediaStore
	path, _, _ := addStream(t, &store, "https://example.org/a.m3u8", false)
	count := 0
	n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Range") != "" {
			t.Fatal("range on playlist")
		}
		if r.URL.Host == "example.org" {
			res := fakeResponse(302, "text/plain", "")
			res.Header.Set("Location", "https://edge.example.org/new/stream")
			return res, nil
		}
		count++
		if count < 3 {
			return fakeResponse(200, "application/x-mpegURL", "#EXTM3U\npart.ts"), nil
		}
		return fakeResponse(200, "application/x-mpegURL", "#EXTM3U\nnext.ts"), nil
	})}
	for i := range 3 {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Range", "bytes=12-")
		w := httptest.NewRecorder()
		if e := store.relay(w, r, n); e != nil {
			t.Fatal(e)
		}
		lines := strings.Split(w.Body.String(), "\n")
		if w.Code != 200 || len(lines) != 2 {
			t.Fatal(w.Code, w.Body)
		}
		_, _, href, e := store.lookup(lines[1])
		want := "part.ts"
		if i == 2 {
			want = "next.ts"
		}
		if e != nil || href != "https://edge.example.org/new/"+want {
			t.Fatal(href, e)
		}
	}
	if count != 3 {
		t.Fatal("reused stale playlist")
	}
}

func TestRelayRangeAndHead(t *testing.T) {
	var store mediaStore
	path, _, _ := addStream(t, &store, "https://example.org/movie.mp4", false)
	for _, method := range []string{"GET", "HEAD"} {
		for _, span := range []string{"bytes=4-7", "bytes=1-2,4-5"} {
			n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
				want := span
				if strings.Contains(span, ",") {
					want = ""
				}
				if r.Method != method || r.Header.Get("Range") != want || r.Header.Get("User-Agent") != "custom" || r.Header.Get("Referer") != "https://example.org/" {
					t.Fatal(r.Header)
				}
				res := fakeResponse(206, "text/html", "test")
				res.Header.Set("Content-Range", "bytes 4-7/12")
				res.Header.Set("Content-Length", "4")
				res.Header.Set("Accept-Ranges", "bytes")
				res.Header.Set("Set-Cookie", "secret=blocked")
				return res, nil
			})}
			w := httptest.NewRecorder()
			r := httptest.NewRequest(method, path, nil)
			r.Header.Set("Range", span)
			if e := store.relay(w, r, n); e != nil {
				t.Fatal(e)
			}
			if w.Code != 206 || w.Header().Get("Content-Type") != "application/octet-stream" || w.Header().Get("Content-Range") != "bytes 4-7/12" || w.Header().Get("Set-Cookie") != "" || (method == "GET") != (w.Body.String() == "test") {
				t.Fatal(w.Code, w.Header(), w.Body)
			}
		}
	}
}

func TestSmallVideoPrefixArrivesBeforeEOF(t *testing.T) {
	var store mediaStore
	path, _, _ := addStream(t, &store, "https://example.org/movie.mp4", false)
	resume := make(chan struct{})
	n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
		in, out := io.Pipe()
		res := fakeResponse(200, "video/mp4", "")
		res.Header.Set("Content-Length", "1030")
		res.ContentLength = 1030
		res.Body = in
		go func() {
			defer out.Close()
			if _, e := out.Write([]byte("prefix")); e != nil {
				return
			}
			select {
			case <-resume:
				out.Write(make([]byte, 1024))
			case <-r.Context().Done():
			}
		}()
		return res, nil
	})}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := store.relay(w, r, n); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	server.Client().Timeout = 3 * time.Second
	response, e := server.Client().Get(server.URL + path)
	if e != nil {
		t.Fatal(e)
	}
	defer response.Body.Close()
	b := make([]byte, 6)
	if _, err := io.ReadFull(response.Body, b); err != nil || string(b) != "prefix" {
		t.Fatal(err, string(b))
	}
	close(resume)
	tail, err := io.ReadAll(response.Body)
	if err != nil || len(tail) != 1024 {
		t.Fatal(err, len(tail))
	}
}

func TestClientDisconnectCancelsMediaOrigin(t *testing.T) {
	var store mediaStore
	path, _, _ := addStream(t, &store, "https://example.org/movie.mp4", false)
	cancelled := make(chan struct{})
	n := network{public: transportFunc(func(r *http.Request) (*http.Response, error) {
		input, output := io.Pipe()
		go func() {
			defer output.Close()
			if _, err := output.Write(make([]byte, 96*1024)); err != nil && !errors.Is(err, io.ErrClosedPipe) {
				t.Error(err)
			}
			<-r.Context().Done()
			close(cancelled)
		}()
		res := fakeResponse(200, "video/mp4", "")
		res.Body = input
		return res, nil
	})}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e := store.relay(w, r, n); e != nil {
			t.Error(e)
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+path, nil)
	reply, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, err = io.ReadFull(reply.Body, make([]byte, 1024))
	reply.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-cancelled:
	case <-ctx.Done():
		t.Fatal("origin still reading after client left")
	}
}

func TestMixedMediaEscapes(t *testing.T) {
	const host = "https://media.example.org"
	const input = "第 1 集/a%2Fb%3Fx%23z!().ts?tag=正片&tag=%2F"
	const path = "/%E7%AC%AC%201%20%E9%9B%86/a%2Fb%3Fx%23z!().ts?tag=%E6%AD%A3%E7%89%87&tag=%2F"
	direct, err := publicURL(host + "/" + input)
	if err != nil || direct.String() != host+path {
		t.Errorf("media URL: %v %v", direct, err)
	}
	base, err := publicURL(host + "/folder/playlist.m3u8")
	if err != nil {
		t.Fatal(err)
	}
	var segment string
	_, err = rewriteList([]byte("#EXTM3U\n../"+input), base, false, func(s string) (string, error) { segment = s; return "local", nil })
	if err != nil || segment != host+path {
		t.Errorf("playlist segment: %s %v", segment, err)
	}
}
