package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	assets "kazumi/web"
)

const sessionCookie = "__Host-kazumi"
const cookieFlags = "; Path=/; Secure; HttpOnly; SameSite=Lax"
const sessionLife = 12 * time.Hour

type window struct {
	attempts int
	until    time.Time
}

type limiter struct {
	mu      sync.Mutex
	clients map[string]window
}

func (l *limiter) allow(client string, limit int) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.clients == nil {
		l.clients = make(map[string]window)
	}
	now := time.Now()
	current, exists := l.clients[client]
	if !current.until.After(now) {
		if !exists && len(l.clients) >= 1024 {
			var oldest string
			var expiry time.Time
			for key, w := range l.clients {
				if expiry.IsZero() || w.until.Before(expiry) {
					oldest, expiry = key, w.until
				}
			}
			delete(l.clients, oldest)
		}
		current = window{until: now.Add(time.Minute)}
	}
	if current.attempts >= limit {
		return int((current.until.Sub(now) + time.Second - 1) / time.Second)
	}
	current.attempts++
	l.clients[client] = current
	return 0
}

func (l *limiter) reset(key string) { l.mu.Lock(); delete(l.clients, key); l.mu.Unlock() }

func unixTransport(path string) *http.Transport {
	return &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", path)
		},
		DisableCompression: true, MaxIdleConnsPerHost: 16, IdleConnTimeout: time.Minute,
	}
}

func sameSite(r *http.Request, origin string) bool {
	site := r.Header.Get("Sec-Fetch-Site")
	return r.Header.Get("Origin") == origin && (site == "" || site == "same-origin")
}

type sessionID [sha256.Size]byte

const sessionBytes = 32
const sessionChars = (sessionBytes*8 + 5) / 6 // unpadded base64url

func cookieID(value string) sessionID {
	if len(value) != sessionChars {
		return sessionID{}
	}
	var buf [sessionChars]byte
	copy(buf[:], value)
	return sha256.Sum256(buf[:])
}

// The usual request contains just our unquoted, 32-byte session token.
// Leave quoted values and multiple cookies to net/http.
func requestSession(r *http.Request) sessionID {
	if fields := r.Header.Values("Cookie"); len(fields) == 1 {
		if raw, ok := strings.CutPrefix(fields[0], sessionCookie+"="); ok && !strings.ContainsAny(raw, ";\"") {
			return cookieID(raw)
		}
	}
	if c, e := r.Cookie(sessionCookie); e == nil && c.Value != "" {
		return cookieID(c.Value)
	}
	return sessionID{}
}

type session struct {
	identity
	expires                           time.Time
	id, device                        string
	started, seen, playing, lastPulse int64
	sequence                          uint64
}

type loginGate struct {
	origin, dir, previous, current   string
	verifier                         http.RoundTripper
	template, csp, joinPage, joinCSP string
	store                            *memberStore
	picture                          []byte
	ask                              *askGate
	attempts                         limiter
	*sessionBook
}

func newLogin(origin, socket, dir, rename string, ask *askGate) (*loginGate, error) {
	prev, current, ok := strings.Cut(rename, ":")
	if rename != "" && (!ok || prev == "" || current == "" || prev == current || strings.Contains(current, ":") || strings.IndexFunc(rename, unicode.IsSpace) >= 0) {
		return nil, errors.New("请将 KAZUMI_PROFILE_RENAME 设置为旧登录名:新登录名")
	}
	html, e := assets.Files.ReadFile("server/login.html")
	if e != nil {
		return nil, e
	}
	pic, e := assets.Files.ReadFile("server/coast.webp")
	if e != nil {
		return nil, e
	}
	script, e := assets.Files.ReadFile("server/join.js")
	if e != nil {
		return nil, e
	}
	template := string(html)
	page := registrationPage(template, string(script))
	return &loginGate{origin: origin, dir: dir, previous: prev, current: current, verifier: unixTransport(socket),
		template: template, csp: loginCSP(template), joinPage: page, joinCSP: loginCSP(page),
		picture: pic, ask: ask, sessionBook: newSessionBook()}, nil
}

func loginCSP(template string) string {
	hash := func(tag string) string {
		_, rest, _ := strings.Cut(template, "<"+tag+">")
		src, _, _ := strings.Cut(rest, "</"+tag+">")
		sum := sha256.Sum256([]byte(strings.ReplaceAll(src, "\r\n", "\n")))
		return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
	}
	return "default-src 'none'; img-src 'self' data:; style-src " + hash("style") + "; script-src " + hash("script") + "; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
}

func registrationPage(template, script string) string {
	before, rest, _ := strings.Cut(template, "<script>")
	_, after, _ := strings.Cut(rest, "</script>")
	replacer := strings.NewReplacer(
		"登录 · 番映", "受邀注册 · 番映",
		"欢迎回来", "欢迎加入",
		"登录番映，继续追番。", "设置你的番映账号。每份邀请仅限一人使用。",
		`action="/login"`, `action="/login?join"`,
		`placeholder="请输入账号"`, `pattern="[a-zA-Z0-9_]{3,24}" maxlength="24" placeholder="3–24 位字母、数字或下划线"`,
		"current-password", "new-password",
		`placeholder="请输入密码"`, `minlength="10" maxlength="128" placeholder="至少 10 位"`,
		`<button type="submit"><span>登录`, `<button type="submit" disabled><span>注册并登录`,
	)
	return replacer.Replace(before) + "<script>" + script + "</script>" + after
}

func (g *loginGate) register(w http.ResponseWriter, r *http.Request, id sessionID) error {
	p, e := readCommand(w, r, g.origin)
	if e != nil {
		return e
	}
	if g.user(id) != "" {
		return fail(409, "已登录，请使用无痕窗口打开邀请链接。")
	}
	value := str(p["token"])
	switch p["op"] {
	case "check":
		_, e = g.store.check(g.store.db, value)
		return e
	case "join":
		member, e := g.store.create(str(p["name"]), str(p["password"]), &value)
		if e != nil {
			return e
		}
		fresh, e := g.issue(member, id, r.UserAgent())
		if e != nil {
			return e
		}
		w.Header().Set("Set-Cookie", sessionCookie+"="+fresh+cookieFlags)
		return nil
	default:
		return bad("无效请求")
	}
}

func (g *loginGate) owner(account identity) string {
	if account.principal != "" {
		return account.principal
	}
	user := account.name
	if user != "" && user == g.current {
		return g.previous
	}
	return user
}

func (g *loginGate) user(id sessionID) string { return g.active(id).name }

func (g *loginGate) active(id sessionID) identity {
	if id == (sessionID{}) {
		return identity{}
	}
	g.mu.RLock()
	s, ok := g.sessions[id]
	g.mu.RUnlock()
	if !ok || !s.expires.After(time.Now()) {
		return identity{}
	}
	return s.identity
}

func (g *loginGate) issue(user identity, old sessionID, agent string) (string, error) {
	fresh := token(sessionBytes)
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	duration, limit := sessionLife, 0
	var publicID, device string
	if g.store != nil {
		if e := g.store.recordLogin(user, now.UnixMilli()); e != nil {
			return "", e
		}
		g.store.count(logins, 1)
		p := g.store.policy.Load()
		duration, limit = time.Duration(p.Hours)*time.Hour, p.Devices
		publicID, device = uuid(), deviceLabel(agent)
	}
	user.stamp = ""
	delete(g.sessions, old)
	// A changed session lifetime must not change the order of evictions.
	var oldest sessionID
	own := []sessionID{}
	for k, v := range g.sessions {
		if !v.expires.After(now) {
			delete(g.sessions, k)
			continue
		}
		if oldest == (sessionID{}) || v.sequence < g.sessions[oldest].sequence {
			oldest = k
		}
		if limit > 0 && user.name == v.name {
			own = append(own, k)
		}
	}
	if limit > 0 && len(own) >= limit {
		sort.Slice(own, func(i, j int) bool { return g.sessions[own[i]].sequence < g.sessions[own[j]].sequence })
		for _, k := range own[:len(own)-limit+1] {
			delete(g.sessions, k)
		}
	}
	if len(g.sessions) >= 128 {
		delete(g.sessions, oldest)
	}
	g.sequence++
	g.sessions[cookieID(fresh)] = session{identity: user, expires: now.Add(duration), id: publicID, device: device,
		started: now.UnixMilli(), seen: now.UnixMilli(), sequence: g.sequence}
	return fresh, nil
}

func (g *loginGate) authenticate(w http.ResponseWriter, r *http.Request, auth, name, password string) (identity, int) {
	client := first(r.Header.Get("X-Kazumi-Client"), "unknown")
	if retry := g.attempts.allow(client, 10); retry > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		return identity{}, 429
	}
	if g.store != nil && name != "" {
		member, found, err := g.store.authenticate(name, password)
		if err != nil {
			return identity{}, 503
		}
		if found {
			if member.name == "" {
				return identity{}, 401
			}
			g.attempts.reset(client)
			return member, 204
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://localhost/verify", nil)
	req.Header.Set("Authorization", auth)
	res, e := g.verifier.RoundTrip(req)
	if e != nil {
		return identity{}, 503
	}
	defer res.Body.Close()
	if res.ContentLength != 0 {
		io.Copy(io.Discard, io.LimitReader(res.Body, 8192))
	}
	switch res.StatusCode {
	case 204:
		g.attempts.reset(client)
		return identity{name: name}, 204
	case 401:
		return identity{}, 401
	}
	return identity{}, 503
}

// These values are constant. Request-specific overrides use Header.Set,
// which replaces the whole slice and leaves the policy untouched.
var loginPolicy = http.Header{
	"Cache-Control":                {"no-store"},
	"Referrer-Policy":              {"same-origin"},
	"X-Content-Type-Options":       {"nosniff"},
	"X-Frame-Options":              {"DENY"},
	"Cross-Origin-Resource-Policy": {"same-origin"},
}

func (g *loginGate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	maps.Copy(h, loginPolicy)
	if !fromProxy(r, g.origin, true) {
		w.WriteHeader(403)
		return
	}
	path := r.URL.Path
	if path == "/login/coast.webp" && r.Method == "GET" {
		h.Set("Content-Type", "image/webp")
		h.Set("Cache-Control", "private, max-age=86400")
		w.Write(g.picture)
		return
	}
	id := requestSession(r)
	if g.store != nil && r.RequestURI == "/login?join" {
		if r.Method == "GET" {
			h.Set("Content-Type", "text/html; charset=utf-8")
			h.Set("Content-Security-Policy", g.joinCSP)
			io.WriteString(w, g.joinPage)
		} else {
			commandReply(w, r, object{"ok": true}, g.register(w, r, id))
		}
		return
	}
	if g.store != nil && r.RequestURI == "/login?activity" {
		p, e := readCommand(w, r, g.origin)
		if e != nil {
			commandReply(w, r, nil, e)
			return
		}
		w.WriteHeader(g.store.activity(id, str(p["event"])))
		return
	}
	redirect := func(path string) { h.Set("Location", path); w.WriteHeader(303) }
	switch path {
	case "/api/ask":
		user := g.active(id)
		if g.store != nil && user.name != "" {
			allowed, e := g.store.canAsk(user.name)
			if e != nil {
				commandReply(w, r, nil, e)
				return
			}
			if !allowed {
				commandReply(w, r, nil, fail(403, "管理员已暂停 AI 找番。"))
				return
			}
		}
		if e := g.ask.handle(w, r, g.origin, g.owner(user)); e != nil {
			replyError(w, r, e)
		}
		return
	case "/api/profile":
		if e := g.profileRequest(w, r, id); e != nil {
			replyError(w, r, e)
		}
		return
	case "/check":
		if r.Method != "GET" {
			w.WriteHeader(404)
			return
		}
		if g.store != nil {
			uri, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Uri"), "?")
			view := r.Header.Get("X-Forwarded-Method") == "GET" && (uri == "/" || uri == "/index.html")
			live, e := g.store.visit(id, view)
			if e != nil {
				w.WriteHeader(503)
				return
			}
			if live {
				w.WriteHeader(204)
				return
			}
		} else if g.user(id) != "" {
			w.WriteHeader(204)
			return
		}
		// Do not let a browser replay cached Basic credentials after logout.
		if auth := r.Header.Get("Authorization"); auth != "" && r.Header.Get("Sec-Fetch-Site") == "" && r.Header.Get("Sec-Fetch-Mode") != "navigate" {
			if !strings.HasPrefix(strings.ToLower(auth), "basic ") {
				w.WriteHeader(401)
				return
			}
			_, status := g.authenticate(w, r, auth, "", "")
			w.WriteHeader(status)
			return
		}
		uri, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Uri"), "?")
		if r.Header.Get("X-Forwarded-Method") == "GET" && (uri == "/" || uri == "/index.html") && strings.Contains(r.Header.Get("Accept"), "text/html") {
			redirect("/login")
			return
		}
		w.WriteHeader(401)
		return
	case "/login":
		if r.Method == "GET" {
			if g.user(id) != "" {
				redirect("/")
				return
			}
			status, message := 200, ""
			switch r.URL.Query().Get("error") {
			case "invalid":
				message = "账号或密码有误，请重新输入。"
			case "limit":
				status = 429
				message = "尝试次数过多，请稍后再试。"
			case "unavailable":
				status = 503
				message = "登录服务暂不可用，请稍后重试。"
			}
			h.Set("Content-Type", "text/html; charset=utf-8")
			h.Set("Content-Security-Policy", g.csp)
			w.WriteHeader(status)
			page := g.template
			if g.store != nil {
				if notice := g.store.policy.Load().Announcement; notice != "" {
					safe := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(notice)
					page = strings.Replace(page, "登录番映，继续追番。", safe, 1)
				}
			}
			io.WriteString(w, strings.Replace(page, "<!--error-->", message, 1))
			return
		}
	case "/logout":
	default:
		w.WriteHeader(404)
		return
	}
	if r.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	if !sameSite(r, g.origin) {
		w.WriteHeader(403)
		return
	}
	if path == "/logout" {
		g.mu.Lock()
		if row, ok := g.sessions[id]; g.store != nil && ok && row.expires.After(time.Now()) {
			if e := g.store.logEvent("会话", "主动退出", row.name); e != nil {
				log.Print("暂时无法保存退出记录")
			}
		}
		delete(g.sessions, id)
		g.mu.Unlock()
		h.Set("Set-Cookie", sessionCookie+"=; Max-Age=0"+cookieFlags)
		h.Set("Clear-Site-Data", `"cache"`)
		redirect("/login")
		return
	}
	if mimeType(r.Header.Get("Content-Type")) != "application/x-www-form-urlencoded" {
		w.WriteHeader(415)
		return
	}
	b, e := readBody(w, r, 8192, "数据过大")
	if e != nil {
		w.WriteHeader(413)
		return
	}
	form, e := url.ParseQuery(string(b))
	name, pass := form.Get("username"), form.Get("password")
	if e != nil || len(form) != 2 || len(form["username"]) != 1 || len(form["password"]) != 1 || name == "" || pass == "" || strings.Contains(name, ":") || strings.ContainsAny(name+pass, "\x00\r\n") {
		w.WriteHeader(400)
		return
	}
	if name == g.previous {
		redirect("/login?error=invalid")
		return
	}
	member, status := g.authenticate(w, r, "Basic "+base64.StdEncoding.EncodeToString([]byte(name+":"+pass)), name, pass)
	if g.store != nil && (status == 401 || status == 429) {
		g.store.count(failures, 1)
	}
	if status == 401 {
		redirect("/login?error=invalid")
		return
	}
	if status != 204 {
		if r.Header.Get("Sec-Fetch-Mode") != "navigate" {
			w.WriteHeader(status)
			return
		}
		if status == 429 {
			redirect("/login?error=limit")
		} else {
			redirect("/login?error=unavailable")
		}
		return
	}
	fresh, e := g.issue(member, id, r.UserAgent())
	if e != nil {
		var se *serviceError
		if errors.As(e, &se) && se.code == 401 {
			redirect("/login?error=invalid")
		} else {
			w.WriteHeader(503)
		}
		return
	}
	h.Set("Set-Cookie", sessionCookie+"="+fresh+cookieFlags)
	redirect("/")
}
