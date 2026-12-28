//go:build linux || darwin

package main

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateSocketHealthAndRecovery(t *testing.T) {
	// macOS limits Unix socket names to 103 bytes, including the full path.
	dir, err := os.MkdirTemp("/tmp", "kz-sockets-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	const origin = "https://player.example.org"
	if healthCheck(origin, dir) == nil {
		t.Fatal("healthy without listeners")
	}
	if _, e := listenPrivate("web.sock"); e == nil {
		t.Fatal("accepted relative socket path")
	}
	path := filepath.Join(dir, "login.sock")
	if e := os.WriteFile(path, []byte("regular file"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := listenPrivate(path); e == nil {
		t.Fatal("replaced ordinary file")
	}
	if data, e := os.ReadFile(path); e != nil || string(data) != "regular file" {
		t.Fatal(e)
	}
	if e := os.Remove(path); e != nil {
		t.Fatal(e)
	}
	old, e := listenPrivate(path)
	if e != nil {
		t.Fatal(e)
	}
	old.(*net.UnixListener).SetUnlinkOnClose(false)
	if e := old.Close(); e != nil {
		t.Fatal(e)
	}
	for name, want := range map[string]string{"login": "/login", "web": "/version.json"} {
		path := filepath.Join(dir, name+".sock")
		l, e := listenPrivate(path)
		if e != nil {
			t.Fatal(e)
		}
		if info, e := os.Lstat(path); e != nil || info.Mode().Perm() != 0600 {
			t.Fatal("socket permissions", e)
		}
		if duplicate, e := listenPrivate(path); e == nil {
			duplicate.Close()
			t.Fatal("replaced active listener")
		}
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != want || r.Method != "GET" || r.Host != "player.example.org" || r.Header.Get("X-Forwarded-Proto") != "https" {
				w.WriteHeader(403)
				return
			}
			w.WriteHeader(200)
		})}
		go srv.Serve(l)
		defer srv.Close()
	}
	if e := healthCheck(origin, dir); e != nil {
		t.Fatal(e)
	}
	if e := healthCheck("https://other.example.org", dir); e == nil {
		t.Fatal("accepted wrong server origin")
	}
}
