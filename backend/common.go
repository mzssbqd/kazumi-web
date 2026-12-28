package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	fastjson "github.com/goccy/go-json"
	"github.com/klauspost/compress/gzip"
)

const (
	MiB     = 1 << 20
	agent   = "mzssbqd/FanYing/1.0.0"
	maxSafe = 1<<53 - 1
)

// Object holds JSON at the API boundary. Counters, identifiers and credentials
// are validated before being used in a path, a socket request or persistent data.
type object = map[string]any

func obj(v any) object            { m, _ := v.(object); return m }
func list(v any) []any            { a, _ := v.([]any); return a }
func str(v any) string            { s, _ := v.(string); return s }
func isString(v any) bool         { _, ok := v.(string); return ok }
func isBool(v any) bool           { _, ok := v.(bool); return ok }
func has(m object, k string) bool { _, ok := m[k]; return ok }
func only(m object, keys ...string) bool {
	if m == nil {
		return false
	}
	for k := range m {
		if !slices.Contains(keys, k) {
			return false
		}
	}
	return true
}

func truth(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case float64:
		return x != 0
	case string:
		return x != ""
	case int:
		return x != 0
	}
	return true
}

func first(values ...string) string {
	for _, s := range values {
		if s != "" {
			return s
		}
	}
	return ""
}

func number(v any) float64 { f, _ := v.(float64); return f }
func integer(v any) bool {
	f, ok := v.(float64)
	return ok && math.Trunc(f) == f && math.Abs(f) <= maxSafe
}

func natural(v any) bool  { return integer(v) && number(v) >= 0 }
func positive(v any) bool { return integer(v) && number(v) > 0 }
func numeric(v any) float64 {
	if s, ok := v.(string); ok {
		f, e := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if e == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f
		}
	}
	return number(v)
}

func bounded(v any, maxN int) int { return int(min(max(numeric(v), 0), float64(maxN))) }
func decimal(v float64) string {
	if v == 0 {
		return "0"
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func stringify(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return decimal(x)
	case int:
		return strconv.Itoa(x)
	case bool:
		return strconv.FormatBool(x)
	}
	return ""
}

func text(v any, n int) string { return cut(strings.TrimSpace(str(v)), n) }
func units(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

func cut(s string, n int) string {
	for i, r := range s {
		n -= utf16.RuneLen(r)
		if n < 0 {
			return s[:i]
		}
	}
	return s
}

func uuid() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = (b[6] & 0xf) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func token(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

type serviceError struct {
	code    int
	message string
}

func (e *serviceError) Error() string     { return e.message }
func fail(code int, message string) error { return &serviceError{code, message} }
func bad(message string) error            { return fail(400, message) }
func limited(r io.Reader, limit int64) ([]byte, error) {
	b, e := io.ReadAll(io.LimitReader(r, limit+1))
	if int64(len(b)) > limit {
		return nil, fail(413, "响应内容过大")
	}
	return b, e
}

func readBody(w http.ResponseWriter, r *http.Request, limit int64, message string) ([]byte, error) {
	if r.ContentLength >= 0 && r.ContentLength <= min(limit, 256<<10) {
		b := make([]byte, int(r.ContentLength))
		_, e := io.ReadFull(r.Body, b)
		return b, e
	}
	b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var tooLarge *http.MaxBytesError
	if errors.As(e, &tooLarge) {
		return nil, fail(413, message)
	}
	return b, e
}

// Room events and large libraries contain many small maps. Validate the
// whole input before using the faster decoder. Keep the standard decoder's
// handling of invalid UTF-8 and errors. Callers validate the schema.
func decodeObject(b []byte, dest *object) error {
	if utf8.Valid(b) && json.Valid(b) {
		if err := fastjson.Unmarshal(b, dest); err == nil {
			return nil
		}
		*dest = nil
	}
	return json.Unmarshal(b, dest)
}

func readJSON(w http.ResponseWriter, r *http.Request, limit int64, tooLarge string) (object, error) {
	b, e := readBody(w, r, limit, tooLarge)
	if e != nil {
		return nil, e
	}
	var p object
	if len(b) >= 32*1024 {
		e = decodeObject(b, &p)
	} else {
		e = json.Unmarshal(b, &p)
	}
	if e != nil || p == nil {
		return nil, bad("请求格式有误")
	}
	return p, nil
}

// Pre-encoded responses are immutable. Only public requests use responseCache.
type encodedJSON []byte

func encoded(value any, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	b, e := encode(value)
	return encodedJSON(b), e
}

func encode(v any) ([]byte, error) {
	if b, ok := v.(encodedJSON); ok {
		return b, nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func mimeType(header string) string { v, _, _ := strings.Cut(header, ";"); return strings.TrimSpace(v) }

var gzipEncoding = regexp.MustCompile(`(?i)^\s*gzip\s*(?:;\s*q=([\d.]+))?\s*$`)

func acceptsGzip(r *http.Request) bool {
	for _, enc := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		if m := gzipEncoding.FindStringSubmatch(enc); m != nil && (m[1] == "" || numeric(m[1]) > 0) {
			return true
		}
	}
	return false
}

var compressors = sync.Pool{New: func() any { z, _ := gzip.NewWriterLevel(io.Discard, 4); return z }}

func gzipJSON(b []byte) []byte {
	var out bytes.Buffer
	z := compressors.Get().(*gzip.Writer)
	z.Reset(&out)
	z.Write(b)
	z.Close()
	z.Reset(io.Discard)
	compressors.Put(z)
	return out.Bytes()
}

func jsonReply(w http.ResponseWriter, r *http.Request, code int, value any, compress bool) {
	var b []byte
	var err error
	feed, shared := value.(*episodeBody)
	if shared {
		b = feed.data
	} else {
		b, err = encode(value)
	}
	if err != nil {
		code = 502
		b = []byte(`{"error":"无法读取来源，请检查网络或更换来源"}`)
	}
	h := w.Header()
	if h.Get("Content-Type") == "" {
		h.Set("Content-Type", "application/json; charset=utf-8")
	}
	if h.Get("Cache-Control") == "" {
		h.Set("Cache-Control", "no-store")
	}
	if compress && len(b) >= 4096 && units(string(b[:min(len(b), 12288)])) >= 4096 {
		h.Set("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			if shared {
				b = feed.gzip()
			} else {
				b = gzipJSON(b)
			}
			h.Set("Content-Encoding", "gzip")
		}
	}
	h.Set("Content-Length", strconv.Itoa(len(b)))
	w.WriteHeader(code)
	w.Write(b)
}

func replyError(w http.ResponseWriter, r *http.Request, err error) {
	code, msg := 502, "无法读取来源，请检查网络或更换来源"
	var se *serviceError
	if errors.As(err, &se) {
		code, msg = se.code, se.message
	} else if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		msg = "连接超时，请稍后重试"
	}
	jsonReply(w, r, code, object{"error": msg}, false)
}

// Coalesce concurrent public reads. Failed requests can be retried immediately
// except for daily artwork, which keeps the original five-minute backoff.
// Limit retained bytes as well as entry count for large public responses.
const (
	maxCacheEntries = 120
	maxCacheBytes   = 32 * MiB
)

type cacheEntry struct {
	waiters int
	abort   context.CancelFunc
	until   time.Time
	ready   chan struct{}
	size    int
	value   any
	err     error
}

type responseCache struct {
	mu      sync.Mutex
	entries map[string]*cacheEntry
	order   []string
	size    int
}

func (c *responseCache) remove(key string) {
	c.size -= c.entries[key].size
	delete(c.entries, key)
	c.order = slices.DeleteFunc(c.order, func(k string) bool { return k == key })
}

func (c *responseCache) fill(ctx context.Context, key string, entry *cacheEntry, load func(context.Context) (any, error)) {
	// A disconnected browser must not abort another browser's lookup.
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	entry.value, entry.err = load(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	defer close(entry.ready)
	if entry.abort != nil {
		entry.abort()
		entry.abort = nil
	}
	if c.entries[key] != entry {
		return
	}
	if entry.err != nil {
		if strings.HasPrefix(key, "daily:") {
			entry.until = time.Now().Add(5 * time.Minute)
		} else {
			c.remove(key)
		}
		return
	}
	if b, ok := entry.value.(encodedJSON); ok {
		entry.size = len(b)
		c.size += entry.size
		for c.size > maxCacheBytes {
			c.remove(c.order[0])
		}
	}
}

func (c *responseCache) get(ctx context.Context, key string, ttl time.Duration, load func(context.Context) (any, error)) (any, error) {
	return c.lookup(ctx, key, ttl, false, load)
}

// An expanded title and its original spelling can race. Cancel a discarded
// lookup only when no other browser needs the same result. Daily prefetch
// and other shared metadata keep their normal background lifetime.
func (c *responseCache) lookup(ctx context.Context, key string, ttl time.Duration, cancelUnused bool, load func(context.Context) (any, error)) (any, error) {
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	c.mu.Lock()
	if c.entries == nil {
		c.entries = make(map[string]*cacheEntry)
	}
	entry := c.entries[key]
	if entry == nil || time.Now().After(entry.until) {
		if entry != nil {
			c.remove(key)
		}
		if len(c.order) >= maxCacheEntries {
			c.remove(c.order[0])
		}
		entry = &cacheEntry{ready: make(chan struct{}), until: time.Now().Add(ttl)}
		c.entries[key] = entry
		c.order = append(c.order, key)
		upstream := context.WithoutCancel(ctx)
		if cancelUnused {
			upstream, entry.abort = context.WithCancel(upstream)
		}
		go c.fill(upstream, key, entry, load)
	}
	if entry.abort != nil {
		entry.waiters++
	}
	c.mu.Unlock()
	select {
	case <-entry.ready:
		return entry.value, entry.err
	case <-ctx.Done():
		c.mu.Lock()
		if entry.abort != nil {
			entry.waiters--
			if entry.waiters == 0 {
				if c.entries[key] == entry {
					c.remove(key)
				}
				entry.abort()
				entry.abort = nil
			}
		}
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}
