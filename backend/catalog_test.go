package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestCatalogTransportAndCredentialIsolation(t *testing.T) {
	a := app{config: config{origin: "https://player.example.org"}}
	var seen []string
	a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
		host := r.URL.Host
		seen = append(seen, host)
		if host != "api.bgm.tv" && r.Header.Get("Authorization") != "" {
			t.Fatalf("credentials sent to %s", host)
		}
		switch r.URL.Path {
		case "/v0/search/subjects":
			var data object
			if e := json.NewDecoder(r.Body).Decode(&data); e != nil || data["keyword"] != "测试" || obj(data["filter"])["nsfw"] != false {
				t.Error("bad metadata filter", e)
			}
			return fakeResponse(200, "application/json", `{"data":[{"id":1,"type":2,"name":"动画"},{"id":2,"nsfw":true}]}`), nil
		case "/v0/users/-/collections/21":
			if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer fixture" {
				t.Error("lost official authorization")
			}
			return fakeResponse(204, "", ""), nil
		default:
			return fakeResponse(200, "application/json", "[]"), nil
		}
	})
	result, e := a.metadata(t.Context(), "search", object{"q": " 测试 "}, false)
	if e != nil || len(obj(result)["items"].([]object)) != 1 {
		t.Fatal(e, result)
	}
	if _, e = a.metadata(t.Context(), "comments", object{"id": float64(42)}, false); e != nil {
		t.Fatal(e)
	}
	if _, e = a.bgmSync(t.Context(), object{"operation": "push", "token": "fixture", "id": float64(21), "type": float64(2)}); e != nil {
		t.Fatal(e)
	}
	if strings.Join(seen, ",") != "api.bgmapi.com,api.kazumi.fyi,api.bgm.tv" {
		t.Fatal(seen)
	}
}

func TestPublicMetadataRetryPolicy(t *testing.T) {
	for _, mode := range []string{"GET", "authenticated", "POST", "429"} {
		calls := 0
		rt := transportFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			if mode == "429" {
				return fakeResponse(429, "application/json", "{}"), nil
			}
			if calls == 1 {
				return nil, io.ErrUnexpectedEOF
			}
			return fakeResponse(200, "application/json", "{}"), nil
		})
		method, h := "GET", http.Header{}
		if mode == "authenticated" {
			h.Set("Authorization", "Bearer fixture")
		}
		if mode == "POST" {
			method = "POST"
		}
		_, e := remoteJSON(t.Context(), rt, method, "https://example.org/x", h, nil)
		if mode == "GET" {
			if calls != 2 || e != nil {
				t.Error(mode, calls, e)
			}
		} else if calls != 1 || e == nil {
			t.Error(mode, calls, e)
		}
	}
}

func TestDailyArtRankingAndFallback(t *testing.T) {
	item := artLink{Bgm: float64(1), TVDB: float64(42), TMDB: "tv/11/season/2"}
	a := app{config: config{tmdb: "fixture", fanart: "fixture"}, index: &danIndex{stills: map[int]string{1: "fallback.jpg"}}}
	a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Host {
		case "api.themoviedb.org":
			if r.Header.Get("Authorization") != "Bearer fixture" || r.Header.Get("Api-Key") != "" {
				t.Error("tmdb authorization")
			}
			return fakeResponse(200, "application/json", `{"backdrops":[
                {"file_path":"/language.jpg","width":1920,"height":1080,"iso_639_1":"zh","vote_average":9,"vote_count":500},
                {"file_path":"/poor.jpg","width":1920,"height":1080,"iso_639_1":null,"vote_average":9,"vote_count":1},
                {"file_path":"/best.jpg","width":3840,"height":2160,"iso_639_1":null,"vote_average":7,"vote_count":80}
            ]}`), nil
		case "webservice.fanart.tv":
			if r.Header.Get("Api-Key") != "fixture" || r.Header.Get("Authorization") != "" {
				t.Error("fanart authorization")
			}
			return fakeResponse(200, "application/json", `{"showbackground":[{"likes":"6","url":"https://assets.fanart.tv/fanart/1.jpg","width":"1920","height":"1080","lang":"00"}]}`), nil
		default:
			t.Error("unexpected host", r.URL.Host)
			return fakeResponse(500, "", ""), nil
		}
	})
	if got := a.artwork(t.Context(), item); got != "https://image.tmdb.org/t/p/original/best.jpg" {
		t.Fatal(got)
	}
	a.tmdb = ""
	if got := a.artwork(t.Context(), item); got != "https://assets.fanart.tv/fanart/1.jpg" {
		t.Fatal(got)
	}
	a.fanart = ""
	if got := a.artwork(t.Context(), item); got != mazeRoot+"fallback.jpg" {
		t.Fatal(got)
	}
	before := time.Date(2026, 12, 28, 15, 59, 59, 0, time.UTC)
	if dayNumber(before.Add(time.Second)) != dayNumber(before)+1 {
		t.Fatal("wrong daily rollover")
	}
}

func TestTVMazeLookupAndRedirect(t *testing.T) {
	const show = `{"id":12,"type":"Animation","externals":{"thetvdb":42}}`
	const images = `[{"type":"background","resolutions":{"original":{"width":1920,"height":1080,"url":"` + mazeRoot + `1/1607751.jpg"}}},
 {"type":"poster","resolutions":{"original":{"width":1920,"height":1080,"url":"` + mazeRoot + `1/22.jpg"}}},
 {"type":"background","resolutions":{"original":{"width":3840,"height":2160,"url":"` + mazeRoot + `1/23.jpg"}}}]`
	for _, c := range []struct {
		name                 string
		code                 int
		redirect, body, want string
		requests             int
	}{
		{"direct", 200, "", show, mazeRoot + "1/23.jpg", 2},
		{"redirect", 301, "/shows/12", show, mazeRoot + "1/23.jpg", 3},
		{"missing", 404, "/shows/12", show, "", 1},
		{"cross origin", 302, "https://other.example.org/shows/12", show, "", 1},
		{"unexpected path", 302, "/shows/12/episodes", show, "", 1},
		{"wrong id", 200, "", strings.Replace(show, "42", "43", 1), "", 1},
		{"live action", 200, "", strings.Replace(show, "Animation", "Drama", 1), "", 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			a := &app{}
			count := 0
			a.net.remote = transportFunc(func(req *http.Request) (*http.Response, error) {
				count++
				if req.Method != "GET" || req.URL.Host != "api.tvmaze.com" || req.Header.Get("Authorization") != "" {
					t.Fatal("unexpected lookup", req.URL)
				}
				switch req.URL.RequestURI() {
				case "/lookup/shows?thetvdb=42":
					res := fakeResponse(c.code, "application/json", c.body)
					if c.redirect != "" {
						res.Header.Set("Location", c.redirect)
					}
					return res, nil
				case "/shows/12":
					return fakeResponse(200, "application/json", c.body), nil
				case "/shows/12/images":
					return fakeResponse(200, "application/json", images), nil
				default:
					t.Fatal(req.URL)
					return nil, nil
				}
			})
			if got := a.maze(t.Context(), "42"); got != c.want || count != c.requests {
				t.Fatal(got, count)
			}
		})
	}
}

func TestDailyPrewarmAtBeijingMidnight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &app{config: config{official: true}, index: &danIndex{stills: map[int]string{42: "1/23.jpg"}}}
		var pages atomic.Int32
		a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() == mappingURL {
				return fakeResponse(200, "application/json", "[]"), nil
			}
			if r.Method != "POST" || r.URL.Path != "/v0/search/subjects" {
				t.Error("unexpected request", r.URL)
			}
			pages.Add(1)
			return fakeResponse(200, "application/json", `{"data":[{"id":42,"name_cn":"作品","date":"1999-01-01","type":2,"summary":"梗概"}]}`), nil
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go a.prewarm(ctx)
		synctest.Wait()
		today := dayNumber(time.Now())
		read := func(day int, want int32) {
			v, e := a.daily(ctx, day, false)
			b, err := encode(v)
			if e != nil || err != nil || !bytes.Contains(b, []byte(mazeRoot+"1/23.jpg")) || pages.Load() != want {
				t.Fatalf("day %d: %s %v, pages %d", day, b, e, pages.Load())
			}
		}
		read(today, 5)
		midnight := time.Unix(int64(today+1)*86400-8*3600, 0)
		time.Sleep(time.Until(midnight) - time.Second)
		synctest.Wait()
		read(today, 5)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if pages.Load() != 10 {
			t.Fatalf("expected refresh at midnight, got %d requests", pages.Load())
		}
		read(today+1, 10)
		cancel()
		synctest.Wait()
	})
}

func TestIQiyiMissingPartsRetainTimeline(t *testing.T) {
	var z bytes.Buffer
	out := zlib.NewWriter(&z)
	io.WriteString(out, `<danmu><code>A00000</code><bulletInfo><content>A&amp;B</content><uid>private</uid><showTime>5.5</showTime><color>FF0000</color></bulletInfo></danmu>`)
	out.Close()
	var count atomic.Int32
	a := app{}
	a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasPrefix(r.URL.Path, "/video/") {
			return fakeResponse(200, "application/json", `{"code":"A00000","data":{"tvId":1234,"durationSec":650}}`), nil
		}
		count.Add(1)
		if r.URL.Path == "/bullet/12/34/1234_300_2.z" {
			return fakeResponse(200, "application/octet-stream", z.String()), nil
		}
		return fakeResponse(404, "text/plain", ""), nil
	})
	v, e := a.iqComments(t.Context(), 1234)
	if e != nil || count.Load() != 3 || obj(v)["warning"] != "爱奇艺弹幕仅加载了 1/3 个分片" {
		t.Fatal(v, e)
	}
	comments := obj(v)["comments"].([]comment)
	if len(comments) != 1 || comments[0].Text != "A&B" || comments[0].Params != "5.5,1,16711680,爱奇艺" {
		t.Fatal(comments)
	}
	if _, e := iqSegment([]byte("bad deflate"), 30); e == nil {
		t.Fatal("accepted broken segment")
	}
}

func TestPublicDanmakuHidesPrivateFields(t *testing.T) {
	a := app{}
	for _, row := range []struct{ source, body, want string }{
		{"Bilibili", `<i><chatid>22</chatid><d p="1,1,25,16777215,12,0,private,789">text</d></i>`, `1,1,25,16777215`},
		{"Animeko", `{"danmakuList":[{"senderId":"private","danmakuInfo":{"text":" hi ","playTime":2500,"color":-1,"location":"BOTTOM"}}]}`, "2.5,4,16777215,Animeko"},
		{"Gamer", `{"data":{"danmu":[{"userid":"private","text":" hi ","time":25,"position":1,"color":"#00ff00"}]}}`, "2.5,5,65280,Gamer"},
	} {
		a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) { return fakeResponse(200, "text/plain", row.body), nil })
		v, e := a.publicDanmaku(t.Context(), object{"source": row.source, "episode": float64(22)})
		b, _ := encode(v)
		if e != nil || bytes.Contains(b, []byte("private")) || !bytes.Contains(b, []byte(row.want)) {
			t.Error(row.source, string(b), e)
		}
	}
	for i, text := range []string{"<i><chatid>99</chatid></i>", "<!DOCTYPE test><i><chatid>22</chatid></i>"} {
		t.Run("invalid"+strconv.Itoa(i), func(t *testing.T) {
			a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) { return fakeResponse(200, "text/xml", text), nil })
			_, err := a.bilibili(t.Context(), object{"episode": float64(22)})
			expectCode(t, err, 502)
		})
	}
}

func TestPublicCatalogSlowReadRecovery(t *testing.T) {
	for _, test := range []struct {
		name    string
		method  string
		status  int
		backup  bool
		elapsed time.Duration
	}{
		{"slow", "GET", 200, true, 4 * time.Second},
		{"dropped", "GET", 200, true, 0},
		{"limited", "GET", 429, false, 0},
		{"busy", "GET", 200, false, 11 * time.Second},
		{"signed", "GET", 200, false, 11 * time.Second},
		{"search", "POST", 200, false, 11 * time.Second},
		{"different origin", "GET", 200, false, 11 * time.Second},
		{"failed second", "GET", 200, true, 11 * time.Second},
		{"deadline", "GET", 0, true, 14 * time.Second},
		{"canceled", "GET", 0, false, time.Second},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var started, second, stopped atomic.Int32
				main := transportFunc(func(req *http.Request) (*http.Response, error) {
					started.Add(1)
					defer stopped.Add(1)
					switch test.name {
					case "dropped":
						return nil, io.ErrUnexpectedEOF
					case "limited":
						return fakeResponse(429, "application/json", "{}"), nil
					case "deadline":
						<-req.Context().Done()
						return nil, req.Context().Err()
					}
					select {
					case <-req.Context().Done():
						return nil, req.Context().Err()
					case <-time.After(11 * time.Second):
						return fakeResponse(200, "application/json", `{"source":"primary"}`), nil
					}
				})
				back := transportFunc(func(req *http.Request) (*http.Response, error) {
					second.Add(1)
					defer stopped.Add(1)
					if req.Header.Get("Authorization") != "" || req.Method != "GET" || req.URL.Host != "api.bgm.tv" {
						t.Error("unexpected request")
					}
					switch test.name {
					case "deadline":
						<-req.Context().Done()
						return nil, req.Context().Err()
					case "failed second":
						return nil, io.ErrUnexpectedEOF
					}
					return fakeResponse(200, "application/json", `{"source":"secondary"}`), nil
				})
				rt := &fixedSources{RoundTripper: main, second: back, after: 4 * time.Second, budget: make(chan struct{}, 1)}
				raw := bgm + "/episodes"
				h := http.Header{}
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				switch test.name {
				case "busy":
					rt.budget <- struct{}{}
				case "signed":
					h.Set("Authorization", "Bearer fixture")
				case "different origin":
					raw = "https://catalog.example.org/episodes"
				case "canceled":
					time.AfterFunc(time.Second, cancel)
				}
				start := time.Now()
				v, e := remoteJSON(ctx, rt, test.method, raw, h, nil)
				synctest.Wait()
				if elapsed := time.Since(start); elapsed != test.elapsed {
					t.Fatalf("elapsed %v, expected %v", elapsed, test.elapsed)
				}
				if (test.status != 200) != (e != nil) {
					t.Fatal(v, e)
				}
				if test.name == "slow" && obj(v)["source"] != "secondary" {
					t.Fatal(v)
				}
				if test.name == "failed second" && obj(v)["source"] != "primary" {
					t.Fatal(v)
				}
				if started.Load() != 1 || (second.Load() == 1) != test.backup || stopped.Load() != started.Load()+second.Load() {
					t.Fatal("attempts", started.Load(), second.Load(), stopped.Load())
				}
				if test.name != "busy" && len(rt.budget) != 0 {
					t.Fatal("retry slot leaked")
				}
			})
		})
	}
}

func TestSlowSubjectSearch(t *testing.T) {
	for _, mode := range []string{"slow", "dropped", "fast", "limited", "unavailable", "backup failure", "busy", "cancel", "paused", "mirror", "proxy"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var primary, other atomic.Int32
				payload := object{"q": "jojo", "tags": []any{"冒险"}, "year": "2014", "limit": float64(20), "offset": float64(20)}
				expected, e := encode(searchBody(payload))
				if e != nil {
					t.Fatal(e)
				}
				check := func(r *http.Request) {
					data, err := io.ReadAll(r.Body)
					r.Body.Close()
					if err != nil || !bytes.Equal(data, expected) || r.ContentLength != int64(len(expected)) ||
						r.URL.RequestURI() != "/v0/search/subjects?limit=20&offset=20" ||
						r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Authorization") != "" || r.Method != "POST" {
						t.Error("search filters or credentials changed", err)
					}
				}
				const answer = `{"total":1,"data":[{"id":43558,"type":2,"name":"JOJO的奇妙冒险"}]}`
				main := transportFunc(func(r *http.Request) (*http.Response, error) {
					primary.Add(1)
					check(r)
					switch mode {
					case "dropped":
						return nil, io.ErrUnexpectedEOF
					case "fast":
						return fakeResponse(200, "application/json", answer), nil
					case "limited":
						return fakeResponse(429, "application/json", "{}"), nil
					case "unavailable":
						return fakeResponse(503, "application/json", "{}"), nil
					case "paused":
						<-r.Context().Done()
						return nil, r.Context().Err()
					}
					select {
					case <-r.Context().Done():
						return nil, r.Context().Err()
					case <-time.After(9 * time.Second):
						return fakeResponse(200, "application/json", answer), nil
					}
				})
				backup := transportFunc(func(r *http.Request) (*http.Response, error) {
					other.Add(1)
					check(r)
					if r.URL.Host != "api.bgm.tv" {
						t.Error("wrong origin")
					}
					if mode == "backup failure" {
						return fakeResponse(502, "application/json", "{}"), nil
					}
					if mode == "paused" {
						<-r.Context().Done()
						return nil, r.Context().Err()
					}
					return fakeResponse(200, "application/json", answer), nil
				})
				origin := &fixedSources{RoundTripper: backup, second: main, after: 4 * time.Second, budget: make(chan struct{}, 1)}
				a := app{net: network{remote: origin, proxy: main}}
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if mode == "cancel" {
					time.AfterFunc(2*time.Second, cancel)
				}
				if mode == "busy" {
					origin.budget <- struct{}{}
				}
				if mode == "mirror" {
					// Mirror requests use the regular transport with no second attempt.
					origin.RoundTripper, origin.second = main, backup
					a.origin = "https://player.example.org"
				}
				began := time.Now()
				result, e := a.metadata(ctx, "search", payload, mode == "proxy")
				synctest.Wait()
				failed := mode == "limited" || mode == "unavailable" || mode == "cancel" || mode == "paused"
				if (e != nil) != failed {
					t.Fatal(mode, result, e)
				}
				if !failed && len(obj(result)["items"].([]object)) != 1 {
					t.Fatal(result)
				}
				want := mode == "slow" || mode == "dropped" || mode == "paused" || mode == "backup failure"
				if primary.Load() != 1 || other.Load() > 1 || (other.Load() == 1) != want {
					t.Fatal(mode, primary.Load(), other.Load())
				}
				if mode != "busy" && len(origin.budget) != 0 {
					t.Fatal("request budget not released")
				}
				elapsed := time.Since(began)
				if mode == "paused" && elapsed != 14*time.Second || mode == "slow" && elapsed != 4*time.Second || mode == "backup failure" && elapsed != 9*time.Second {
					t.Fatal(mode, elapsed)
				}
			})
		})
	}
}

func TestSearchRetryOnlyForAnonymousCatalog(t *testing.T) {
	var retries atomic.Int32
	origin := &fixedSources{
		RoundTripper: transportFunc(func(r *http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF }),
		second: transportFunc(func(r *http.Request) (*http.Response, error) {
			retries.Add(1)
			return fakeResponse(200, "application/json", "{}"), nil
		}),
		budget: make(chan struct{}, 1), after: 4 * time.Second,
	}
	a := app{net: network{remote: origin}}
	for _, raw := range []string{bgm + "/search/subjects/other", bgm + "/users/-/collections/99", next + "/search/subjects", "https://other.example.org/v0/search/subjects"} {
		if _, e := a.catalog(t.Context(), raw, object{}, false); e == nil {
			t.Fatal("unexpected retry", raw)
		}
	}
	_, e := remoteJSON(t.Context(), origin, "POST", bgm+"/search/subjects", http.Header{"Authorization": {"Bearer fixture"}}, []byte("{}"))
	if e == nil || retries.Load() != 0 {
		t.Fatal("replayed a non-public request")
	}
}

func TestSearchCancellation(t *testing.T) {
	for _, both := range []bool{true, false} {
		t.Run(strconv.FormatBool(both), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var hits atomic.Int32
				cancelled := make(chan struct{})
				release := make(chan struct{})
				a := app{}
				a.net.remote = transportFunc(func(r *http.Request) (*http.Response, error) {
					if hits.Add(1) == 1 {
						select {
						case <-release:
						case <-r.Context().Done():
							close(cancelled)
							return nil, r.Context().Err()
						}
					}
					return fakeResponse(200, "application/json", `{"data":[],"total":0}`), nil
				})
				query := func(ctx context.Context) error {
					_, err := a.cachedMetadata(ctx, "search", []byte(`{"q":"jojo"}`), false)
					return err
				}
				ctx1, stop1 := context.WithCancel(context.Background())
				ctx2, stop2 := context.WithCancel(context.Background())
				defer stop2()
				done := make(chan error, 2)
				go func() { done <- query(ctx1) }()
				go func() { done <- query(ctx2) }()
				synctest.Wait()
				stop1()
				if e := <-done; e != context.Canceled {
					t.Fatal(e)
				}
				synctest.Wait()
				select {
				case <-cancelled:
					t.Fatal("second browser was waiting")
				default:
				}
				if both {
					stop2()
					if e := <-done; e != context.Canceled {
						t.Fatal(e)
					}
					synctest.Wait()
					select {
					case <-cancelled:
					default:
						t.Fatal("abandoned query was not cancelled")
					}
				} else {
					close(release)
					if e := <-done; e != nil {
						t.Fatal(e)
					}
				}
				if e := query(t.Context()); e != nil {
					t.Fatal(e)
				}
				expected := int32(1)
				if both {
					expected++
				}
				if hits.Load() != expected {
					t.Fatal("unexpected number of lookups", hits.Load())
				}
			})
		})
	}
}
