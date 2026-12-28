package main

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/ipv4"
)

type renderer struct {
	name, addr, typ string
	until           time.Time
}

type devices struct {
	mu      sync.Mutex
	targets map[string]renderer
	rt      http.RoundTripper
}

var (
	announcement   = regexp.MustCompile(`(?i)^HTTP/1\.[01] 200\b`)
	rendererType   = regexp.MustCompile(`(?i)MediaRenderer|AVTransport`)
	locationHeader = regexp.MustCompile(`(?im)^LOCATION:\s*(\S+)\s*$`)
	avTransport    = regexp.MustCompile(`^urn:schemas-upnp-org:service:AVTransport:[1-3]$`)
	xmlEscapes     = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
)

func sameDevice(raw, host, base string) string {
	if raw == "" || !privateIPv4(host) {
		return ""
	}
	root, e := url.Parse(base)
	if e != nil {
		return ""
	}
	u, e := root.Parse(raw)
	if e != nil || u.Scheme != "http" || u.Hostname() != host || u.User != nil || u.Fragment != "" {
		return ""
	}
	return u.String()
}

func descriptionURL(reply, host string) string {
	if !announcement.MatchString(reply) || !rendererType.MatchString(reply) {
		return ""
	}
	m := locationHeader.FindStringSubmatch(reply)
	if m == nil {
		return ""
	}
	return sameDevice(m[1], host, "")
}

func parseDevice(data []byte, location string) (renderer, bool) {
	loc, e := url.Parse(location)
	if e != nil {
		return renderer{}, false
	}
	type service struct {
		Type    string `xml:"serviceType"`
		Control string `xml:"controlURL"`
	}
	var services []service
	var base, name string
	decoder := xml.NewDecoder(strings.NewReader(string(data)))
	for {
		tok, e := decoder.Token()
		if e != nil {
			break
		}
		start, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		switch strings.ToLower(start.Name.Local) {
		case "urlbase":
			decoder.DecodeElement(&base, &start)
		case "friendlyname":
			if name == "" {
				decoder.DecodeElement(&name, &start)
			}
		case "service":
			var svc service
			if decoder.DecodeElement(&svc, &start) == nil {
				services = append(services, svc)
			}
		}
	}
	for _, svc := range services {
		typ := strings.TrimSpace(svc.Type)
		if !avTransport.MatchString(typ) {
			continue
		}
		addr := sameDevice(strings.TrimSpace(svc.Control), loc.Hostname(), first(strings.TrimSpace(base), location))
		if addr != "" {
			return renderer{cut(first(strings.TrimSpace(name), loc.Hostname()), 100), addr, typ, time.Now().Add(mediaLifetime)}, true
		}
	}
	return renderer{}, false
}

func discover(ctx context.Context) ([]string, error) {
	const query = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n"
	denied := bad("无法搜索投屏设备，请检查本地网络权限")
	client, e := net.ListenUDP("udp4", &net.UDPAddr{})
	if e != nil {
		return nil, denied
	}
	defer client.Close()
	stop := context.AfterFunc(ctx, func() { client.Close() })
	defer stop()
	if ipv4.NewPacketConn(client).SetMulticastTTL(2) != nil {
		return nil, denied
	}
	_, e = client.WriteToUDP([]byte(query), &net.UDPAddr{IP: net.IPv4(239, 255, 255, 250), Port: 1900})
	if e != nil {
		return nil, denied
	}
	client.SetReadDeadline(time.Now().Add(2600 * time.Millisecond))
	buf := make([]byte, 8193)
	var found []string
	for len(found) < 18 {
		n, from, e := client.ReadFromUDP(buf)
		if e != nil {
			if ne, ok := e.(net.Error); ok && ne.Timeout() {
				break
			}
			return nil, denied
		}
		if n > 8192 {
			continue
		}
		raw := descriptionURL(string(buf[:n]), from.IP.String())
		if raw != "" && !slices.Contains(found, raw) {
			found = append(found, raw)
		}
	}
	return found, nil
}

func (d *devices) inspect(ctx context.Context, locations []string) (any, error) {
	var wg sync.WaitGroup
	results := make([]renderer, len(locations))
	for i, location := range locations {
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(ctx, 2700*time.Millisecond)
			defer cancel()
			res, e := request(ctx, d.rt, "GET", location, nil, nil)
			if e != nil {
				return
			}
			defer res.Body.Close()
			if !ok(res) {
				return
			}
			if b, e := limited(res.Body, 300000); e == nil {
				results[i], _ = parseDevice(b, location)
			}
		})
	}
	wg.Wait()
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.targets == nil {
		d.targets = map[string]renderer{}
	}
	for key, v := range d.targets {
		if time.Now().After(v.until) {
			delete(d.targets, key)
		}
	}
	found := []object{}
	for _, v := range results {
		if v.addr == "" {
			continue
		}
		if len(d.targets) >= 100 {
			var oldest string
			for k, t := range d.targets {
				if oldest == "" || t.until.Before(d.targets[oldest].until) {
					oldest = k
				}
			}
			delete(d.targets, oldest)
		}
		id := uuid()
		d.targets[id] = v
		found = append(found, object{"id": id, "name": v.name})
	}
	if len(locations) > 0 && len(found) == 0 {
		return nil, bad("设备未提供可用的 DLNA 播放控制服务")
	}
	return object{"list": found}, nil
}

func soap(typ, action string, fields ...string) string {
	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:` + action + ` xmlns:u="` + typ + `"><InstanceID>0</InstanceID>`)
	for i := 0; i < len(fields); i += 2 {
		body.WriteString("<" + fields[i] + ">" + xmlEscapes.Replace(fields[i+1]) + "</" + fields[i] + ">")
	}
	body.WriteString("</u:" + action + "></s:Body></s:Envelope>")
	return body.String()
}

func (d *devices) handle(ctx context.Context, p object) (any, error) {
	if p["op"] == "discover" {
		locations, e := discover(ctx)
		if e != nil {
			return nil, e
		}
		return d.inspect(ctx, locations)
	}
	d.mu.Lock()
	device := d.targets[str(p["id"])]
	d.mu.Unlock()
	if device.until.Before(time.Now()) {
		return nil, bad("请重新搜索并选择投屏设备")
	}
	invoke := func(action string, fields ...string) error {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		h := http.Header{"Content-Type": {`text/xml; charset="utf-8"`}, "Soapaction": {`"` + device.typ + "#" + action + `"`}}
		res, e := request(ctx, d.rt, "POST", device.addr, h, []byte(soap(device.typ, action, fields...)))
		if e != nil {
			return e
		}
		defer res.Body.Close()
		// Consume short SOAP acknowledgements so Play, Pause and Seek can
		// reuse the same connection. Bound the drain for a slow or incomplete
		// body. The renderer reports success or rejection in the HTTP status.
		if res.ContentLength != 0 && res.ContentLength <= 16*1024 && !res.Close {
			deadline := time.AfterFunc(25*time.Millisecond, cancel)
			_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 16*1024+1))
			deadline.Stop()
		}
		if !ok(res) {
			return fail(502, fmt.Sprintf("电视拒绝了 %s 请求 (%d)", action, res.StatusCode))
		}
		return nil
	}
	var err error
	switch p["op"] {
	case "start":
		u, e := publicURL(str(p["url"]))
		if e != nil {
			return nil, e
		}
		if e = invoke("SetAVTransportURI", "CurrentURI", u.String(), "CurrentURIMetaData", ""); e != nil {
			return nil, e
		}
		fallthrough
	case "play":
		err = invoke("Play", "Speed", "1")
	case "pause":
		err = invoke("Pause")
	case "stop":
		err = invoke("Stop")
	case "seek":
		seconds, e := strconv.ParseFloat(stringify(p["time"]), 64)
		t := int(seconds)
		if e != nil || t < 0 || t >= 86400 {
			return nil, bad("投屏定位时间无效")
		}
		err = invoke("Seek", "Unit", "REL_TIME", "Target", fmt.Sprintf("%02d:%02d:%02d", t/3600, t/60%60, t%60))
	default:
		return nil, bad("未知投屏操作")
	}
	return object{"ok": true}, err
}
