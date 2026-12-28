package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Pause one actual socket write after the handshake. The other clients
// must receive both this frame and the next one while it is still blocked.
type slowRoomListener struct {
	net.Listener
	accepted atomic.Int32
	pause    atomic.Bool
	blocked  chan struct{}
	resume   chan struct{}
}
type slowRoomConn struct {
	net.Conn
	gate *slowRoomListener
}

func (l *slowRoomListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil && l.accepted.Add(1) == 2 {
		return &slowRoomConn{Conn: c, gate: l}, nil
	}
	return c, err
}
func (c *slowRoomConn) Write(data []byte) (int, error) {
	if c.gate.pause.CompareAndSwap(true, false) {
		close(c.gate.blocked)
		<-c.gate.resume
	}
	return c.Conn.Write(data)
}

func TestOrderedRoomBroadcasts(t *testing.T) {
	srv := httptest.NewUnstartedServer(&app{})
	gate := &slowRoomListener{Listener: srv.Listener, blocked: make(chan struct{}), resume: make(chan struct{})}
	srv.Listener = gate
	srv.Start()
	defer srv.Close()
	release := sync.OnceFunc(func() { close(gate.resume) })
	defer release()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/together"
	receive := func(c *websocket.Conn, kind string) object {
		t.Helper()
		c.SetReadDeadline(time.Now().Add(3 * time.Second))
		var result object
		if e := c.ReadJSON(&result); e != nil || result["kind"] != kind {
			t.Fatal(kind, result, e)
		}
		return result
	}
	join := func(name string) *websocket.Conn {
		t.Helper()
		c, _, e := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {srv.URL}})
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { c.Close() })
		if e := c.WriteJSON(object{"kind": "join", "room": "watch", "name": name, "position": position{Paused: true, Rate: 1}}); e != nil {
			t.Fatal(e)
		}
		receive(c, "joined")
		receive(c, "members")
		return c
	}
	sender := join("sender")
	receiver := join("receiver")
	receive(sender, "members")
	receive(receiver, "state")
	// Mix chat (queued) and state (potentially written directly) without waiting
	// for the other end between frames. Then test the same sequence with fanout.
	run := func(clients ...*websocket.Conn) {
		for n := 1; n <= 12; n++ {
			if e := sender.WriteJSON(object{"kind": "chat", "text": "next"}); e != nil {
				t.Fatal(e)
			}
			if e := sender.WriteJSON(object{"kind": "state", "position": position{Time: float64(n), Paused: true, Rate: 1}}); e != nil {
				t.Fatal(e)
			}
		}
		for range 12 {
			receive(sender, "chat")
		}
		for _, peer := range clients {
			for n := 1; n <= 12; n++ {
				if v := receive(peer, "chat"); v["text"] != "next" || v["name"] != "sender" {
					t.Fatal(v)
				}
				if v := receive(peer, "state"); obj(v["position"])["time"] != float64(n) || v["name"] != "sender" {
					t.Fatal(v)
				}
			}
		}
	}
	run(receiver)
	third := join("third")
	if v := receive(third, "state"); obj(v["position"])["time"] != float64(12) {
		t.Fatal(v)
	}
	receive(sender, "members")
	receive(receiver, "members")
	run(receiver, third)
	gate.pause.Store(true)
	if err := sender.WriteJSON(object{"kind": "state", "position": position{Time: 42, Paused: true, Rate: 1}}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gate.blocked:
	case <-time.After(2 * time.Second):
		t.Fatal("the second connection did not start writing")
	}
	if err := sender.WriteJSON(object{"kind": "chat", "text": "go"}); err != nil {
		t.Fatal(err)
	}
	checkPair := func(c *websocket.Conn) {
		t.Helper()
		if v := receive(c, "state"); obj(v["position"])["time"] != float64(42) {
			t.Fatal(v)
		}
		if v := receive(c, "chat"); v["text"] != "go" {
			t.Fatal(v)
		}
	}
	checkPair(third)
	receive(sender, "chat")
	release()
	checkPair(receiver)
	third.Close()
	receive(sender, "members")
	receive(receiver, "members")
	run(receiver)
}

func TestRoomFrameSizes(t *testing.T) {
	srv := httptest.NewServer(&app{})
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/together"
	dialer := websocket.Dialer{WriteBufferSize: 128}
	c, _, err := dialer.Dial(wsURL, http.Header{"Origin": {srv.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := c.WriteJSON(object{"kind": "join", "room": "p", "name": "alice", "position": position{Paused: true, Rate: 1}}); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"joined", "members"} {
		var msg object
		if err := c.ReadJSON(&msg); err != nil || msg["kind"] != kind {
			t.Fatal(msg, err)
		}
	}
	// Fragment the messages and alternate sizes so stale bytes or retained
	// slices from the previous read will be visible to the recipient.
	for _, text := range []string{strings.Repeat("片", 500), "1", "第二句"} {
		if err := c.WriteJSON(object{"kind": "chat", "text": text}); err != nil {
			t.Fatal(err)
		}
		var msg object
		if err := c.ReadJSON(&msg); err != nil || msg["text"] != text || msg["name"] != "alice" {
			t.Fatal(msg, err)
		}
	}
	if err := c.WriteMessage(websocket.TextMessage, []byte(strings.Repeat("x", 8193))); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseMessageTooBig) {
		t.Fatalf("oversized message was not rejected: %v", err)
	}
}
