package main

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxSessions   = 32
	maxChildren   = 24000
	mediaLifetime = 3 * time.Hour
)

type streamSession struct {
	mu                     sync.RWMutex
	urls                   []string
	index                  map[string]int
	headers                http.Header
	filter                 bool
	lastBase               string
	lastSource, lastResult []byte
	at                     time.Time // guarded by mediaStore.mu
}

type mediaStore struct {
	mu       sync.Mutex
	sessions map[string]*streamSession
	order    []string
}

var (
	mediaPathPattern = regexp.MustCompile(`^/media/([\w-]+)/(\d+)(?:\.\w+)?$`)
	rangePattern     = regexp.MustCompile(`^bytes=\d*-\d*$`)
	playlistURL      = regexp.MustCompile(`(?i)\.m3u8(?:$|\?)`)
	streamExtension  = regexp.MustCompile(`(?i)\b(m3u8|mp4|ts|m4s|aac)(?:$|[?#])`)
	mediaBuffer      = sync.Pool{New: func() any { b := make([]byte, 64*1024); return &b }}
)

func mediaPath(id string, n int, raw string) string {
	name, _, _ := strings.Cut(raw, "?")
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		ext := name[i+1:]
		switch ext {
		case "m3u8", "mp4", "ts", "m4s", "aac":
			return "/media/" + id + "/" + strconv.Itoa(n) + name[i:]
		}
	}
	suffix := ""
	if m := streamExtension.FindStringSubmatch(raw); m != nil {
		suffix = "." + m[1]
	}
	return "/media/" + id + "/" + strconv.Itoa(n) + suffix
}

func (m *mediaStore) create(p object) (any, error) {
	u, err := publicURL(str(p["url"]))
	if err != nil {
		return nil, err
	}
	raw := u.String()
	h := http.Header{}
	if ua := str(p["ua"]); ua != "" {
		h.Set("User-Agent", cut(ua, 500))
	}
	if truth(p["referer"]) {
		ref, e := publicURL(str(p["referer"]))
		if e != nil {
			return nil, e
		}
		h.Set("Referer", ref.String())
	}
	id := token(24)
	s := &streamSession{urls: []string{raw}, index: map[string]int{raw: 0}, headers: h, filter: p["filter"] == true, at: time.Now()}
	m.mu.Lock()
	if m.sessions == nil {
		m.sessions = make(map[string]*streamSession)
	}
	if len(m.order) >= maxSessions {
		delete(m.sessions, m.order[0])
		m.order = m.order[1:]
	}
	m.sessions[id] = s
	m.order = append(m.order, id)
	m.mu.Unlock()
	return object{"url": mediaPath(id, 0, raw)}, nil
}

func (m *mediaStore) lookup(path string) (*streamSession, string, string, error) {
	expired := fail(410, "中转地址已过期，请重新解析")
	match := mediaPathPattern.FindStringSubmatch(path)
	if match == nil {
		return nil, "", "", expired
	}
	idx, e := strconv.Atoi(match[2])
	if e != nil {
		return nil, "", "", expired
	}
	m.mu.Lock()
	s := m.sessions[match[1]]
	if s == nil || time.Since(s.at) > mediaLifetime {
		m.mu.Unlock()
		return nil, "", "", expired
	}
	m.mu.Unlock()
	s.mu.RLock()
	if idx >= len(s.urls) {
		s.mu.RUnlock()
		return nil, "", "", expired
	}
	raw := s.urls[idx]
	s.mu.RUnlock()
	m.mu.Lock()
	s.at = time.Now()
	m.mu.Unlock()
	return s, match[1], raw, nil
}

func plainRelative(ref string) bool {
	if ref == "" || ref[0] == '/' || ref[0] == '?' || strings.Contains(ref, "..") || strings.HasPrefix(ref, "./") || strings.Contains(ref, "/./") {
		return false
	}
	for i := 0; i < len(ref); i++ {
		c := ref[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
			continue
		}
		switch c {
		case '_', '-', '.', '/', '?', '=', '&', '+', '~':
		default:
			return false
		}
	}
	return ref != "." && !strings.HasSuffix(ref, "/.")
}

func rewriteList(body []byte, base *url.URL, filter bool, child func(string) (string, error)) ([]byte, error) {
	body = bytes.TrimPrefix(body, []byte("\xef\xbb\xbf"))
	if !bytes.HasPrefix(bytes.TrimSpace(body), []byte("#EXTM3U")) {
		return nil, bad("播放列表格式无效")
	}
	// The base has already passed the public-address policy. A plain relative
	// path cannot change its authority. Use net/url for every other form.
	directory := base.Scheme + "://" + base.Host
	escaped := base.EscapedPath()
	if i := strings.LastIndexByte(escaped, '/'); i >= 0 {
		directory += escaped[:i+1]
	} else {
		directory += "/"
	}
	resolve := func(ref string) (string, error) {
		if plainRelative(ref) {
			return child(directory + ref)
		}

		u, err := parseSource(base, ref)
		if err != nil {
			return "", bad("网址格式不正确")
		}
		if u.Host != base.Host || u.Scheme != base.Scheme || u.User != nil {
			u, err = publicURL(u.String())
			if err != nil {
				return "", err
			}
		} else {
			normalizeSource(u)
		}
		return child(u.String())
	}
	var out bytes.Buffer
	out.Grow(len(body))
	ad, firstLine := false, true
	for raw := range strings.SplitSeq(string(body), "\n") {
		line := strings.TrimSuffix(raw, "\r")
		s := strings.TrimSpace(line)
		if filter {
			if s == "#EXT-X-CUE-OUT" || strings.HasPrefix(s, "#EXT-X-CUE-OUT:") {
				ad = true
			}
			if strings.HasPrefix(s, "#EXT-X-CUE-IN") {
				ad = false
				continue
			}
			if ad {
				continue
			}
		}
		if !firstLine {
			out.WriteByte('\n')
		}
		firstLine = false
		if s == "" || strings.HasPrefix(s, "#") {
			for {
				prefix, rest, found := strings.Cut(line, `URI="`)
				if !found {
					break
				}
				ref, tail, end := strings.Cut(rest, `"`)
				if !end {
					break
				}
				if ref == "" {
					out.WriteString(prefix)
					out.WriteString(`URI=""`)
					line = tail
					continue
				}
				link, e := resolve(ref)
				if e != nil {
					return nil, e
				}
				out.WriteString(prefix)
				out.WriteString(`URI="`)
				out.WriteString(link)
				out.WriteByte('"')
				line = tail
			}
			out.WriteString(line)
		} else {
			link, e := resolve(s)
			if e != nil {
				return nil, e
			}
			out.WriteString(link)
		}
	}
	return out.Bytes(), nil
}

func (s *streamSession) rewrite(body []byte, base *url.URL, id string) ([]byte, error) {
	// Commit a playlist's new references together. A rejected playlist cannot
	// consume slots or make half-written references visible to another request.
	s.mu.Lock()
	defer s.mu.Unlock()
	// Re-fetch the origin even on a hit. A live playlist can change at the
	// same URL. Reuse only an exact match from this session and final URL.
	key := base.String()
	if s.lastBase == key && bytes.Equal(s.lastSource, body) {
		return s.lastResult, nil
	}
	start := len(s.urls)
	data, err := rewriteList(body, base, s.filter, func(u string) (string, error) {
		if i, ok := s.index[u]; ok {
			return mediaPath(id, i, u), nil
		}
		if len(s.urls) > maxChildren {
			return "", bad("视频分片过多")
		}
		i := len(s.urls)
		s.index[u] = i
		s.urls = append(s.urls, u)
		return mediaPath(id, i, u), nil
	})
	if err != nil {
		for _, u := range s.urls[start:] {
			delete(s.index, u)
		}
		clear(s.urls[start:])
		s.urls = s.urls[:start]
	} else if len(body)+len(data) <= 256*1024 {
		s.lastBase, s.lastSource, s.lastResult = key, body, data
	}
	return data, err
}

// Avoid net/http's separate ReadFrom buffer and keep small initial chunks
// visible to the player even if the origin pauses before the next read.
type videoWriter struct {
	w       http.ResponseWriter
	length  int64
	started bool
}

func (dst *videoWriter) Write(b []byte) (int, error) {
	n, err := dst.w.Write(b)
	if !dst.started && n > 0 && err == nil {
		dst.started = true
		if n < 4096 && dst.length != int64(n) {
			if f, ok := dst.w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}
	return n, err
}

func (m *mediaStore) relay(w http.ResponseWriter, r *http.Request, n network) error {
	s, id, raw, err := m.lookup(r.URL.Path)
	if err != nil {
		return err
	}
	h := s.headers.Clone()
	if v := r.Header.Get("Range"); rangePattern.MatchString(v) && !strings.Contains(raw, ".m3u8") {
		h.Set("Range", v)
	}
	res, err := n.outgoing(r.Context(), raw, r.Method, h, nil, false)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if !ok(res) {
		return fail(502, "视频源返回 "+strconv.Itoa(res.StatusCode))
	}
	mime := mimeType(res.Header.Get("Content-Type"))
	header := w.Header()
	if strings.Contains(strings.ToLower(mime), "mpegurl") || playlistURL.MatchString(res.Request.URL.String()) {
		var data []byte
		if r.Method != "HEAD" {
			b, e := limited(res.Body, 5*MiB)
			if e != nil {
				return e
			}
			data, err = s.rewrite(b, res.Request.URL, id)
			if err != nil {
				return err
			}
			header.Set("Content-Length", strconv.Itoa(len(data)))
		}
		header.Set("Cache-Control", "private, no-store")
		header.Set("Content-Type", "application/vnd.apple.mpegurl")
		w.WriteHeader(200)
		if data != nil {
			w.Write(data)
		}
		return nil
	}
	if res.Header.Get("Content-Encoding") == "" {
		for _, name := range []string{"Accept-Ranges", "Content-Range", "Content-Length"} {
			if v := res.Header.Get(name); v != "" {
				header.Set(name, v)
			}
		}
	}
	if !strings.HasPrefix(mime, "video/") && !strings.HasPrefix(mime, "audio/") {
		mime = "application/octet-stream"
	}
	header.Set("Cache-Control", "private, no-store")
	header.Set("Content-Type", mime)
	w.WriteHeader(res.StatusCode)
	if r.Method == "HEAD" {
		return nil
	}
	buf := mediaBuffer.Get().(*[]byte)
	defer mediaBuffer.Put(buf)
	dst := &videoWriter{w: w, length: res.ContentLength}
	if _, err = io.CopyBuffer(dst, res.Body, *buf); err != nil {
		// A truncated media stream must surface as a network error to the player.
		panic(http.ErrAbortHandler)
	}
	return nil
}
