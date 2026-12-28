package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestRendererDiscoveryAndSOAP(t *testing.T) {
	const host = "192.168.1.50"
	const location = "http://192.168.1.50:8008/desc/device.xml"
	const typ = "urn:schemas-upnp-org:service:AVTransport:2"
	const message = "HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nLOCATION: " + location + "\r\n\r\n"
	if descriptionURL(message, host) != location || descriptionURL(message, "192.168.1.51") != "" {
		t.Fatal("wrong advertisement source validation")
	}
	for _, target := range []string{"http://127.0.0.1/control", "//192.168.1.51/control", "https://192.168.1.50/", "http://user@192.168.1.50/", "/uri#fragment"} {
		if sameDevice(target, host, location) != "" {
			t.Errorf("accepted %s", target)
		}
	}
	const device = `<root><URLBase>http://192.168.1.50:8008/</URLBase><device><friendlyName>电视 &amp; 音响</friendlyName>
      <serviceList><service><serviceType>ignored</serviceType></service>
      <service><serviceType>` + typ + `</serviceType><controlURL>/control</controlURL></service></serviceList>
      </device></root>`
	if _, ok := parseDevice([]byte(strings.Replace(device, "/control", "//192.168.1.51/other", 1)), location); ok {
		t.Fatal("accepted mismatched controller")
	}
	var actions []string
	d := devices{rt: transportFunc(func(req *http.Request) (*http.Response, error) {
		if req.Method == "GET" && req.URL.String() == location {
			return fakeResponse(200, "text/xml", device), nil
		}
		if req.Method != "POST" || req.URL.String() != "http://192.168.1.50:8008/control" {
			t.Error(req.URL)
		}
		action := strings.TrimPrefix(strings.Trim(req.Header.Get("SOAPAction"), "\""), typ+"#")
		actions = append(actions, action)
		data, err := io.ReadAll(req.Body)
		if err != nil {
			t.Error(err)
		}
		body := string(data)
		if !strings.Contains(body, "<u:"+action+" ") || !strings.Contains(body, "<InstanceID>0</InstanceID>") {
			t.Error(body)
		}
		if action == "SetAVTransportURI" && !strings.Contains(body, "?a=1&amp;b=2") {
			t.Error("unescaped URI", body)
		}
		if action == "Seek" && !strings.Contains(body, "<Target>01:02:03</Target>") {
			t.Error("seek target", body)
		}
		return fakeResponse(200, "text/xml", ""), nil
	})}
	found, e := d.inspect(t.Context(), []string{location})
	if e != nil {
		t.Fatal(e)
	}
	rows := obj(found)["list"].([]object)
	if len(rows) != 1 || rows[0]["name"] != "电视 & 音响" || len(rows[0]) != 2 {
		t.Fatal(rows)
	}
	id := str(rows[0]["id"])
	for _, op := range []string{"start", "pause", "seek", "play", "stop"} {
		_, e := d.handle(t.Context(), object{"op": op, "id": id, "url": "https://media.example.org/clip.mp4?a=1&b=2", "time": 3723.5})
		if e != nil {
			t.Fatal(op, e)
		}
	}
	if !slices.Equal(actions, []string{"SetAVTransportURI", "Play", "Pause", "Seek", "Play", "Stop"}) {
		t.Fatal(actions)
	}
	for _, p := range []object{{"op": "start", "id": id, "url": "http://127.0.0.1/"}, {"op": "seek", "id": id, "time": float64(86400)}, {"op": "seek", "id": id, "time": float64(-1)}, {"op": "play", "id": "expired"}} {
		_, e := d.handle(t.Context(), p)
		expectCode(t, e, 400)
	}
}

func TestCastSharesConnectionAndBoundsAcknowledgement(t *testing.T) {
	endpoints := make(chan string, 4)
	closing := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		endpoints <- r.RemoteAddr
		io.Copy(io.Discard, r.Body)
		if strings.Contains(r.Header.Get("SOAPAction"), "#Stop") {
			w.Header().Set("Content-Length", "2048")
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				close(closing)
			case <-time.After(2 * time.Second):
				t.Error("renderer still connected")
			}
			return
		}
		w.Write([]byte("<OK/>"))
	}))
	defer server.Close()
	tr := transport()
	defer tr.CloseIdleConnections()
	d := devices{targets: map[string]renderer{"fixture": {addr: server.URL, typ: "urn:schemas-upnp-org:service:AVTransport:1", until: time.Now().Add(time.Minute)}}, rt: tr}
	start := time.Now()
	for _, op := range []string{"start", "pause", "stop"} {
		if _, err := d.handle(t.Context(), object{"id": "fixture", "op": op, "url": "https://media.example.org/test.mp4"}); err != nil {
			t.Fatal(err)
		}
	}
	if time.Since(start) > time.Second {
		t.Fatal("slow acknowledgement delayed playback")
	}
	if len(endpoints) != 4 {
		t.Fatalf("expected four SOAP requests, got %d", len(endpoints))
	}
	first := <-endpoints
	for range 3 {
		if next := <-endpoints; next != first {
			t.Fatalf("expected one connection, got %s and %s", first, next)
		}
	}
	select {
	case <-closing:
	case <-time.After(time.Second):
		t.Fatal("incomplete SOAP body was not closed")
	}
}

func TestRoomLimitAndSlowPeer(t *testing.T) {
	h := roomHub{}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	position := position{Paused: true, Rate: 1}
	client := func(name string) *member { return &member{name: name, out: make(chan roomPacket, 64), cancel: stop} }
	members := []*member{}
	for i := range 24 {
		m := client(strconv.Itoa(i))
		members = append(members, m)
		if e := h.join("room", m, position); e != nil {
			t.Fatal(e)
		}
		if i == 0 && h.join("room", client("0"), position) == nil {
			t.Fatal("accepted duplicate name")
		}
	}
	if h.join("room", client("extra"), position) == nil {
		t.Fatal("room limit")
	}
	if ctx.Err() != nil {
		t.Fatal("unexpected disconnect")
	}
	for _, m := range members {
		h.leave("room", m)
	}
	if len(h.rooms) != 0 {
		t.Fatal("room leaked")
	}
	slow := client("slow")
	for range cap(slow.out) + 1 {
		slow.send(object{"kind": "chat"})
	}
	if ctx.Err() == nil {
		t.Fatal("unbounded writer")
	}
}

func TestWebSocketOriginAndMalformedCommand(t *testing.T) {
	srv := httptest.NewServer(&app{})
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/together"
	conn, res, e := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {"https://wrong.example.org"}})
	if res != nil {
		res.Body.Close()
	}
	if e == nil {
		conn.Close()
		t.Fatal("foreign websocket origin")
	}
	if res == nil || res.StatusCode != 403 {
		t.Fatal("wrong HTTP result", e)
	}
	conn, _, e = websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {srv.URL}})
	if e != nil {
		t.Fatal(e)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if e = conn.WriteJSON(object{"kind": "chat", "text": "no join"}); e != nil {
		t.Fatal(e)
	}
	var event object
	if e = conn.ReadJSON(&event); e != nil || event["kind"] != "error" {
		t.Fatal(event, e)
	}
}

func TestSyncplayAcknowledgementsAndPrivacy(t *testing.T) {
	for _, s := range []string{"127.0.0.1:8999", "server.local:8999", "sync.example.org:80", "sync.example.org:65536", "user@example.org:8999"} {
		if _, _, e := parseEndpoint(s); e == nil {
			t.Error("accepted", s)
		}
	}
	if h, p, e := parseEndpoint("Sync.example.org:8999"); h != "sync.example.org" || p != "8999" || e != nil {
		t.Fatal(h, p, e)
	}
	var events, packets []object
	p := peer{name: "one", room: "group", pos: position{Paused: true, Rate: 1, Episode: 0, Duration: 1800}, at: time.Now(),
		emit: func(v object) { events = append(events, v) }, send: func(v object) { packets = append(packets, v) }}
	p.hello()
	if obj(packets[0]["Hello"])["username"] != "one" {
		t.Fatal(packets)
	}
	if p.receive(object{"Hello": object{"room": object{"name": "wrong"}}}) == nil {
		t.Fatal("wrong room")
	}
	send := func(m object) {
		t.Helper()
		if e := p.receive(m); e != nil {
			t.Fatal(e)
		}
	}
	send(object{"Hello": object{"username": "one", "room": object{"name": "group"}}})
	file := obj(obj(packets[2]["Set"])["file"])
	if file["name"] != "Kazumi EP 1" || len(file) != 3 || events[0]["kind"] != "joined" {
		t.Fatal(file, events)
	}
	send(object{"List": object{"group": object{"one": object{}, "two": object{}}}})
	send(object{"Set": object{"user": object{"two": object{"file": object{"name": "Kazumi EP 4"}}}}})
	if p.pos.Episode != 3 {
		t.Fatal(p.pos)
	}
	p.command(partyCommand{pos: position{Episode: 3, Time: 120, Rate: 1, Paused: true}})
	update := object{"position": float64(30), "paused": true, "setBy": "two"}
	send(object{"State": object{"playstate": update}})
	if p.pos.Time != 120 || p.ack != 1 {
		t.Fatal("stale seek applied")
	}
	send(object{"State": object{"playstate": update, "ignoringOnTheFly": object{"client": float64(1)}}})
	if p.pos.Time != 30 || p.ack != 0 {
		t.Fatal("ack ignored")
	}
	send(object{"Chat": object{"username": "two", "message": strings.Repeat("x", 600)}})
	if len(str(events[len(events)-1]["text"])) != 500 {
		t.Fatal("chat length")
	}
	send(object{"Set": object{"user": object{"two": object{"event": object{"left": true}}}}})
	if !slices.Equal(p.members, []string{"one"}) {
		t.Fatal(p.members)
	}
}
