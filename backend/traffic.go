package main

import (
	"context"
	"net"
	"net/http"
	"strings"
)

// Private web.sock uses HTTP/1.1. Count the bytes actually written to the
// gateway, including headers and chunk framing, just like socket.bytesWritten.
// net/http can flush a response after ServeHTTP returns. Keep its counter
// until the connection goes idle or closes. Login and admin use other sockets.
type trafficListener struct{ net.Listener }
type trafficKey struct{}
type trafficConn struct {
	net.Conn
	relay bool
	bytes int64
}

func (l trafficListener) Accept() (net.Conn, error) {
	c, e := l.Listener.Accept()
	if e != nil {
		return nil, e
	}
	return &trafficConn{Conn: c}, nil
}
func (c *trafficConn) Write(data []byte) (int, error) {
	n, e := c.Conn.Write(data)
	if c.relay {
		c.bytes += int64(n)
	}
	return n, e
}

func (s *memberStore) trackWeb(server *http.Server, l net.Listener) net.Listener {
	server.ConnContext = func(ctx context.Context, c net.Conn) context.Context {
		return context.WithValue(ctx, trafficKey{}, c)
	}
	server.ConnState = func(conn net.Conn, state http.ConnState) {
		if state != http.StateIdle && state != http.StateClosed {
			return
		}
		c := conn.(*trafficConn)
		if c.relay {
			s.count(relayBytes, c.bytes)
			c.relay, c.bytes = false, 0
		}
	}
	return trafficListener{l}
}

type trackedResponse struct {
	http.ResponseWriter
	failed bool
}

func (w *trackedResponse) WriteHeader(code int) {
	w.failed = code >= 500
	w.ResponseWriter.WriteHeader(code)
}
func (w *trackedResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *trackedResponse) Flush()                      { _ = http.NewResponseController(w.ResponseWriter).Flush() }

func (s *memberStore) record(w http.ResponseWriter, r *http.Request) *trackedResponse {
	if strings.HasPrefix(r.RequestURI, "/media/") {
		if c, ok := r.Context().Value(trafficKey{}).(*trafficConn); ok {
			c.relay = true
		}
	}
	return &trackedResponse{ResponseWriter: w}
}

func (s *memberStore) complete(w *trackedResponse) {
	s.count(requests, 1)
	if w.failed {
		s.count(faults, 1)
	}
}
