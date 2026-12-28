package main

import (
	"bytes"
	"crypto/hmac"
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	assets "kazumi/web"
)

// The SSH launcher can choose any available unprivileged loopback port.
// Reject alternate spellings so the Origin must describe the same endpoint.
func validAdminHost(host string) bool {
	port, ok := strings.CutPrefix(host, "127.0.0.1:")
	if !ok || len(port) < 4 || len(port) > 5 {
		return false
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1024 && n <= 65535 && strconv.Itoa(n) == port
}

// encoding/json replaces an unpaired \u surrogate with U+FFFD. Do not let
// two distinct passwords silently turn into the same string at registration.
// raw is a valid JSON string returned by json.Unmarshal.
func validEscapes(raw []byte) bool {
	for i := 0; i+1 < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if raw[i] != 'u' {
			continue
		}
		code, _ := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		i += 4
		if code < 0xd800 || code > 0xdfff {
			continue
		}
		if code >= 0xdc00 || i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
			return false
		}
		low, _ := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
		if low < 0xdc00 || low > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

func readCommand(w http.ResponseWriter, r *http.Request, origin string) (object, error) {
	if r.Method != "POST" || !sameSite(r, origin) || r.Header.Get("X-Kazumi") != "web" ||
		r.Header.Get("Content-Type") != "application/json" {
		return nil, fail(403, "仅接受本站请求")
	}
	b, e := readBody(w, r, 4096, "请求过长")
	if e != nil {
		return nil, e
	}
	var p object
	if json.Unmarshal(b, &p) != nil || p == nil {
		return nil, bad("请求格式有误")
	}
	if bytes.Contains(b, []byte(`\u`)) && strings.ContainsRune(str(p["password"]), '\ufffd') {
		var raw map[string]json.RawMessage
		if json.Unmarshal(b, &raw) != nil || !validEscapes(raw["password"]) {
			p["password"] = nil
		}
	}
	return p, nil
}

func commandReply(w http.ResponseWriter, r *http.Request, result object, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		var se *serviceError
		if !errors.As(err, &se) {
			err = fail(503, "服务暂不可用，请稍后重试。")
		}
		replyError(w, r, err)
		return
	}
	jsonReply(w, r, 200, result, false)
}

type adminGate struct {
	dir, origin string
	web         fs.FS
	store       *memberStore
	mu          sync.Mutex
	ticket      string
	sessions    []adminSession
	monitor     serviceMonitor
}

type adminSession struct {
	id      sessionID
	expires time.Time
}

// The SSH user can read the ticket via the private group of the setgid
// directory. A fresh ticket replaces the old file before admitting a session.
func (a *adminGate) rotate() error {
	value := token(32)
	f, e := os.CreateTemp(a.dir, "ticket.")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.WriteString(value)
	if e == nil {
		e = f.Chmod(0640)
	}
	if closeErr := f.Close(); e == nil {
		e = closeErr
	}
	if e != nil {
		return e
	}
	if e = replaceFile(f.Name(), filepath.Join(a.dir, "ticket")); e != nil {
		return e
	}
	a.ticket = value
	return nil
}

func (a *adminGate) authorize(p object, key string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	if p["op"] == "enter" && hmac.Equal([]byte(str(p["ticket"])), []byte(a.ticket)) {
		if e := a.rotate(); e != nil {
			return "", e
		}
		if len(a.sessions) >= 8 {
			a.sessions = a.sessions[1:]
		}
		fresh := token(32)
		a.sessions = append(a.sessions, adminSession{cookieID(fresh), now.Add(2 * time.Hour)})
		return fresh, nil
	}
	id := cookieID(key)
	for i, s := range a.sessions {
		if s.id == id && s.expires.After(now) {
			if p["op"] == "exit" {
				a.sessions = append(a.sessions[:i], a.sessions[i+1:]...)
			}
			return "", nil
		}
	}
	return "", fail(401, "请通过 SSH 启动器重新打开后台。")
}

var adminFiles = map[string]struct{ mime, file string }{
	"/":              {"text/html; charset=utf-8", "server/admin.html"},
	"/admin.css":     {"text/css; charset=utf-8", "server/admin.css"},
	"/admin.js":      {"text/javascript; charset=utf-8", "server/admin.js"},
	"/symbol.svg":    {"image/svg+xml", "symbol.svg"},
	"/display.woff2": {"font/woff2", "fonts/display.woff2"},
}

func (a *adminGate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "same-origin")
	data, e := a.handle(w, r)
	if data != nil || e != nil {
		commandReply(w, r, data, e)
	}
}

func (a *adminGate) handle(w http.ResponseWriter, r *http.Request) (object, error) {
	local, _ := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	origin, site := r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site")
	adminOrigin := "http://" + r.Host
	if local == nil || local.Network() != "unix" || !validAdminHost(r.Host) ||
		(origin != "" && origin != adminOrigin) || (site != "" && site != "same-origin" && site != "none") {
		return nil, fail(403, "拒绝访问")
	}
	if r.Method == "GET" {
		if r.RequestURI == "/health" {
			return object{"service": "fanying-admin"}, nil
		}
		asset, ok := adminFiles[r.RequestURI]
		if !ok {
			return nil, fail(404, "没有此页面")
		}
		root := a.web
		if strings.HasPrefix(asset.file, "server/") {
			root = assets.Files
		}
		b, e := fs.ReadFile(root, asset.file)
		if e != nil {
			return nil, e
		}
		w.Header().Set("Content-Type", asset.mime)
		w.Write(b)
		return nil, nil
	}
	if r.RequestURI != "/manage" {
		return nil, fail(404, "没有此操作")
	}
	p, e := readCommand(w, r, adminOrigin)
	if e != nil {
		return nil, e
	}
	session, e := a.authorize(p, r.Header.Get("X-Admin-Session"))
	if e != nil {
		return nil, e
	}
	if session != "" {
		if e = a.store.logEvent("安全", "登录管理后台", "SSH"); e != nil {
			return nil, e
		}
		return object{"session": session}, nil
	}
	var inviteID int64
	var link string
	switch p["op"] {
	case "exit":
		if e = a.store.logEvent("安全", "退出管理后台", "SSH"); e != nil {
			return nil, e
		}
		return object{"ok": true}, nil
	case "invite":
		var value string
		inviteID, value, e = a.store.invite(p)
		link = a.origin + "/login?join#" + value
	case "revoke":
		e = a.store.revoke(p["id"])
	case "create":
		_, e = a.store.create(str(p["name"]), str(p["password"]), nil)
	case "settings":
		e = a.store.configure(p)
	case "kick":
		if !isString(p["name"]) || has(p, "id") && str(p["id"]) == "" {
			return nil, bad("请选择会话")
		}
		e = a.store.kick(str(p["name"]), str(p["id"]))
	case "list":
	default:
		e = a.store.manage(p)
	}
	if e != nil {
		return nil, e
	}
	state, e := a.store.snapshot()
	if e != nil {
		return nil, e
	}
	if inviteID != 0 {
		state["id"], state["link"] = inviteID, link
	}
	state["health"], e = a.monitor.health()
	return state, e
}

// This is a separate listener, never a route on the public web or login
// server. A configuration error must disable startup, not expose a fallback.
func (g *loginGate) openAdmin(dir, users string, web fs.FS) (net.Listener, *adminGate, error) {
	gateway := strings.Split(users, ",")
	for i := range gateway {
		gateway[i] = strings.TrimSpace(gateway[i])
		if gateway[i] == "" || !filepath.IsAbs(dir) {
			return nil, nil, errors.New("请配置独立后台目录和网关账号保留名单")
		}
	}
	info, e := os.Lstat(dir)
	if e != nil || !info.IsDir() || info.Mode().Perm()&0027 != 0 {
		return nil, nil, errors.New("请配置仅限服务和 SSH 管理员访问的后台目录")
	}
	store, e := openMembers(filepath.Join(g.dir, "accounts"), append(gateway, g.previous, g.current))
	if e != nil {
		return nil, nil, e
	}
	a := &adminGate{dir: dir, origin: g.origin, web: web, store: store}
	socket := filepath.Join(dir, "accounts.sock")
	l, e := listenPrivate(socket)
	if e == nil {
		e = os.Chmod(socket, 0660)
	}
	if e == nil {
		e = a.rotate()
	}
	if e != nil {
		if l != nil {
			l.Close()
		}
		store.db.Close()
		return nil, nil, e
	}
	a.monitor.init(filepath.Join(g.dir, "accounts"), web)
	g.sessionBook = store.sessionBook
	g.store = store
	return l, a, nil
}
