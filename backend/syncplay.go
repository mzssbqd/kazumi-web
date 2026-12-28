package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"math"
	"net"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	syncEndpoint = regexp.MustCompile(`^([a-zA-Z0-9.-]+):(\d{4,5})$`)
	syncFile     = regexp.MustCompile(`^Kazumi EP (\d{1,6})$`)
)

func parseEndpoint(s string) (string, string, error) {
	m := syncEndpoint.FindStringSubmatch(s)
	if m == nil || numeric(m[2]) < 1024 || numeric(m[2]) > 65535 {
		return "", "", bad("请输入域名与 Syncplay 端口")
	}
	host, e := publicURL("https://" + m[1])
	if e != nil {
		return "", "", e
	}
	return host.Hostname(), m[2], nil
}

type peer struct {
	name, room string
	joined     bool
	members    []string
	pos        position
	at         time.Time
	ack        int
	ping       object
	send, emit func(object)
}

func (p *peer) hello() {
	p.send(object{"Hello": object{"username": p.name, "room": object{"name": p.room}, "version": "1.7.0",
		"features": object{"chat": true, "featureList": true, "readiness": true, "managedRooms": false, "sharedPlaylists": false}}})
}

func (p *peer) sendFile() {
	p.send(object{"Set": object{"file": object{"name": "Kazumi EP " + strconv.Itoa(p.pos.Episode+1), "duration": p.pos.Duration, "size": 0}}})
}

func (p *peer) rtt(now float64) float64 {
	if v := number(p.ping["clientLatencyCalculation"]); v != 0 {
		return max(0, now-v)
	}
	return 0
}

func (p *peer) state(changed bool, server any) {
	if changed {
		p.ack++
	}
	now := float64(time.Now().UnixMilli()) / 1000
	ping := object{"clientRtt": p.rtt(now), "clientLatencyCalculation": now}
	copyIf(ping, "latencyCalculation", p.ping, "latencyCalculation")
	s := object{"ping": ping, "playstate": object{"position": p.pos.elapsed(p.at).Time, "paused": p.pos.Paused, "doSeek": changed, "setBy": p.name}}
	if p.ack != 0 || truth(server) {
		ack := object{}
		if server != nil {
			ack["server"] = server
		}
		if p.ack != 0 {
			ack["client"] = p.ack
		}
		s["ignoringOnTheFly"] = ack
	}
	p.send(object{"State": s})
}

func (p *peer) command(cmd partyCommand) {
	if !p.joined {
		return
	}
	if cmd.chat != "" {
		p.send(object{"Chat": cmd.chat})
		return
	}
	changed := cmd.pos.Episode != p.pos.Episode
	p.pos = cmd.pos
	p.pos.Rate = 1
	p.at = time.Now()
	if changed {
		p.sendFile()
	}
	p.state(true, nil)
}

func (p *peer) add(name string) {
	if !slices.Contains(p.members, name) && len(p.members) < 150 {
		p.members = append(p.members, name)
	}
}

func (p *peer) receive(packet object) error {
	if truth(packet["Error"]) {
		return errors.New("Syncplay 拒绝连接")
	}
	if h := obj(packet["Hello"]); h != nil {
		if obj(h["room"])["name"] != p.room {
			return errors.New("房间不匹配")
		}
		p.name = str(h["username"])
		p.joined = true
		p.emit(object{"kind": "joined", "name": p.name, "room": p.room})
		p.add(p.name)
		p.send(object{"Set": object{"ready": object{"isReady": true, "manuallyInitiated": false}}})
		p.sendFile()
		p.send(object{"List": nil})
	}
	if !p.joined {
		return nil
	}
	group := obj(packet["List"])
	users := obj(obj(packet["Set"])["user"])
	if group != nil {
		p.members = []string{}
		for who := range obj(group[p.room]) {
			if len(p.members) >= 150 {
				break
			}
			p.members = append(p.members, who)
		}
		sort.Strings(p.members)
		p.add(p.name)
	}
	for who, v := range users {
		user := obj(v)
		room := obj(user["room"])
		if truth(obj(user["event"])["left"]) || room != nil && room["name"] != p.room {
			p.members = slices.DeleteFunc(p.members, func(n string) bool { return n == who })
			continue
		}
		if room["name"] == p.room {
			p.add(who)
		}
		if m := syncFile.FindStringSubmatch(str(obj(user["file"])["name"])); m != nil && who != p.name && slices.Contains(p.members, who) {
			if ep, _ := strconv.Atoi(m[1]); ep > 0 {
				p.pos.Episode = ep - 1
			}
		}
	}
	if group != nil || users != nil {
		p.emit(object{"kind": "members", "names": slices.Clone(p.members)})
	}
	if chat := obj(packet["Chat"]); truth(chat["message"]) {
		p.emit(object{"kind": "chat", "name": str(chat["username"]), "text": cut(str(chat["message"]), 500)})
	}
	if state := obj(packet["State"]); state != nil {
		correction := obj(state["ignoringOnTheFly"])
		p.ping = obj(state["ping"])
		if truth(correction["server"]) || correction["client"] == float64(p.ack) {
			p.ack = 0
		}
		next := obj(state["playstate"])
		if t, ok := next["position"].(float64); ok && p.ack == 0 && t >= 0 {
			p.pos.Paused = truth(next["paused"])
			p.pos.Time = t
			p.pos.Rate = 1
			p.at = time.Now()
			if !p.pos.Paused {
				p.pos.Time += math.Min(1, p.rtt(float64(p.at.UnixMilli())/1000)/2)
			}
			p.emit(object{"kind": "state", "position": p.pos, "name": str(next["setBy"])})
		}
		p.state(false, correction["server"])
	}
	return nil
}

func syncplay(ctx context.Context, dialer *publicDialer, host, port, room string, m *member, pos position, commands <-chan partyCommand) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	conn, e := dialer.dial(ctx, "tcp", net.JoinHostPort(host, port))
	if e != nil {
		m.fail("无法解析 Syncplay 公网服务器")
		return
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	if _, e = conn.Write([]byte("{\"TLS\":{\"startTLS\":\"send\"}}\r\n")); e != nil {
		m.fail("无法连接 Syncplay 或证书无效")
		return
	}
	line, e := bufio.NewReaderSize(conn, 2048).ReadSlice('\n')
	var reply object
	if e != nil || json.Unmarshal(line, &reply) != nil {
		m.fail("无效的 Syncplay 握手")
		return
	}
	if stringify(obj(reply["TLS"])["startTLS"]) != "true" {
		m.fail("服务器拒绝加密连接")
		return
	}
	secure := tls.Client(conn, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	if secure.HandshakeContext(ctx) != nil {
		m.fail("无法连接 Syncplay 或证书无效")
		return
	}
	defer secure.Close()
	packets := make(chan object, 8)
	go func() {
		defer close(packets)
		scanner := bufio.NewScanner(secure)
		scanner.Buffer(make([]byte, 4096), MiB)
		for scanner.Scan() {
			if strings.TrimSpace(scanner.Text()) == "" {
				continue
			}
			var packet object
			if json.Unmarshal(scanner.Bytes(), &packet) != nil {
				m.fail("Syncplay 消息无效或连接被拒绝")
				return
			}
			select {
			case packets <- packet:
			case <-ctx.Done():
				return
			}
		}
		if err := scanner.Err(); err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				m.fail("Syncplay 连接超时")
			} else {
				m.fail("Syncplay 已断开")
			}
		}
	}()
	send := func(packet object) {
		b, _ := encode(packet)
		secure.SetDeadline(time.Now().Add(20 * time.Second))
		if _, err := secure.Write(append(b, '\r', '\n')); err != nil {
			m.fail("Syncplay 已断开")
			cancel()
		}
	}
	p := peer{room: room, name: m.name, pos: pos, at: time.Now(), emit: m.send, send: send}
	p.hello()
	for {
		select {
		case <-ctx.Done():
			return
		case cmd := <-commands:
			p.command(cmd)
		case packet, ok := <-packets:
			if !ok {
				m.fail("Syncplay 已断开")
				return
			}
			secure.SetReadDeadline(time.Now().Add(20 * time.Second))
			if p.receive(packet) != nil {
				m.fail("Syncplay 消息无效或连接被拒绝")
				return
			}
		}
	}
}
