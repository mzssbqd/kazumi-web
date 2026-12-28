package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const defaultBase = "https://api.deepseek.com"
const defaultModel = "deepseek-flash"

var legacyKey = regexp.MustCompile(`^sk-[a-zA-Z0-9_-]{16,200}$`)
var apiKey = regexp.MustCompile(`^[!-~]+$`)

type modelConfig struct {
	BaseURL string `json:"baseURL"`
	Model   string `json:"model"`
	Key     string `json:"key"`
}

type settings struct {
	Configured bool   `json:"configured"`
	BaseURL    string `json:"baseURL"`
	Model      string `json:"model"`
}

func (c *modelConfig) public() settings {
	if c == nil {
		return settings{false, defaultBase, defaultModel}
	}
	return settings{true, c.BaseURL, c.Model}
}

func endpoint(value string) string {
	if value == "" || units(value) > 1024 || strings.ContainsAny(value, "?#\\") {
		return ""
	}
	u, e := publicURL(value)
	if e != nil || u.Scheme != "https" {
		return ""
	}
	return strings.TrimRight(strings.TrimSuffix(strings.TrimRight(u.String(), "/"), "/chat/completions"), "/")
}

func configuration(p object, saved *modelConfig) (*modelConfig, error) {
	if !only(p, "op", "baseURL", "model", "key") {
		return nil, bad("配置字段无效")
	}
	legacy := p["op"] == "save" && !has(p, "baseURL") && !has(p, "model")
	base, model := endpoint(str(p["baseURL"])), strings.TrimSpace(str(p["model"]))
	if legacy {
		base, model = defaultBase, defaultModel
	}
	if base == "" {
		return nil, bad("请填写公网 HTTPS API 地址，使用标准端口，不含账号、查询参数或片段")
	}
	if model == "" || units(model) > 160 || controls.MatchString(model) {
		return nil, bad("请填写有效的模型名称")
	}
	if has(p, "key") && !isString(p["key"]) {
		return nil, bad("请填写有效的 API Key")
	}
	key := strings.TrimSpace(str(p["key"]))
	if key == "" && saved != nil {
		if base != saved.BaseURL {
			return nil, bad("API 地址已更改，请重新填写 API Key")
		}
		key = saved.Key
	}
	if len(key) > 2048 || !apiKey.MatchString(key) || legacy && !legacyKey.MatchString(key) {
		return nil, bad("请填写有效的 API Key")
	}
	return &modelConfig{base, model, key}, nil
}

type askGate struct {
	dir          string
	aead         cipher.AEAD
	mu           sync.Mutex
	accountLocks [64]sync.Mutex
	local        map[string]*modelConfig
	requests     limiter
	rt           http.RoundTripper
}

func newAsk(socket, dir, secret string) (*askGate, error) {
	a := &askGate{dir: dir, rt: unixTransport(socket)}
	if dir == "" {
		a.local = make(map[string]*modelConfig)
		return a, nil
	}
	key, e := hex.DecodeString(secret)
	if e != nil || len(key) != 32 {
		return nil, errors.New("请配置独立的 KAZUMI_AI_SECRET")
	}
	block, e := aes.NewCipher(key)
	if e != nil {
		return nil, e
	}
	a.aead, e = cipher.NewGCM(block)
	return a, e
}

// The Node key file stores nonce | authentication tag | ciphertext and
// authenticates the account name. Go's AEAD API expects the tag at the end.
func (a *askGate) load(user string) (*modelConfig, error) {
	if a.dir == "" {
		return a.local[user], nil
	}
	path := filepath.Join(a.dir, "ai-keys", digest(user))
	f, _, err := privateFile(path, 32*1024)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := limited(f, 32*1024)
	if err != nil || len(b) < 28 {
		return nil, errors.New("无法读取模型设置")
	}
	raw, err := a.aead.Open(nil, b[:12], append(b[28:], b[12:28]...), []byte(user))
	if err != nil {
		return nil, err
	}
	if bytes.HasPrefix(raw, []byte("sk-")) {
		return &modelConfig{defaultBase, defaultModel, string(raw)}, nil
	}
	var cfg modelConfig
	if err = json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func (a *askGate) save(user string, cfg *modelConfig) error {
	if a.dir == "" {
		a.local[user] = cfg
		return nil
	}
	dir := filepath.Join(a.dir, "ai-keys")
	if err := privateDir(dir); err != nil {
		return err
	}
	path := filepath.Join(dir, digest(user))
	if cfg == nil {
		err := os.Remove(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	nonce := make([]byte, 12)
	rand.Read(nonce)
	raw, err := encode(cfg)
	if err != nil {
		return err
	}
	sealed := a.aead.Seal(nil, nonce, raw, []byte(user))
	n := len(sealed) - a.aead.Overhead()
	return atomicFile(path, append(append(nonce, sealed[n:]...), sealed[:n]...))
}

func (a *askGate) settings(user string, p object) (*modelConfig, bool, error) {
	lock := &a.mu
	if a.dir != "" {
		lock = &a.accountLocks[sha256.Sum256([]byte(user))[0]%64]
	}
	lock.Lock()
	defer lock.Unlock()
	if a.dir != "" {
		if err := privateDir(a.dir); err != nil {
			return nil, false, err
		}
		if err := privateDir(filepath.Join(a.dir, "ai-keys")); err != nil {
			return nil, false, err
		}
	}
	if len(p) == 1 && p["op"] == "delete" {
		return nil, true, a.save(user, nil)
	}
	saved, e := a.load(user)
	if e != nil {
		return nil, false, e
	}
	if len(p) == 1 && p["op"] == "status" {
		return saved, true, nil
	}
	if p["op"] == "save" || p["op"] == "test" {
		cfg, e := configuration(p, saved)
		if e != nil {
			return nil, false, e
		}
		if p["op"] == "save" {
			return cfg, true, a.save(user, cfg)
		}
		return cfg, false, nil
	}
	return saved, false, nil
}

func validTurn(t object) bool {
	if !only(t, "question", "reply", "items") || !isString(t["question"]) || units(str(t["question"])) > 240 ||
		!isString(t["reply"]) || units(str(t["reply"])) > 500 || list(t["items"]) == nil || len(list(t["items"])) > 5 {
		return false
	}
	for _, item := range list(t["items"]) {
		row := obj(item)
		if !only(row, "id", "title") || !danID(row["id"]) || !isString(row["title"]) || units(str(row["title"])) > 128 {
			return false
		}
	}
	return true
}

func question(p object) object {
	q := strings.TrimSpace(str(p["question"]))
	if q == "" || units(q) > 240 || !only(p, "question", "history", "timeline") {
		return nil
	}
	if has(p, "timeline") && (p["timeline"] != true || len(list(p["history"])) != 0) {
		return nil
	}
	if has(p, "history") {
		history := list(p["history"])
		if history == nil || len(history) > 3 {
			return nil
		}
		for _, v := range history {
			if !validTurn(obj(v)) {
				return nil
			}
		}
	}
	p["question"] = q
	return p
}

func (a *askGate) handle(w http.ResponseWriter, r *http.Request, origin, user string) error {
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Type", "application/json; charset=utf-8")
	if a == nil {
		return fail(404, "AI 检索未启用")
	}
	if user == "" {
		return fail(401, "请先登录")
	}
	if r.Method != "POST" || r.Header.Get("Origin") != origin || r.Header.Get("X-Kazumi") != "web" || mimeType(r.Header.Get("Content-Type")) != "application/json" {
		return fail(403, "仅接受本站请求")
	}
	p, e := readJSON(w, r, 24576, "")
	if e != nil {
		return bad("请输入 1 至 240 个字的问题")
	}
	cfg, done, e := a.settings(user, p)
	if e != nil {
		var se *serviceError
		if errors.As(e, &se) {
			return se
		}
		return fail(500, "无法读取模型设置")
	}
	if done {
		jsonReply(w, r, 200, cfg.public(), false)
		return nil
	}
	body := question(p)
	path := "/ask"
	if p["op"] == "test" {
		body = object{}
		path = "/test"
	}
	if body == nil {
		return bad("请输入 1 至 240 个字的问题")
	}
	if cfg == nil {
		return fail(409, "请先填写 AI 设置")
	}
	if a.requests.allow(user, 8) > 0 {
		return fail(429, "检索过于频繁，请稍后再试")
	}
	stream := body["timeline"] == true && r.Header.Get("Accept") == "text/event-stream"
	timeout := 15500 * time.Millisecond
	if stream {
		timeout = 20 * time.Second
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	timer := time.AfterFunc(timeout, cancel)
	defer timer.Stop()
	b, _ := encode(body)
	req, _ := http.NewRequestWithContext(ctx, "POST", "http://localhost"+path, bytes.NewReader(b))
	req.Header.Set("Authorization", "Bearer "+cfg.Key)
	req.Header.Set("X-AI-Base", cfg.BaseURL)
	req.Header.Set("X-AI-Model", component(cfg.Model))
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	}
	res, e := a.rt.RoundTrip(req)
	if e != nil {
		return fail(503, "AI 检索暂时不可用，请试试普通搜索")
	}
	defer res.Body.Close()
	stream = stream && strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream")
	if stream {
		h.Set("Content-Type", "text/event-stream; charset=utf-8")
	}
	w.WriteHeader(res.StatusCode)
	buf := make([]byte, 8192)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			timer.Reset(timeout)
			if _, e = w.Write(buf[:n]); e != nil {
				return nil
			}
			if stream {
				http.NewResponseController(w).Flush()
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
