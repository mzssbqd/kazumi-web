package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type config struct {
	origin              string
	unix                bool
	pair                *pairing
	official            bool
	dandanID, dandanKey string
	tmdb, fanart        string
}

type app struct {
	config
	ops         *memberStore
	files       webFiles
	net         network
	cache       responseCache
	dailyCache  responseCache
	feeds       episodeFeeds
	streams     mediaStore
	rooms       roomHub
	cast        devices
	ask         *askGate
	resolver    browserResolver
	index       *danIndex
	features    sync.Once
	featureJSON encodedJSON
	assetTags   sync.Map
}

func (a *app) cloud() bool  { return a.origin != "" }
func (a *app) signed() bool { return a.dandanID != "" && a.dandanKey != "" }
func (a *app) capabilities() object {
	ai := a.ask != nil && a.pair == nil
	result := object{"ai": ai, "proxy": !a.cloud() && a.net.proxy != nil, "danmaku": a.cloud() || a.signed()}
	if a.cloud() {
		sources := []string{"Bilibili", "Gamer", "Animeko", "爱奇艺"}
		if a.signed() {
			sources = append(sources, "DanDanPlay")
		}
		result["danmakuProviders"] = sources
		result["danmakuSource"] = "Bilibili"
	}
	if a.signed() {
		result["danmakuSource"] = "DanDanPlay"
	}
	return result
}

var validHost = regexp.MustCompile(`^(localhost|127\.0\.0\.1)(:\d{1,5})?$`)

func fromProxy(r *http.Request, origin string, unix bool) bool {
	local := r.RemoteAddr == "@" || r.RemoteAddr == "" || strings.HasPrefix(r.RemoteAddr, "/")
	if !unix {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		local = host == "127.0.0.1"
	}
	return local && r.Header.Get("X-Forwarded-Proto") == "https" && "https://"+r.Host == origin &&
		(r.Header.Get("Sec-Fetch-Site") != "cross-site" || r.Method == "GET")
}

func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if a.ops != nil {
		tracked := a.ops.record(w, r)
		defer a.ops.complete(tracked)
		w = tracked
	}
	if err := a.handle(w, r); err != nil {
		replyError(w, r, err)
	}
}

const webPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; connect-src 'self' ws://127.0.0.1:* ws://localhost:* "
const otherPolicy = " https: http: blob:; media-src 'self' blob: https: http:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"

func (a *app) handle(w http.ResponseWriter, r *http.Request) error {
	expected := "http://" + r.Host
	socket := ""
	switch {
	case a.cloud():
		if !fromProxy(r, a.origin, a.unix) {
			return fail(403, "仅接受本站 HTTPS 请求")
		}
		expected = a.origin
	case a.pair != nil:
		expected = a.pair.origin
		socket = "wss:" + strings.TrimPrefix(expected, "https:")
	case !validHost.MatchString(r.Host):
		return fail(403, "仅允许本机访问")
	}
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	if socket == "" {
		h.Set("Content-Security-Policy", webPolicy+otherPolicy)
	} else {
		h.Set("Content-Security-Policy", webPolicy+socket+otherPolicy)
	}
	if a.pair != nil && !a.pair.paired(r) {
		return a.pair.gate(w, r)
	}
	p := r.URL.Path
	if a.ops != nil && (p == "/api/stream" || strings.HasPrefix(p, "/media/")) && !a.ops.policy.Load().Relay {
		return fail(403, "管理员已暂停视频中转，请尝试直连。")
	}
	origin := r.Header.Get("Origin")
	if r.RequestURI == "/together" && !a.cloud() && r.Header.Get("Upgrade") != "" {
		if origin != expected {
			return fail(403, "仅接受本站请求")
		}
		a.rooms.serve(w, r, a.net.dialer)
		return nil
	}
	if strings.HasPrefix(p, "/api/") {
		if r.Method != "POST" || r.Header.Get("X-Kazumi") != "web" || (a.cloud() || origin != "") && origin != expected {
			return fail(403, "仅接受本站请求")
		}
		if p == "/api/ask" {
			if a.cloud() || a.pair != nil {
				return fail(403, "请通过登录服务检索")
			}
			return a.ask.handle(w, r, expected, "local")
		}
		value, err := a.api(w, r, p[5:])
		if err != nil {
			return err
		}
		jsonReply(w, r, 200, value, p == "/api/danmaku")
		return nil
	}
	if r.Method != "GET" && r.Method != "HEAD" {
		return fail(405, "不支持的操作")
	}
	if strings.HasPrefix(p, "/media/") {
		return a.streams.relay(w, r, a.net)
	}
	return a.static(w, r)
}

func (a *app) api(w http.ResponseWriter, r *http.Request, action string) (any, error) {
	if a.cloud() && slices.Contains([]string{"cast", "resolve", "proxy-test"}, action) {
		return nil, fail(404, "云端未启用此接口")
	}
	ctx := r.Context()
	mime := r.Header.Get("Content-Type")
	if action == "trace" {
		if !slices.Contains([]string{"image/png", "image/jpeg", "image/webp"}, mime) {
			return nil, bad("请选择 PNG、JPEG 或 WebP 文件")
		}
		b, e := readBody(w, r, 8*MiB, "数据过大")
		if e != nil {
			return nil, e
		}
		return remoteJSON(ctx, a.net.remote, "POST", "https://api.trace.moe/search?anilistInfo=2", http.Header{"Content-Type": {mime}}, b)
	}
	if !strings.HasPrefix(mime, "application/json") {
		return nil, bad("需要 JSON")
	}
	limit := int64(384 * 1024)
	if action == "webdav" {
		limit = 8 * MiB
	}
	body, err := readBody(w, r, limit, "数据过大")
	if err != nil {
		return nil, err
	}
	proxy := !a.cloud() && r.Header.Get("X-Kazumi-Proxy") == "1"
	// Cache only public catalog actions. Validate the JSON on the first
	// lookup, then serve the immutable encoded body without parsing it again.
	switch action {
	case "trending", "calendar", "search", "detail", "episodes", "relations", "characters", "staff", "comments", "episode-comments", "character", "character-comments", "catalog", "plugin", "releases":
		return a.cachedMetadata(ctx, action, body, proxy)
	}
	var p object
	if json.Unmarshal(body, &p) != nil || p == nil {
		return nil, bad("请求格式有误")
	}
	switch action {
	case "daily":
		return a.daily(ctx, dayNumber(time.Now()), proxy)
	case "profile":
		return nil, fail(403, "资料仅通过登录服务访问")
	case "document":
		return a.net.document(ctx, p)
	case "resolve":
		return a.resolver.resolve(ctx, p)
	case "cast":
		return a.cast.handle(ctx, p)
	case "stream":
		return a.streams.create(p)
	case "webdav":
		return a.net.webdav(ctx, p, a.cloud())
	case "bgm-sync":
		return a.bgmSync(ctx, p)
	case "proxy-test":
		_, e := a.metadata(ctx, "detail", object{"id": float64(311)}, true)
		return object{"ok": true}, e
	case "capabilities":
		if a.ops != nil && !a.ops.policy.Load().AI {
			value := a.capabilities()
			value["ai"] = false
			return value, nil
		}
		a.features.Do(func() { a.featureJSON, _ = encode(a.capabilities()) })
		return a.featureJSON, nil
	case "danmaku":
		if a.cloud() && (!a.signed() || truth(p["aggregate"]) || truth(p["source"]) && p["source"] != "DanDanPlay") {
			if has(p, "episode") && !has(p, "q") {
				return a.publicEpisode(ctx, sha256.Sum256(body), p)
			}
			return a.publicDanmaku(ctx, p)
		}
	}
	if action == "danmaku" {
		return a.cachedMetadata(ctx, action, body, proxy)
	}
	return nil, fail(404, "未知接口")
}

func (a *app) cachedMetadata(ctx context.Context, action string, body []byte, proxy bool) (any, error) {
	key := "metadata:" + action + ":" + digest(string(body))
	if proxy {
		key = "proxy:" + key
	}
	return a.cache.lookup(ctx, key, 5*time.Minute, action == "search", func(ctx context.Context) (any, error) {
		var p object
		if json.Unmarshal(body, &p) != nil || p == nil {
			return nil, bad("请求格式有误")
		}
		return encoded(a.metadata(ctx, action, p, proxy))
	})
}

var mimeTypes = map[string]string{
	".txt": "text/plain; charset=utf-8", ".html": "text/html; charset=utf-8", ".js": "text/javascript",
	".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json",
	".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2",
	".mp4": "video/mp4", ".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t", ".vtt": "text/vtt",
}

func (a *app) embeddedTag(name, encoding string, f fs.File) string {
	key := name + "\x00" + encoding
	if tag, ok := a.assetTags.Load(key); ok {
		return tag.(string)
	}
	h := sha256.New()
	if file, ok := f.(io.ReaderAt); ok {
		_, _ = io.Copy(h, io.NewSectionReader(file, 0, 1<<62))
	} else {
		return ""
	}
	tag := fmt.Sprintf(`"%x"`, h.Sum(nil))
	a.assetTags.Store(key, tag)
	return tag
}

func (a *app) static(w http.ResponseWriter, r *http.Request) error {
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	if !fs.ValidPath(name) || strings.ContainsAny(name, "\\\x00") {
		return fail(404, "地址无效")
	}
	asset := strings.HasPrefix(name, "assets/")
	ext := path.Ext(name)
	h := w.Header()
	var file fs.File
	if asset && (ext == ".js" || ext == ".css") {
		h.Set("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			file, _ = a.files.Open(name + ".gz")
			if file != nil {
				h.Set("Content-Encoding", "gzip")
			}
		}
	}
	if file == nil {
		file, _ = a.files.Open(name)
	}
	if file == nil {
		return fail(404, "找不到资源")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		h.Del("Content-Encoding")
		return fail(404, "找不到资源")
	}
	h.Set("Content-Type", first(mimeTypes[ext], "application/octet-stream"))
	if asset {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	tag := fmt.Sprintf(`"%d-%d"`, info.Size(), info.ModTime().UnixMilli())
	if info.ModTime().IsZero() {
		// Embedded files have no mtime. A content-based validator prevents
		// stale same-size HTML or worker files across executable upgrades.
		tag = a.embeddedTag(name, h.Get("Content-Encoding"), file)
	}
	if tag != "" {
		h.Set("ETag", tag)
	}
	if tag != "" && tag == r.Header.Get("If-None-Match") {
		w.WriteHeader(304)
		return nil
	}
	h.Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	if r.Method != "HEAD" {
		if _, err = io.Copy(w, file); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
	return nil
}
