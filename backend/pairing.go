package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const pairHTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>配对 · Kazumi</title>
      <style>body{background:#101113;color:#fafafa;font:16px/1.6 system-ui;margin:14vh max(7vw,(100vw - 440px)/2)}
      b{font-size:28px;letter-spacing:-1px;color:#ff7956}h1{font-size:38px;margin:56px 0 16px}label{color:#bfc1c5}input{box-sizing:border-box;display:block;font:22px monospace;width:100%;border:none;background:transparent;color:#fff;border-bottom:1px solid #777;padding:16px 0;margin:18px 0}
      p{color:#ff9277}button{padding:13px 24px;background:#ff7956;border:none;border-radius:9px;color:#221611;font:bold 16px system-ui}</style>
      <b>Kazumi</b><h1>连接你的电脑</h1><form method="post" action="/pair"><label>输入电脑上启动 Kazumi 时显示的配对码。只在你信任的设备上使用。<input name="code" placeholder="xxxx xxxx xxxx xxxx" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="none" maxlength="24" required></label><!--error--><button>配对并打开</button></form></html>`

type pairing struct {
	origin, code string
	mu           sync.Mutex
	session      string
	expires      time.Time
}

func hextoken(size int) string { b := make([]byte, size); rand.Read(b); return hex.EncodeToString(b) }
func privateIPv4(host string) bool {
	a, e := netip.ParseAddr(host)
	return e == nil && a.Is4() && a.IsPrivate()
}

func newPairing(host string, port int) *pairing {
	origin := "https://" + host
	if port != 443 {
		origin += ":" + strconv.Itoa(port)
	}
	return &pairing{origin: origin, code: hextoken(8), session: hextoken(32), expires: time.Now().Add(sessionLife)}
}

func (p *pairing) validHost(r *http.Request) bool {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return (privateIPv4(host) || host == "127.0.0.1") && "https://"+r.Host == p.origin
}

func (p *pairing) paired(r *http.Request) bool {
	if !p.validHost(r) {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.expires.After(time.Now()) {
		return false
	}
	for _, cookie := range r.Cookies() {
		if cookie.Name == sessionCookie && subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(p.session)) == 1 {
			return true
		}
	}
	return false
}

func (p *pairing) gate(w http.ResponseWriter, r *http.Request) error {
	if !p.validHost(r) {
		return fail(403, "只接受指定的本地网络地址")
	}
	h := w.Header()
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Cache-Control", "no-store")
	msg := ""
	if r.Method == "POST" && r.URL.Path == "/pair" {
		if r.Header.Get("Origin") != p.origin || mimeType(r.Header.Get("Content-Type")) != "application/x-www-form-urlencoded" {
			return fail(403, "无效配对请求")
		}
		b, e := readBody(w, r, 250, "配对码过长")
		if e != nil {
			return e
		}
		form, _ := url.ParseQuery(string(b))
		code := strings.Map(func(r rune) rune {
			if r == '-' || unicode.IsSpace(r) {
				return -1
			}
			return unicode.ToLower(r)
		}, form.Get("code"))
		if subtle.ConstantTimeCompare([]byte(code), []byte(p.code)) == 1 {
			p.mu.Lock()
			if !p.expires.After(time.Now()) {
				p.session = hextoken(32)
				p.expires = time.Now().Add(sessionLife)
			}
			h.Set("Set-Cookie", sessionCookie+"="+p.session+"; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age="+strconv.Itoa(max(1, int(time.Until(p.expires).Seconds()))))
			p.mu.Unlock()
			h.Set("Location", "/")
			w.WriteHeader(303)
			return nil
		}
		msg = `<p role="alert">配对码不匹配，请核对后重试。</p>`
	} else if r.Method != "GET" || r.URL.Path != "/" && r.URL.Path != "/index.html" {
		return fail(401, "请刷新网页，输入本机终端显示的配对码")
	}
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	w.WriteHeader(401)
	io.WriteString(w, strings.Replace(pairHTML, "<!--error-->", msg, 1))
	return nil
}
