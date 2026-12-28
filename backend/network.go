package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/zstd"
	"golang.org/x/net/idna"
)

var (
	domainPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$`)
	numericHost     = regexp.MustCompile(`(?:^|\.)(?:[0-9]+|0x[a-f0-9]*)$`)
	tunRange        = netip.MustParsePrefix("198.18.0.0/15")
	reservedV6      = netip.MustParsePrefix("2001::/23")
	specialNetworks = func() []netip.Prefix {
		var out []netip.Prefix
		for _, s := range strings.Fields(`0.0.0.0/8 100.64.0.0/10 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24
          192.175.48.0/24 192.31.196.0/24 192.52.193.0/24 198.51.100.0/24 203.0.113.0/24 240.0.0.0/4
          ::/96 ::ffff:0:0:0/96 64:ff9b::/96 64:ff9b:1::/48 100::/64 2001::/23 2001:db8::/32 2002::/16
          2620:4f:8000::/48 3fff::/20 5f00::/16 fec0::/10`) {
			out = append(out, netip.MustParsePrefix(s))
		}
		return out
	}()
)

func publicURL(raw string) (*url.URL, error) {
	u, err := parseSource(nil, strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" {
		return nil, bad("网址格式不正确")
	}
	host := strings.ToLower(u.Hostname())
	if strings.IndexFunc(host, func(r rune) bool { return r > 127 }) >= 0 {
		host, err = idna.Lookup.ToASCII(host)
		host = strings.ToLower(host)
	}
	port := u.Port()
	suffix := host[strings.LastIndexByte(host, '.')+1:]
	if err != nil || u.Opaque != "" || u.User != nil || strings.Contains(raw, `\`) || len(host) > 253 || !domainPattern.MatchString(host) || numericHost.MatchString(host) ||
		u.Scheme != "http" && u.Scheme != "https" || port != "" && !(u.Scheme == "https" && port == "443" || u.Scheme == "http" && port == "80") ||
		slices.Contains([]string{"local", "localhost", "internal", "lan", "home", "invalid", "test"}, suffix) {
		return nil, bad("来源须使用公网 HTTP(S) 域名和标准端口")
	}
	u.Host = host
	if u.Path == "" {
		u.Path = "/"
	}
	normalizeSource(u)
	return u, nil
}

// A path can contain both raw UTF-8 and escaped delimiters. net/url drops
// RawPath if any one byte is unescaped, turning e.g. a%2Fb into two segments.
// Fix the component before resolving it against a playlist or redirect base.
func parseSource(base *url.URL, raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	if u.RawPath != "" {
		u.RawPath = escapeSourcePart(u.RawPath, "^`{}|\\")
	}
	if base != nil {
		u = base.ResolveReference(u)
	}
	return u, nil
}

// Preserve existing escapes and the order of repeated signed query keys.
func escapeSourcePart(raw, extra string) string {
	const hex = "0123456789ABCDEF"
	var out strings.Builder
	start := 0
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c > 0x20 && c < 0x7f && c != '"' && c != '<' && c != '>' && c != '#' && strings.IndexByte(extra, c) < 0 {
			continue
		}
		out.WriteString(raw[start:i])
		out.WriteByte('%')
		out.WriteByte(hex[c>>4])
		out.WriteByte(hex[c&15])
		start = i + 1
	}
	if start == 0 {
		return raw
	}
	out.WriteString(raw[start:])
	return out.String()
}

func normalizeSource(u *url.URL) {
	u.RawQuery = escapeSourcePart(u.RawQuery, "'")
	if !strings.Contains(u.Path, "/.") {
		return
	}
	path := u.EscapedPath()
	parts := strings.Split(path, "/")
	result := parts[:1]
	for i, part := range parts[1:] {
		name, err := url.PathUnescape(part)
		if err != nil || (name != "." && name != "..") {
			result = append(result, part)
			continue
		}
		if name == ".." && len(result) > 1 {
			result = result[:len(result)-1]
		}
		if i == len(parts)-2 {
			result = append(result, "")
		}
	}
	u.RawPath = strings.Join(result, "/")
	u.Path, _ = url.PathUnescape(u.RawPath)
}

func publicIP(a netip.Addr, tun bool) bool {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() || a.Zone() != "" {
		return false
	}
	if tunRange.Contains(a) {
		return tun
	}
	for _, p := range specialNetworks {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)

type publicDialer struct {
	lookup      lookupFunc
	probe       sync.Mutex
	validUntil  time.Time
	tun         bool
	syntheticV6 netip.Prefix
}

// Query both address families together, once per resolver check. A canceled
// first request must not disable mapped DNS until the server is restarted.
// Only the resolver mode is shared. Every destination is looked up afresh.
func (d *publicDialer) resolverMode(ctx context.Context) (bool, netip.Prefix) {
	d.probe.Lock()
	defer d.probe.Unlock()
	if time.Now().Before(d.validUntil) {
		return d.tun, d.syntheticV6
	}
	records, err := d.lookup(ctx, "ip", "api.bgm.tv")
	if err != nil || ctx.Err() != nil || len(records) == 0 {
		return false, netip.Prefix{}
	}
	mapped, other, v6 := 0, 0, 0
	var placeholder netip.Prefix
	for _, entry := range records {
		a := entry.Unmap()
		switch {
		case a.Is4() && tunRange.Contains(a):
			mapped++
		case a.Is4():
			other++
		case a.Is6():
			v6++
			if reservedV6.Contains(a) {
				placeholder = netip.PrefixFrom(a, 96).Masked()
			}
		}
	}
	d.tun = mapped > 0 && other == 0
	d.syntheticV6 = netip.Prefix{}
	if d.tun && v6 == 1 {
		d.syntheticV6 = placeholder
	}
	d.validUntil = time.Now().Add(time.Minute)
	return d.tun, d.syntheticV6
}

func (d *publicDialer) addresses(ctx context.Context, host string) ([]netip.Addr, error) {
	addrs, err := d.lookup(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, errors.New("没有公网地址")
	}
	// Some DNS proxies return a mapped A record and an unusable reserved
	// AAAA record together. Verify the resolver independently. Never dial a
	// reserved IPv6 address, even when its prefix matches the control query.
	mapped := slices.ContainsFunc(addrs, func(a netip.Addr) bool { return tunRange.Contains(a.Unmap()) })
	var tun bool
	var syntheticV6 netip.Prefix
	if mapped {
		tun, syntheticV6 = d.resolverMode(ctx)
	}
	checked := make([]netip.Addr, 0, len(addrs))
	for _, a := range addrs {
		if tun && syntheticV6.Contains(a) {
			continue
		}
		if !publicIP(a, tun) {
			return nil, errors.New("已拒绝非公网地址")
		}
		checked = append(checked, a)
	}
	if len(checked) == 0 {
		return nil, errors.New("没有公网地址")
	}
	return checked, nil
}

// Resolve once per connection and dial only checked numeric addresses. The
// request retains the original hostname for TLS verification and Host.
func (d *publicDialer) dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 11*time.Second)
	defer cancel()
	addrs, err := d.addresses(ctx, host)
	if err != nil {
		return nil, err
	}
	type attempt struct {
		c   net.Conn
		err error
	}
	done := make(chan attempt)
	dial := func(a netip.Addr) {
		c, e := (&net.Dialer{KeepAlive: 30 * time.Second}).DialContext(ctx, network, net.JoinHostPort(a.String(), port))
		select {
		case done <- attempt{c, e}:
		case <-ctx.Done():
			if c != nil {
				c.Close()
			}
		}
	}
	go dial(addrs[0])
	timer := time.NewTimer(300 * time.Millisecond)
	defer timer.Stop()
	for started, finished := 1, 0; finished < len(addrs); {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case r := <-done:
			if r.err == nil {
				return r.c, nil
			}
			err = r.err
			finished++
		case <-timer.C:
		}
		if started < len(addrs) {
			go dial(addrs[started])
			started++
			timer.Reset(900 * time.Millisecond)
		}
	}
	return nil, err
}

func transport() *http.Transport {
	return &http.Transport{
		DialContext:  (&net.Dialer{Timeout: 11 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns: 128, MaxIdleConnsPerHost: 64, IdleConnTimeout: 75 * time.Second,
		TLSHandshakeTimeout: 11 * time.Second, ResponseHeaderTimeout: 17 * time.Second,
		TLSClientConfig:   &tls.Config{ClientSessionCache: tls.NewLRUClientSessionCache(64)},
		ForceAttemptHTTP2: true, DisableCompression: true,
	}
}

func http1Transport() *http.Transport {
	t := transport()
	t.Protocols = new(http.Protocols)
	t.Protocols.SetHTTP1(true)
	return t
}

type network struct {
	public, remote, proxy, dav http.RoundTripper
	dialer                     *publicDialer
}

func newNetwork(proxy string) (network, error) {
	d := &publicDialer{lookup: net.DefaultResolver.LookupNetIP}
	t := transport()
	t.DialContext = d.dial
	fixed := transport()
	fixed.DialContext = d.dial
	// A slow multiplexed connection should not receive both attempts.
	secondary := http1Transport()
	secondary.DialContext = d.dial
	secondary.MaxIdleConnsPerHost = 1
	sources := &fixedSources{RoundTripper: fixed, second: secondary, after: 4 * time.Second, budget: make(chan struct{}, 1)}
	// WebDAV conflicts and missing files are normal. Keep conditional writes
	// off shared HTTP/2 sessions that may close after repeated stream resets.
	dav := http1Transport()
	dav.DialContext = d.dial
	n := network{public: t, remote: sources, dialer: d, dav: dav}
	if proxy != "" {
		u, e := url.Parse(proxy)
		if e != nil || u.Scheme != "http" || !slices.Contains([]string{"localhost", "127.0.0.1", "::1"}, u.Hostname()) ||
			u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
			return network{}, errors.New("KAZUMI_HTTP_PROXY 只接受本机 HTTP 代理地址")
		}
		// Some CONNECT relays buffer small frames on a shared tunnel.
		p := http1Transport()
		p.Proxy = http.ProxyURL(u)
		n.proxy = p
	}
	return n, nil
}

type readCloser struct {
	io.Reader
	close func() error
}

func (r *readCloser) Close() error { return r.close() }

func request(ctx context.Context, rt http.RoundTripper, method, raw string, h http.Header, b []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, raw, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	// A transport must not replay a submitted write after losing a connection.
	if len(b) != 0 {
		req.GetBody = nil
	}
	req.Header.Set("User-Agent", agent)
	if req.URL.Scheme == "https" {
		req.Header.Set("Accept-Encoding", "br, gzip, deflate")
	} else {
		req.Header.Set("Accept-Encoding", "gzip, deflate")
	}
	for k, v := range h {
		req.Header[k] = v
	}
	if h.Get("Range") != "" {
		req.Header.Set("Accept-Encoding", "identity")
	}
	res, err := rt.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	res.Request = req
	if method == "HEAD" || method == "PUT" || res.StatusCode == 204 || res.StatusCode >= 300 {
		return res, nil
	}
	if err = decodeResponse(res); err != nil {
		res.Body.Close()
		return nil, err
	}
	return res, nil
}

// Undo stacked encodings in reverse order. Match fetch's limit before
// allocating decoders, and leave an unrecognized representation intact.
func decodeResponse(res *http.Response) error {
	fields := res.Header.Values("Content-Encoding")
	if len(fields) == 0 {
		return nil
	}
	coding := strings.ToLower(strings.Join(fields, ","))
	if strings.Count(coding, ",") >= 5 {
		return errors.New("来源响应压缩层数过多")
	}
	layers := strings.Split(coding, ",")
	for i := range layers {
		layers[i] = strings.TrimSpace(layers[i])
		switch layers[i] {
		case "gzip", "x-gzip", "deflate", "br", "zstd":
		default:
			return nil
		}
	}
	for _, layer := range slices.Backward(layers) {
		next, err := decodeLayer(res.Body, layer)
		if err != nil {
			return err
		}
		res.Body = next
	}
	return nil
}

func decodeLayer(body io.ReadCloser, layer string) (io.ReadCloser, error) {
	var decoder io.ReadCloser
	var err error
	switch layer {
	case "br":
		return &readCloser{brotli.NewReader(body), body.Close}, nil
	case "zstd":
		// Use one decoder per response and bound its history independently
		// of the decoded size limit applied by the caller.
		z, e := zstd.NewReader(body, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true), zstd.WithDecoderMaxWindow(8*MiB))
		if e != nil {
			return nil, e
		}
		decoder = z.IOReadCloser()
	case "gzip", "x-gzip":
		decoder, err = gzip.NewReader(body)
	case "deflate":
		data := bufio.NewReader(body)
		prefix, _ := data.Peek(1)
		if len(prefix) > 0 && prefix[0]&15 == 8 {
			decoder, err = zlib.NewReader(data)
		} else {
			decoder = flate.NewReader(data)
		}
	default:
		return nil, errors.New("来源响应压缩格式不支持")
	}
	if err != nil {
		return nil, err
	}
	return &readCloser{decoder, func() error { decoder.Close(); return body.Close() }}, nil
}

func ok(r *http.Response) bool { return r.StatusCode >= 200 && r.StatusCode < 300 }
func retryable(err error) bool {
	var ne net.Error
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, syscall.ECONNRESET) ||
		errors.As(err, &ne) && ne.Timeout()
}

// WebDAV never redirects. Redirected documents and media are revalidated at
// each hop and lose source-specific headers when crossing origins.
func (n network) outgoing(ctx context.Context, raw, method string, h http.Header, b []byte, dav bool) (*http.Response, error) {
	return n.follow(ctx, raw, method, h, b, dav, 0)
}

// A document gets a fresh deadline after each validated redirect. A retry
// shares the current hop's deadline. Video bodies follow the player context.
func (n network) hop(ctx context.Context, raw, method string, h http.Header, b []byte, dav bool, timeout time.Duration) (*http.Response, error) {
	var cancel context.CancelFunc
	if timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, timeout)
	}
	rt := n.public
	if dav {
		rt = n.dav
	}
	res, err := request(ctx, rt, method, raw, h, b)
	if err != nil && method == "GET" && !dav && h.Get("Authorization") == "" && ctx.Err() == nil && retryable(err) {
		res, err = request(ctx, n.public, method, raw, h, b)
	}
	if cancel != nil {
		if err != nil {
			cancel()
		} else {
			body := res.Body
			res.Body = &readCloser{body, func() error { cancel(); return body.Close() }}
		}
	}
	return res, err
}

func (n network) follow(ctx context.Context, raw, method string, h http.Header, b []byte, dav bool, timeout time.Duration) (*http.Response, error) {
	dest, err := publicURL(raw)
	if err != nil {
		return nil, err
	}
	for range 6 {
		res, err := n.hop(ctx, dest.String(), method, h, b, dav, timeout)
		if err != nil {
			return nil, err
		}
		loc := res.Header.Get("Location")
		if loc == "" || !slices.Contains([]int{301, 302, 303, 307, 308}, res.StatusCode) {
			return res, nil
		}
		res.Body.Close()
		if dav {
			return nil, bad("服务地址发生重定向，请直接填写最终的 HTTPS 地址")
		}
		ref, e := parseSource(dest, loc)
		if e != nil {
			return nil, bad("网址格式不正确")
		}
		to, e := publicURL(ref.String())
		if e != nil {
			return nil, e
		}
		if dest.Host != to.Host || dest.Scheme != to.Scheme {
			if len(b) > 0 {
				return nil, bad("已阻止跨域转发请求内容")
			}
			h = nil
		}
		if res.StatusCode == 303 || method == "POST" && (res.StatusCode == 301 || res.StatusCode == 302) {
			b = nil
			method = "GET"
		}
		dest = to
	}
	return nil, bad("重定向次数过多")
}

var (
	allowedHeader = regexp.MustCompile(`(?i)^(?:accept|content-type|user-agent|referer|accept-language|x-[\w-]+)$`)
	blockedHeader = regexp.MustCompile(`(?i)^x-(?:forwarded|real|original|rewrite|host|http|proxy)`)
	mediaMime     = regexp.MustCompile(`(?i)video/|audio/|mpegurl|octet-stream`)
)

func (n network) document(ctx context.Context, p object) (any, error) {
	method := "GET"
	h := http.Header{}
	for k, v := range obj(p["headers"]) {
		if allowedHeader.MatchString(k) && !blockedHeader.MatchString(k) && isString(v) && units(str(v)) < 1024 {
			h.Set(k, str(v))
		}
	}
	var b []byte
	if p["method"] == "POST" {
		method = "POST"
		if isString(p["body"]) {
			b = []byte(str(p["body"]))
			if h.Get("Content-Type") == "" {
				h.Set("Content-Type", "text/plain;charset=UTF-8")
			}
		}
	}
	res, err := n.follow(ctx, str(p["url"]), method, h, b, false, 17*time.Second)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if !ok(res) {
		msg := "来源返回 " + stringify(res.StatusCode)
		if res.StatusCode == 403 {
			msg += "，请检查来源的访问权限或切换线路"
		}
		return nil, fail(502, msg)
	}
	mime := res.Header.Get("Content-Type")
	result := object{"url": res.Request.URL.String(), "mime": mime, "content": ""}
	if mediaMime.MatchString(mime) {
		result["media"] = true
		return result, nil
	}
	data, e := limited(res.Body, 5*MiB)
	if e != nil {
		return nil, e
	}
	result["content"] = strings.TrimPrefix(string(data), "\ufeff")
	return result, nil
}
