package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type position struct {
	Time     float64 `json:"time"`
	Paused   bool    `json:"paused"`
	Rate     float64 `json:"rate"`
	Episode  int     `json:"episode"`
	Duration float64 `json:"duration"`
}

func positionFrom(v any) (position, bool) {
	x := obj(v)
	t, tOK := x["time"].(float64)
	duration, dOK := x["duration"].(float64)
	rate := number(x["rate"])
	if !isBool(x["paused"]) || !tOK || t < 0 || !dOK || duration < 0 || rate < .25 || rate > 4 ||
		!natural(x["episode"]) || number(x["episode"]) >= 1000000 {
		return position{}, false
	}
	return position{t, x["paused"] == true, rate, int(number(x["episode"])), duration}, true
}

func (p position) elapsed(at time.Time) position {
	if !p.Paused {
		p.Time += math.Max(0, time.Since(at).Seconds()) * p.Rate
	}
	if p.Duration > 0 {
		p.Time = math.Min(p.Time, p.Duration)
	}
	return p
}

// Each peer has one bounded queue and one writer. A broadcast encodes its
// immutable payload once for all recipients, without doing I/O under the hub lock.
type roomPacket struct {
	data  []byte
	final bool
}

type member struct {
	name    string
	out     chan roomPacket
	conn    *websocket.Conn
	writer  sync.Mutex
	pending atomic.Int32
	cancel  context.CancelFunc
}

func (m *member) enqueue(event roomPacket) {
	m.pending.Add(1)
	select {
	case m.out <- event:
	default:
		m.pending.Add(-1)
		m.cancel()
	}
}

// Reserve the only writer before releasing the hub lock. A message is
// pending from enqueue through completion, including when the writer has
// already taken it off the channel. Never jump over one of these messages.
func (m *member) reserve() bool {
	if m.conn == nil || !m.writer.TryLock() {
		return false
	}
	if m.pending.Load() != 0 {
		m.writer.Unlock()
		return false
	}
	return true
}

func (m *member) write(event roomPacket) bool {
	m.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if m.conn.WriteMessage(websocket.TextMessage, event.data) != nil {
		m.cancel()
		return false
	}
	if event.final {
		m.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		return false
	}
	return true
}

func (m *member) send(event object) {
	data, err := json.Marshal(event)
	if err != nil {
		m.cancel()
		return
	}
	m.enqueue(roomPacket{data: data, final: event["kind"] == "error"})
}

func (m *member) fail(message string) { m.send(object{"kind": "error", "text": message}) }

type room struct {
	people []*member
	pos    position
	at     time.Time
	by     string
}

func (g *room) members() {
	names := make([]string, len(g.people))
	for i, v := range g.people {
		names[i] = v.name
	}
	g.deliver(roomEvent{Kind: "members", Names: names}, nil)
}

type roomHub struct {
	mu    sync.Mutex
	rooms map[string]*room
}

func (h *roomHub) join(name string, m *member, pos position) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.rooms == nil {
		h.rooms = make(map[string]*room)
	}
	g, exists := h.rooms[name]
	if !exists {
		g = &room{pos: pos, by: m.name, at: time.Now()}
		h.rooms[name] = g
	}
	if len(g.people) >= 24 {
		return errors.New("房间已满")
	}
	for _, v := range g.people {
		if v.name == m.name {
			return errors.New("昵称已被使用")
		}
	}
	g.people = append(g.people, m)
	m.send(object{"kind": "joined", "room": name, "name": m.name})
	g.members()
	if exists {
		m.send(object{"kind": "state", "position": g.pos.elapsed(g.at), "name": g.by})
	}
	return nil
}

func (h *roomHub) leave(name string, m *member) {
	h.mu.Lock()
	defer h.mu.Unlock()
	g := h.rooms[name]
	g.people = slices.DeleteFunc(g.people, func(v *member) bool { return v == m })
	if len(g.people) == 0 {
		delete(h.rooms, name)
	} else {
		g.members()
	}
}

type partyCommand struct {
	chat string
	pos  position
}

type roomEvent struct {
	Kind     string    `json:"kind"`
	Name     string    `json:"name,omitempty"`
	Names    []string  `json:"names,omitempty"`
	Position *position `json:"position,omitempty"`
	Text     string    `json:"text,omitempty"`
}

func (g *room) deliver(event roomEvent, exclude *member) {
	data, err := json.Marshal(event)
	if err != nil {
		return
	}
	packet := roomPacket{data: data}
	for _, peer := range g.people {
		if peer != exclude {
			peer.enqueue(packet)
		}
	}
}

func (h *roomHub) broadcast(name string, m *member, cmd partyCommand) {
	if cmd.chat != "" {
		h.mu.Lock()
		h.rooms[name].deliver(roomEvent{Kind: "chat", Text: cmd.chat, Name: m.name}, nil)
		h.mu.Unlock()
		return
	}
	data, err := json.Marshal(roomEvent{Kind: "state", Position: &cmd.pos, Name: m.name})
	if err != nil {
		return
	}
	packet := roomPacket{data: data}
	h.mu.Lock()
	g := h.rooms[name]
	g.pos, g.at, g.by = cmd.pos, time.Now(), m.name
	var direct *member
	for _, peer := range g.people {
		if peer == m {
			continue
		}
		// A two-person room has just one recipient. An idle socket can
		// take this frame immediately. Multi-peer fanout stays asynchronous.
		if len(g.people) == 2 && peer.reserve() {
			direct = peer
		} else {
			peer.enqueue(packet)
		}
	}
	h.mu.Unlock()
	if direct != nil {
		direct.write(packet)
		direct.writer.Unlock()
	}
}

func (h *roomHub) serve(w http.ResponseWriter, r *http.Request, dialer *publicDialer) {
	// Host, pairing and exact Origin were checked before entering the upgrade.
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	conn, e := up.Upgrade(w, r, nil)
	if e != nil {
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	conn.SetReadLimit(8192)
	conn.SetReadDeadline(time.Now().Add(12 * time.Second))
	m := &member{out: make(chan roomPacket, 64), cancel: cancel, conn: conn}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer conn.Close()
		for {
			select {
			case <-ctx.Done():
				return
			case event := <-m.out:
				m.writer.Lock()
				ok := m.write(event)
				m.pending.Add(-1)
				m.writer.Unlock()
				if !ok {
					return
				}
			}
		}
	}()
	reject := func(reason string) { m.fail(reason); <-done }
	var group string
	var remote chan partyCommand
	// Reuse the frame buffer across updates. SetReadLimit still bounds the
	// whole message, including the continuation frames of a fragmented send.
	var payload bytes.Buffer
	for {
		_, frame, e := conn.NextReader()
		if e == nil {
			payload.Reset()
			_, e = payload.ReadFrom(frame)
		}
		if e != nil {
			if ne, ok := e.(net.Error); ok && ne.Timeout() {
				reject("加入超时")
			}
			return
		}
		var p object
		if decodeObject(payload.Bytes(), &p) != nil {
			reject("消息格式错误")
			return
		}
		pos, valid := positionFrom(p["position"])
		if p["kind"] == "join" && group == "" && valid && isString(p["room"]) && isString(p["name"]) {
			group, m.name = str(p["room"]), str(p["name"])
			if strings.TrimSpace(group) == "" || strings.TrimSpace(m.name) == "" || units(group) > 64 || units(m.name) > 32 ||
				strings.IndexFunc(group+m.name, func(r rune) bool { return r < 32 }) >= 0 {
				reject("昵称或房间名无效")
				return
			}
			conn.SetReadDeadline(time.Time{})
			if truth(p["endpoint"]) {
				host, port, e := parseEndpoint(str(p["endpoint"]))
				if e != nil {
					reject(e.Error())
					return
				}
				remote = make(chan partyCommand, 16)
				go syncplay(ctx, dialer, host, port, group, m, pos, remote)
			} else {
				if e = h.join(group, m, pos); e != nil {
					reject(e.Error())
					return
				}
				defer h.leave(group, m)
			}
			continue
		}
		cmd := partyCommand{}
		if group != "" && p["kind"] == "chat" && units(str(p["text"])) <= 500 && strings.TrimSpace(str(p["text"])) != "" {
			cmd.chat = strings.TrimSpace(str(p["text"]))
		} else if group != "" && p["kind"] == "state" && valid {
			cmd.pos = pos
		} else {
			reject("房间消息无效")
			return
		}
		if remote == nil {
			h.broadcast(group, m, cmd)
		} else {
			select {
			case remote <- cmd:
			case <-ctx.Done():
				return
			case <-done:
				return
			}
		}
	}
}
