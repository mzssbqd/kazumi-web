package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

var (
	directMedia   = regexp.MustCompile(`(?i)\.(?:m3u8|mp4|webm|m4v|mov)(?:[?#]|$)`)
	resolvedHLS   = regexp.MustCompile(`(?i)\.m3u8(?:[?#]|$)`)
	textResource  = regexp.MustCompile(`(?i)^(?:text/|application/(?:json|javascript|x-javascript|xml|xhtml\+xml))`)
	videoResource = regexp.MustCompile(`(?i)video/|mpegurl`)
)

type browserResolver struct {
	running atomic.Int32
	net     network
	binary  string
}

func chromiumPath() string {
	if bin := os.Getenv("KAZUMI_CHROMIUM"); bin != "" {
		return bin
	}
	folder := os.Getenv("PLAYWRIGHT_BROWSERS_PATH")
	if folder == "" {
		cache, _ := os.UserCacheDir()
		folder = filepath.Join(cache, "ms-playwright")
	}
	for _, pattern := range []string{"chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell*", "chromium_headless_shell-*/chrome-*/headless_shell*"} {
		files, _ := filepath.Glob(filepath.Join(folder, pattern))
		for _, file := range slices.Backward(files) {
			if strings.HasSuffix(file, ".pak") || strings.HasSuffix(file, ".zip") {
				continue
			}
			if info, e := os.Stat(file); e == nil && info.Mode().IsRegular() {
				return file
			}
		}
	}
	for _, name := range []string{"google-chrome", "chromium", "chromium-browser", "chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"} {
		if bin, e := exec.LookPath(name); e == nil {
			return bin
		}
	}
	if runtime.GOOS == "windows" {
		return filepath.Join(os.Getenv("ProgramFiles"), "Google", "Chrome", "Application", "chrome.exe")
	}
	return ""
}

type browserResource struct {
	url, typ, origin string
	body             []byte
	status           int
}

func (b *browserResolver) load(ctx context.Context, raw string, h http.Header) (browserResource, error) {
	res, e := b.net.outgoing(ctx, raw, "GET", h, nil, false)
	if e != nil {
		return browserResource{}, e
	}
	defer res.Body.Close()
	result := browserResource{url: res.Request.URL.String(), typ: res.Header.Get("Content-Type"), origin: res.Header.Get("Access-Control-Allow-Origin"), status: res.StatusCode}
	if textResource.MatchString(result.typ) {
		result.body, e = limited(res.Body, 2*MiB)
	}
	return result, e
}

type protocol interface {
	read() ([]byte, error)
	write([]byte) error
	close()
}

type browserEvent struct {
	ID                    int
	SessionID             string
	Method                string
	Params, Result, Error object
}

type resourceReply struct {
	session, id string
	resource    browserResource
}

func (b *browserResolver) resolve(parent context.Context, p object) (any, error) {
	url, e := publicURL(str(p["url"]))
	if e != nil {
		return nil, e
	}
	raw := url.String()
	ref := ""
	if truth(p["referer"]) {
		u, e := publicURL(str(p["referer"]))
		if e != nil {
			return nil, e
		}
		ref = u.String()
	}
	ua := cut(str(p["ua"]), 500)
	if b.running.Add(1) > 2 {
		b.running.Add(-1)
		return nil, bad("有其他页面正在解析，请稍后再试")
	}
	defer b.running.Add(-1)
	dir, e := os.MkdirTemp("", "kazumi-chromium-")
	if e != nil {
		return nil, e
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(parent, 19*time.Second)
	defer cancel()
	binary := b.binary
	if binary == "" {
		binary = chromiumPath()
	}
	unavailable := bad("未能启动独立 Chromium，请安装 Chrome 或 Playwright Chromium")
	if binary == "" {
		return nil, unavailable
	}
	// Browser networking is disabled independently of interception. Only the
	// checked Go transport can supply response bodies. Never inherit service
	// credentials or the user's browser profile.
	cmd := exec.CommandContext(ctx, binary, "--headless", "--disable-extensions", "--no-first-run", "--no-default-browser-check",
		"--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-breakpad",
		"--disable-features=MediaRouter,Translate", "--disable-quic",
		"--proxy-server=http://offline.invalid:1", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--user-data-dir="+dir, "--lang=zh-CN",
		"--password-store=basic", "--use-mock-keychain", "--mute-audio")
	cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "PATH=" + os.Getenv("PATH")}
	if runtime.GOOS == "windows" {
		cmd.Env = append(cmd.Env, "SYSTEMROOT="+os.Getenv("SYSTEMROOT"), "TEMP="+dir)
	}
	pipe, e := startChrome(ctx, cmd, dir)
	if e != nil {
		return nil, unavailable
	}
	defer func() { pipe.close(); cancel(); cmd.Wait() }()
	events := make(chan browserEvent, 64)
	go func() {
		defer close(events)
		for {
			data, err := pipe.read()
			if err != nil {
				return
			}
			var v browserEvent
			if json.Unmarshal(data, &v) != nil {
				return
			}
			select {
			case events <- v:
			case <-ctx.Done():
				return
			}
		}
	}()
	return b.inspect(ctx, pipe, events, raw, ref, ua)
}

func (b *browserResolver) inspect(ctx context.Context, pipe protocol, events <-chan browserEvent, raw, ref, ua string) (any, error) {
	seq := 0
	var writeErr error
	send := func(session, method string, params object) int {
		seq++
		data := object{"id": seq, "method": method, "params": params}
		if session != "" {
			data["sessionId"] = session
		}
		if writeErr == nil {
			var msg []byte
			msg, writeErr = encode(data)
			if writeErr == nil {
				writeErr = pipe.write(msg)
			}
		}
		return seq
	}
	ready := func(session string) {
		send(session, "Target.setAutoAttach", object{"autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true})
		send(session, "Network.setBypassServiceWorker", object{"bypass": true})
		send(session, "Fetch.enable", object{"patterns": []object{{"urlPattern": "*"}}})
		send(session, "Page.enable", object{})
		send(session, "Runtime.enable", object{})
		send(session, "Runtime.runIfWaitingForDebugger", object{})
	}
	block := func(s, id string) {
		send(s, "Fetch.failRequest", object{"requestId": id, "errorReason": "BlockedByClient"})
	}
	resolved := func(raw string, hls bool) (any, error) {
		u, e := publicURL(raw)
		if e != nil {
			return nil, e
		}
		return object{"url": u.String(), "hls": hls || resolvedHLS.MatchString(raw)}, nil
	}
	failPage := bad("动态页面无法加载，请检查来源或换源")
	create := send("", "Target.createTarget", object{"url": "about:blank"})
	send("", "Browser.setDownloadBehavior", object{"behavior": "deny"})
	attach, navigate := 0, 0
	replies := make(chan resourceReply, 8)
	checks := map[int]bool{}
	frames := map[string]map[int]bool{}
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	loadTimer := time.NewTimer(10 * time.Second)
	defer loadTimer.Stop()
	count, size := 0, 0
	root := ""
	for writeErr == nil {
		select {
		case <-ctx.Done():
			return nil, bad("未找到公开的媒体地址，请到来源页面观看或换源")
		case <-loadTimer.C:
			return nil, failPage
		case <-ticker.C:
			for s, contexts := range frames {
				for id := range contexts {
					if len(checks) > 120 {
						break
					}
					checks[send(s, "Runtime.evaluate", object{"contextId": id, "expression": `document.querySelector('video[src],video source[src]')?.src`, "returnByValue": true})] = true
				}
			}
		case reply := <-replies:
			res := reply.resource
			if res.status >= 200 && res.status < 300 && (videoResource.MatchString(res.typ) || bytes.HasPrefix(res.body, []byte("#EXTM3U"))) {
				return resolved(res.url, strings.Contains(strings.ToLower(res.typ), "mpegurl") || bytes.HasPrefix(res.body, []byte("#EXTM3U")))
			}
			size += len(res.body)
			if size > 9*MiB || len(res.body) == 0 || res.status < 200 || res.status >= 300 {
				block(reply.session, reply.id)
				continue
			}
			headers := []object{
				{"name": "Content-Type", "value": res.typ},
				{"name": "Content-Security-Policy", "value": "object-src 'none'; worker-src 'none'; frame-src https: http:; base-uri 'self'; form-action 'none'; connect-src http: https:"},
				{"name": "Referrer-Policy", "value": "no-referrer"},
			}
			if res.origin != "" {
				headers = append(headers, object{"name": "Access-Control-Allow-Origin", "value": res.origin})
			}
			send(reply.session, "Fetch.fulfillRequest", object{"requestId": reply.id, "responseCode": res.status, "responseHeaders": headers, "body": base64.StdEncoding.EncodeToString(res.body)})
		case v, ok := <-events:
			if !ok {
				return nil, failPage
			}
			p, s := v.Params, v.SessionID
			if v.ID != 0 {
				switch v.ID {
				case create:
					attach = send("", "Target.attachToTarget", object{"targetId": v.Result["targetId"], "flatten": true})
				case attach:
					root = str(v.Result["sessionId"])
					if root == "" {
						return nil, failPage
					}
					ready(root)
					navigate = send(root, "Page.navigate", object{"url": raw})
				case navigate:
					if v.Error != nil || v.Result["errorText"] != nil {
						return nil, failPage
					}
				}
				if checks[v.ID] {
					delete(checks, v.ID)
					src := str(obj(v.Result["result"])["value"])
					if strings.HasPrefix(src, "http://") || strings.HasPrefix(src, "https://") {
						return resolved(src, false)
					}
				}
				continue
			}
			switch v.Method {
			case "Target.attachedToTarget":
				if s == "" {
					continue
				}
				info := obj(p["targetInfo"])
				if info["type"] == "iframe" {
					ready(str(p["sessionId"]))
				} else {
					send("", "Target.closeTarget", object{"targetId": info["targetId"]})
				}
			case "Target.detachedFromTarget":
				delete(frames, str(p["sessionId"]))
			case "Runtime.executionContextCreated":
				context := obj(p["context"])
				if obj(context["auxData"])["isDefault"] == true {
					if frames[s] == nil {
						frames[s] = map[int]bool{}
					}
					frames[s][int(number(context["id"]))] = true
				}
			case "Runtime.executionContextDestroyed":
				delete(frames[s], int(number(p["executionContextId"])))
			case "Runtime.executionContextsCleared":
				delete(frames, s)
			case "Page.domContentEventFired":
				if s == root {
					loadTimer.Stop()
				}
			case "Page.javascriptDialogOpening":
				send(s, "Page.handleJavaScriptDialog", object{"accept": false})
			case "Fetch.requestPaused":
				count++
				request := obj(p["request"])
				typ := str(p["resourceType"])
				id := str(p["requestId"])
				dest, e := publicURL(str(request["url"]))
				if e != nil || count > 68 || request["method"] != "GET" || !slices.Contains([]string{"Document", "Script", "XHR", "Fetch", "Media"}, typ) {
					block(s, id)
					continue
				}
				link := dest.String()
				if typ != "Script" && directMedia.MatchString(link) {
					return resolved(link, false)
				}
				headers := http.Header{}
				if ua != "" {
					headers.Set("User-Agent", ua)
				}
				if ref != "" && raw == link {
					headers.Set("Referer", ref)
				}
				go func() {
					res, _ := b.load(ctx, link, headers)
					select {
					case replies <- resourceReply{s, id, res}:
					case <-ctx.Done():
					}
				}()
			}
		}
	}
	return nil, failPage
}
