package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func FuzzBiliFields(f *testing.F) {
	original := regexp.MustCompile(`<d p="([^",]+,[^",]+,[^",]+,[^",]+),[^"]*"`)
	for _, s := range []string{
		``, `<i><d p="0,1,25,16777215,123,0,private,789">测试</d></i>`,
		`<d p=",1,25,1,2"><d p="1,2,3,4"><d p="1,2,3,4,">`,
		`<d p="<d p="1,2,3,4,xyz">下一条<d p="2,3,4,5,6,z"`,
		`<d p="1,2,3,4,,><d p="a,b,c,d,x">`,
		`<d p="1,2,3,4,keep-unterminated`,
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, input []byte) {
		if len(input) > 3*MiB {
			t.Skip()
		}
		expected := original.ReplaceAll(input, []byte(`<d p="$1"`))
		if got := stripBiliSenders(bytes.Clone(input)); !bytes.Equal(got, expected) {
			t.Fatalf("filtered %q, expected %q", got, expected)
		}
	})
}

func TestFeedSkipsOnlyMalformedComments(t *testing.T) {
	for _, tc := range []struct{ source, valid, invalid string }{
		{"Gamer", `{"data":{"danmu":[null,5,{"text":true,"time":15},{"text":" keep ","time":12,"position":"2","color":"#g00000"}]}}`, `{"data":{"danmu":[{"text":"t","time":"5"}]}}`},
		{"Animeko", `{"danmakuList":[true,{"danmakuInfo":3},{"danmakuInfo":{"text":" keep ","playTime":1200,"location":"BOTTOM","color":-1}}]}`, `{"danmakuList":[{"danmakuInfo":{"text":"t","playTime":-1}}]}`},
	} {
		v, e := decodeFeed([]byte(tc.valid), tc.source)
		if e != nil {
			t.Fatal(e)
		}
		got := obj(v)["comments"].([]comment)
		if len(got) != 1 || got[0].Params != "1.2,4,16777215,"+tc.source || got[0].Text != "keep" {
			t.Fatal(got)
		}
		for _, invalid := range []string{tc.invalid, `{"data":{}}`, `{"data":{"danmu":false},"danmakuList":"bad"}`} {
			_, e = decodeFeed([]byte(invalid), tc.source)
			expectCode(t, e, 502)
		}
	}
}

// Block a real HTTP handler in its upstream transport. Include identity and
// gzip clients, cancel the first viewer and refresh after the group drains.
func TestOverlappingEpisodeRequests(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var requests, aborted atomic.Int32
		replies := make(chan int)
		a := &app{config: config{origin: "https://player.example.org"}}
		a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
			requests.Add(1)
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/"), ".xml")
			select {
			case code := <-replies:
				return fakeResponse(code, "text/xml", "<i><chatid>"+id+"</chatid>"+strings.Repeat("文字", 5000)+"</i>"), nil
			case <-r.Context().Done():
				aborted.Add(1)
				return nil, r.Context().Err()
			}
		})
		call := func(ctx context.Context, id, encoding string) *httptest.ResponseRecorder {
			req := httptest.NewRequestWithContext(ctx, "POST", a.origin+"/api/danmaku", strings.NewReader(`{"source":"Bilibili","episode":`+id+`}`))
			req.RemoteAddr = "127.0.0.1:5134"
			req.Header.Set("X-Kazumi", "web")
			req.Header.Set("X-Forwarded-Proto", "https")
			req.Header.Set("Origin", a.origin)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept-Encoding", encoding)
			w := httptest.NewRecorder()
			a.ServeHTTP(w, req)
			return w
		}
		ctx, leave := context.WithCancel(t.Context())
		go call(ctx, "27", "gzip")
		synctest.Wait()
		var results [12]*httptest.ResponseRecorder
		for i := range results {
			go func() { results[i] = call(t.Context(), "27", []string{"identity", "gzip"}[i%2]) }()
		}
		synctest.Wait()
		leave()
		synctest.Wait()
		if requests.Load() != 1 || aborted.Load() != 0 {
			t.Fatal("overlapping episode fetches", requests.Load(), aborted.Load())
		}
		replies <- 200
		synctest.Wait()
		for i, r := range results {
			if r == nil || r.Code != 200 || r.Header().Get("Vary") != "Accept-Encoding" {
				t.Fatal("missing response", i)
			}
			b := r.Body.Bytes()
			if i%2 == 1 {
				if r.Header().Get("Content-Encoding") != "gzip" {
					t.Fatal("missing gzip")
				}
				z, e := gzip.NewReader(r.Body)
				if e != nil {
					t.Fatal(e)
				}
				b, e = io.ReadAll(z)
				if e != nil {
					t.Fatal(e)
				}
				z.Close()
			}
			if !bytes.Equal(b, results[0].Body.Bytes()) || !bytes.Contains(b, []byte("<chatid>27</chatid>")) {
				t.Fatal("episode data mismatch")
			}
		}
		var failed, renewed *httptest.ResponseRecorder
		go func() { failed = call(t.Context(), "27", "identity") }()
		replies <- 503
		synctest.Wait()
		go func() { renewed = call(t.Context(), "27", "identity") }()
		replies <- 200
		synctest.Wait()
		if requests.Load() != 3 || failed.Code != 502 || renewed.Code != 200 {
			t.Fatal("stale response or error")
		}
		ctx, cancel := context.WithCancel(t.Context())
		go call(ctx, "27", "gzip")
		go call(ctx, "28", "gzip")
		synctest.Wait()
		cancel()
		synctest.Wait()
		if requests.Load() != 5 || aborted.Load() != 2 || len(a.feeds.active) != 0 {
			t.Fatal("pending episode transfers after disconnect")
		}
	})
}

// The transport may deliver a decompressed or chunked body without a useful
// size hint. Never truncate to the hint or let it override the per-feed cap.
func TestFeedLengthHint(t *testing.T) {
	const limit = 8192
	for _, tc := range []struct {
		length     int64
		size       int
		compressed bool
	}{
		{5000, 5000, false}, {4096, limit, false}, {4096, limit + 1, false},
		{-1, limit + 1, false}, {0, 90, false},
		{4096, limit, true}, {4096, limit + 1, true},
	} {
		plain := strings.Repeat("a", tc.size)
		a := &app{}
		a.net.remote = transportFunc(func(*http.Request) (*http.Response, error) {
			res := fakeResponse(200, "application/xml", plain)
			if tc.compressed {
				res.Header.Set("Content-Encoding", "gzip")
				res.Body = io.NopCloser(bytes.NewReader(gzipJSON([]byte(plain))))
			}
			res.ContentLength = tc.length
			return res, nil
		})
		got, err := a.danBytes(t.Context(), "https://media.example.org/fixture", "fixture", time.Second, limit)
		if tc.size > limit {
			expectCode(t, err, 413)
		} else if err != nil || string(got) != plain {
			t.Fatalf("hint=%d, size=%d, compressed=%t: got %d bytes, err=%v", tc.length, tc.size, tc.compressed, len(got), err)
		}
	}
}
