//go:build linux || darwin

package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newPrivateDirectory(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "profiles")
	if err := privateDir(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

func exampleSnapshot(t *testing.T) object {
	t.Helper()
	const input = `{"schema":1,"items":{"12":{"show":{"id":12,"title":"影片","original":"作品","cover":"https://lain.bgm.tv/pic/cover.jpg","date":"","tags":["短篇"],"kind":"TV","eps":2},"status":"在看","favorite":false,"watched":false,"rating":5,"at":11}},"history":{},"cleared":0}`
	var data object
	if e := json.Unmarshal([]byte(input), &data); e != nil {
		t.Fatal(e)
	}
	return data
}

func TestLargeProfileBody(t *testing.T) {
	text := strings.Repeat("重看🌊\\\"\n", 7000)
	body, err := json.Marshal(object{"op": "write", "data": object{"note": text, "time": 123.456}})
	if err != nil || len(body) < 32*1024 {
		t.Fatal("missing large profile fixture", err)
	}
	for _, b := range [][]byte{body, append(bytes.Clone(body), []byte("{}")...), append(bytes.Clone(body), '}')} {
		r := httptest.NewRequest("POST", "/api/profile", bytes.NewReader(b))
		got, err := readJSON(httptest.NewRecorder(), r, maxProfileBytes, "")
		if len(b) == len(body) {
			if err != nil || str(obj(got["data"])["note"]) != text || obj(got["data"])["time"] != 123.456 {
				t.Fatal("large profile changed", err)
			}
		} else {
			expectCode(t, err, 400)
		}
	}
}

func FuzzObjectJSON(f *testing.F) {
	for _, s := range []string{
		`{"kind":"state","position":{"time":1.5,"rate":1,"duration":4,"episode":2,"paused":false}}`,
		`{"op":"write","revision":1,"data":{"items":{"1":{"rating":0,"note":"🌊 冰菓 3/12"}}}}`,
		`{"a":0,"a":false,"b":18446744073709551617}`,
		`{"record":{"rating":4.2,"title":"\ud800\udc00","array":[1,null,[],{}]}}`,
		`{"n":123456789.1234567,"m":-4.12e-30}`,
		`{"a":1e999}`, `{"s":"\udfff"}`, `{"s":"\ud800"}`, `{"s":"\ud800\ud800"}`,
		`{"\u0061":"same","a":"last"}`, `{"s":"\u0000"}`,
		`{"key":"\"\\\n\u2028\u2029/🍃"}`, `{"s":null}`, `{"data":[1,2,3]}`, `{}{}`, `{"n":-0}`,
		`{"a":{"x":1},"a":{"y":2}}`, `{"a":null,"a":{"x":[]}}`, `{"s":"\ud800\u2603"}`, `{"x":1e-340}`,
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) > 200000 {
			t.Skip()
		}
		var want, got object
		expected := json.Unmarshal(b, &want)
		actual := decodeObject(b, &got)
		if (actual == nil) != (expected == nil) || actual == nil && !reflect.DeepEqual(want, got) {
			t.Fatalf("input %q differs: expected %#v (%v), got %#v (%v)", b, want, expected, got, actual)
		}
	})
}

func FuzzSnapshotEncoding(f *testing.F) {
	f.Add("引号\"、换行\n与表情🌊", 0.0)
	f.Add("\x00<&>\u2028\u2029/\\", 8.64e15)
	f.Add("文字与制表符\t", 1234.5678)
	f.Fuzz(func(t *testing.T, note string, at float64) {
		if !validTime(at) || len(note) > 64*1024 {
			t.Skip()
		}
		data := exampleSnapshot(t)
		item := obj(obj(data["items"])["12"])
		item["note"], item["at"] = strings.ToValidUTF8(note, "�"), at
		if !snapshotOK(data) {
			t.Fatal("invalid fixture")
		}
		b, e := snapshotJSON(data)
		var restored object
		if e != nil || json.Unmarshal(b, &restored) != nil || !reflect.DeepEqual(restored, data) {
			t.Fatal("snapshot did not round trip", e)
		}
		second, e := snapshotJSON(restored)
		if e != nil || !bytes.Equal(b, second) {
			t.Fatal("unstable snapshot encoding", e)
		}
	})
}

func TestConditionalWritesAndBackupRestore(t *testing.T) {
	dir := newPrivateDirectory(t)
	scope := profileScope("owner")
	data := exampleSnapshot(t)
	var group sync.WaitGroup
	var saved, conflicts atomic.Int32
	for range 16 {
		group.Go(func() {
			v, e := profile(dir, "owner", object{"op": "write", "scope": scope, "revision": float64(0), "data": data})
			if e != nil {
				expectCode(t, e, 409)
				conflicts.Add(1)
				return
			}
			if v["revision"] != float64(1) {
				t.Error(v)
			}
			saved.Add(1)
		})
	}
	group.Wait()
	if saved.Load() != 1 || conflicts.Load() != 15 {
		t.Fatalf("saved %d, conflicts %d", saved.Load(), conflicts.Load())
	}
	if _, e := profile(dir, "other", object{"op": "read", "scope": scope}); e == nil {
		t.Fatal("accepted a foreign scope")
	}
	other, e := profile(dir, "other", object{"op": "read"})
	if e != nil || other["revision"] != float64(0) || len(obj(obj(other["data"])["items"])) > 0 {
		t.Fatal(other, e)
	}
	rev := float64(1)
	change := func(op string, more object) object {
		t.Helper()
		p := object{"op": op, "revision": rev, "scope": scope}
		for k, v := range more {
			p[k] = v
		}
		row, e := profile(dir, "owner", p)
		if e != nil {
			t.Fatal(op, e)
		}
		if op != "preview" {
			rev++
		}
		if row["revision"] != rev {
			t.Fatalf("%s: %v", op, row)
		}
		// Observe the HTTP representation also when stored data is a RawMessage.
		raw, err := encode(row)
		if err != nil {
			t.Fatal(err)
		}
		var decoded object
		if err = json.Unmarshal(raw, &decoded); err != nil {
			t.Fatal(err)
		}
		return decoded
	}
	var before object
	for range maxBackups + 2 {
		before = change("backup", nil)
	}
	backups := list(before["backups"])
	if len(backups) != maxBackups {
		t.Fatal(backups)
	}
	for i := 1; i < len(backups); i++ {
		if number(backups[i-1]) <= number(backups[i]) {
			t.Fatal("non-monotonic backups", backups)
		}
	}
	point := object{"backup": backups[0]}
	change("write", object{"data": object{"schema": float64(1), "history": object{}, "items": object{}, "cleared": float64(10)}})
	change("edit", object{"personal": object{"nickname": "风", "avatar": "cat", "bio": "每周一集"}})
	preview := change("preview", point)
	if preview["generation"] != float64(0) || len(obj(obj(preview["data"])["items"])) != 1 {
		t.Fatal(preview)
	}
	restored := change("restore", point)
	if restored["generation"] != float64(1) || obj(restored["personal"])["nickname"] != "风" || len(obj(obj(restored["data"])["items"])) != 1 {
		t.Fatal(restored)
	}
	for range 2 {
		poll, e := profile(dir, "owner", object{"op": "read", "revision": rev})
		if e != nil || poll["unchanged"] != true || has(poll, "data") || poll["generation"] != float64(1) {
			t.Fatal(poll, e)
		}
	}
	files, e := os.ReadDir(dir)
	if e != nil || len(files) != 1 || files[0].Name() != scope+".json" {
		t.Fatal("unexpected files", files, e)
	}
	path := filepath.Join(dir, scope+".json")
	// A replaced file must invalidate the stamp even for the same revision.
	if err := atomicFile(path, []byte("corrupt")); err != nil {
		t.Fatal(err)
	}
	_, e = profile(dir, "owner", object{"op": "read", "revision": rev})
	expectCode(t, e, 500)
	_, e = profile(dir, "owner", object{"op": "write", "revision": rev, "scope": scope, "data": data})
	expectCode(t, e, 500)
	if raw, _ := os.ReadFile(path); string(raw) != "corrupt" {
		t.Fatal("overwrote corrupt data")
	}
}

func TestSavedProfileSlices(t *testing.T) {
	dir := newPrivateDirectory(t)
	scope := profileScope("archive")
	// Use different, variable-sized multibyte payloads and escaped characters
	// in every snapshot. Forget the in-memory layout before a cold read.
	snapshots := make([]object, maxBackups+1)
	rev := 0
	var points []float64
	run := func(op string, fields object) object {
		t.Helper()
		p := object{"op": op, "scope": scope}
		if op != "read" {
			p["revision"] = float64(rev)
		}
		for k, v := range fields {
			p[k] = v
		}
		v, err := profile(dir, "archive", p)
		if err != nil {
			t.Fatal(op, err)
		}
		if op != "read" && op != "preview" {
			rev++
		}
		if v["revision"] != float64(rev) {
			t.Fatal(op, "revision")
		}
		return v
	}
	for i := range snapshots {
		snap := exampleSnapshot(t)
		snap["shield"] = object{"at": float64(100 + i), "text": strings.Repeat("文🌊\n\"{},<&>", (i+1)*1024)}
		snapshots[i] = snap
		run("write", object{"data": snap})
		if i < maxBackups {
			points = run("backup", nil)["backups"].([]float64)
		}
	}
	verify := func(record object, expected int) {
		t.Helper()
		wire, err := encodeProfile(record)
		var reply object
		if err != nil || json.Unmarshal(wire, &reply) != nil || !reflect.DeepEqual(reply["data"], snapshots[expected]) {
			t.Fatalf("wrong data for snapshot %d", expected)
		}
	}
	verify(run("read", nil), maxBackups)
	for i, p := range points {
		verify(run("preview", object{"backup": p}), maxBackups-i-1)
	}
	slot := accountSlot(scope)
	slot.Lock()
	slot.path = ""
	slot.Unlock()
	verify(run("read", nil), maxBackups)
	verify(run("restore", object{"backup": points[3]}), 1)
	verify(run("read", nil), 1)
	verify(run("preview", object{"backup": points[0]}), maxBackups-1)
	path := filepath.Join(dir, scope+".json")
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var disk object
	if json.Unmarshal(b, &disk) != nil || !validProfile(disk, scope) {
		t.Fatal("bad disk format")
	}
	// A same-length edit invalidates the verified ranges. Check a non-current
	// snapshot as well, as corruption in a backup must stop a later write.
	i := bytes.LastIndex(b, []byte(`"schema":1`))
	if i <= bytes.Index(b, []byte(`"backups":[`)) {
		t.Fatal("missing backup")
	}
	modified := append(b[:i:i], bytes.Replace(b[i:], []byte(`"schema":1`), []byte(`"schema":9`), 1)...)
	if err := os.WriteFile(path, modified, 0600); err != nil {
		t.Fatal(err)
	}
	_, err = profile(dir, "archive", object{"op": "backup", "scope": scope, "revision": float64(rev)})
	expectCode(t, err, 500)
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, modified) {
		t.Fatal("overwrote damaged file")
	}
}

func TestPrivateDirectoryAndFileBoundaries(t *testing.T) {
	dir := newPrivateDirectory(t)
	path := filepath.Join(dir, profileScope("owner")+".json")
	external := filepath.Join(t.TempDir(), "external")
	if e := os.WriteFile(external, []byte("outside"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink(external, path); e != nil {
		t.Fatal(e)
	}
	_, e := profile(dir, "owner", object{"op": "read"})
	expectCode(t, e, 500)
	if e = os.Remove(path); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, []byte("outside"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.Chmod(path, 0644); e != nil {
		t.Fatal(e)
	}
	if f, _, e := privateFile(path, maxFileSize); e == nil {
		f.Close()
		t.Fatal("read public file")
	}
	if e = os.Chmod(dir, 0755); e != nil {
		t.Fatal(e)
	}
	if privateDir(dir) == nil {
		t.Fatal("accepted shared profile directory")
	}
	link := filepath.Join(t.TempDir(), "link")
	if e = os.Symlink(dir, link); e != nil {
		t.Fatal(e)
	}
	if privateDir(link) == nil {
		t.Fatal("accepted symlink")
	}
	// A failed rename should not leave temporary account data behind.
	scratch := newPrivateDirectory(t)
	target := filepath.Join(scratch, "occupied")
	if e = os.Mkdir(target, 0700); e != nil {
		t.Fatal(e)
	}
	if atomicFile(target, []byte("private")) == nil {
		t.Fatal("replaced directory")
	}
	if files, _ := os.ReadDir(scratch); len(files) != 1 {
		t.Fatal(files)
	}
}

func TestSnapshotRedactionAndValidation(t *testing.T) {
	for _, source := range []string{"https://name:pass@example.org/", "//example.org/?%74oken=123", "/page?SIGNATURE=s", "/page#secret", "/a?ok=x&api_key=x"} {
		if safeSource(source) {
			t.Errorf("accepted private source %s", source)
		}
	}
	for _, source := range []string{"/page", "/series/第1集?q=abc", "https://example.org/clip?season=1&road=0"} {
		if !safeSource(source) {
			t.Errorf("rejected %s", source)
		}
	}
	data := exampleSnapshot(t)
	item := obj(obj(data["items"])["12"])
	row := object{"show": item["show"], "entry": object{"rule": "源", "source": "?a=1&b=2", "title": "第一话", "road": float64(0), "episode": float64(1), "label": "1"},
		"complete": false, "at": float64(2), "seconds": float64(1), "duration": float64(50)}
	key := `[12,"源","?a=1&b=2",0,1]`
	obj(data["history"])[key] = row
	if !snapshotOK(data) {
		t.Fatal("rejected frontend snapshot")
	}
	row["extra"] = "private"
	if snapshotOK(data) {
		t.Fatal("accepted unknown history field")
	}
	delete(row, "extra")
	obj(row["entry"])["source"] = "?new=1"
	if snapshotOK(data) {
		t.Fatal("accepted mismatched history key")
	}
	for _, p := range []object{{"nickname": " x", "avatar": "cat", "bio": ""}, {"nickname": strings.Repeat("😃", 13), "avatar": "cat", "bio": ""}, {"nickname": "x", "avatar": "http://a.example.org/avatar", "bio": ""}} {
		if validPersonal(p) {
			t.Error("accepted invalid personal profile")
		}
	}
}

func TestModelSettingsBoundToAccountAndOrigin(t *testing.T) {
	dir := newPrivateDirectory(t)
	a, e := newAsk(filepath.Join(dir, "ask.sock"), dir, strings.Repeat("0a", 32))
	if e != nil {
		t.Fatal(e)
	}
	input := object{"op": "save", "baseURL": "https://model.example.org/v1/chat/completions/", "model": "example", "key": "fixture-only"}
	cfg, done, e := a.settings("alice", input)
	if e != nil || !done || cfg.BaseURL != "https://model.example.org/v1" {
		t.Fatal("settings", e)
	}
	if b, _ := encode(cfg.public()); bytes.Contains(b, []byte("fixture-only")) {
		t.Fatal("private key in API result")
	}
	if other, _, e := a.settings("bob", object{"op": "status"}); e != nil || other != nil {
		t.Fatal("settings crossed accounts")
	}
	_, _, e = a.settings("alice", object{"op": "save", "baseURL": "https://other.example.org", "model": "example"})
	expectCode(t, e, 400)
	path := func(user string) string { return filepath.Join(dir, "ai-keys", digest(user)) }
	b, e := os.ReadFile(path("alice"))
	if e != nil || bytes.Contains(b, []byte("fixture-only")) {
		t.Fatal("cleartext credential")
	}
	if err := atomicFile(path("bob"), b); err != nil {
		t.Fatal(err)
	}
	if _, _, e = a.settings("bob", object{"op": "status"}); e == nil {
		t.Fatal("accepted another account's file")
	}
	if _, _, e = a.settings("alice", object{"op": "delete"}); e != nil {
		t.Fatal(e)
	}
	if _, e = os.Stat(path("alice")); !os.IsNotExist(e) {
		t.Fatal("settings not deleted")
	}
}

func TestSessionCookiesAndResponseHeaders(t *testing.T) {
	const origin = "https://player.example.org"
	g, err := newLogin(origin, "", "", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	key := testSession(t, g, identity{name: "guest"}, sessionID{})
	valid := sessionCookie + "=" + key
	for _, tc := range []struct {
		cookies []string
		status  int
	}{
		{[]string{valid}, 204},
		{[]string{"theme=dark; " + valid + "; id=1"}, 204},
		{[]string{sessionCookie + `="` + key + `"`}, 204},
		{[]string{"theme=dark", valid}, 204},
		{[]string{sessionCookie + "=missing; " + valid}, 401},
		{[]string{valid + "x"}, 401},
		{[]string{"other=" + key}, 401},
		{nil, 401},
	} {
		req := httptest.NewRequest("GET", "/check", nil)
		req.Host = "player.example.org"
		req.RemoteAddr = "@"
		req.Header.Set("X-Forwarded-Proto", "https")
		for _, value := range tc.cookies {
			req.Header.Add("Cookie", value)
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, req)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" ||
			w.Header().Get("X-Frame-Options") != "DENY" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
			w.Header().Get("Referrer-Policy") != "same-origin" || w.Header().Get("Cross-Origin-Resource-Policy") != "same-origin" {
			t.Fatalf("got %d, expected %d with %d cookie headers", w.Code, tc.status, len(tc.cookies))
		}
	}
}

func TestLoginRotationExpirationAndThrottle(t *testing.T) {
	g, e := newLogin("https://player.example.org", "/unused", "", "first:second", nil)
	if e != nil {
		t.Fatal(e)
	}
	if g.owner(identity{name: "second"}) != "first" || g.owner(identity{name: "third"}) != "third" {
		t.Fatal("wrong profile alias")
	}
	a := cookieID(testSession(t, g, identity{name: "alice"}, sessionID{}))
	b := cookieID(testSession(t, g, identity{name: "bob"}, a))
	if g.user(a) != "" || g.user(b) != "bob" {
		t.Fatal("session rotation")
	}
	g.sessions[b] = session{identity: identity{name: "bob"}, expires: time.Now().Add(-time.Second)}
	if g.user(b) != "" {
		t.Fatal("accepted expired session")
	}
	for i := range 140 {
		testSession(t, g, identity{name: strconv.Itoa(i)}, sessionID{})
	}
	if len(g.sessions) != 128 {
		t.Fatal(len(g.sessions))
	}
	for i := range 10 {
		if g.attempts.allow("a", 10) != 0 {
			t.Fatal("throttled request", i)
		}
	}
	if g.attempts.allow("a", 10) == 0 || g.attempts.allow("b", 10) != 0 {
		t.Fatal("throttle isolation")
	}
	g.attempts.reset("a")
	if g.attempts.allow("a", 10) != 0 {
		t.Fatal("reset failed")
	}
}

func TestLANPairingRequiresTrustedHostAndOrigin(t *testing.T) {
	p := newPairing("192.168.1.100", 4173)
	a := app{config: config{pair: p}}
	login := func(origin, client, code string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", p.origin+"/pair", strings.NewReader(url.Values{"code": {code}}.Encode()))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.RemoteAddr = client
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		return w
	}
	const local = "192.168.1.55:5555"
	if login("https://example.org", local, p.code).Code != 403 || login(p.origin, "8.8.8.8:3355", p.code).Code != 403 || login(p.origin, local, "wrong").Code != 401 {
		t.Fatal("pairing bypass")
	}
	w := login(p.origin, local, strings.ToUpper(p.code[:4])+"-"+p.code[4:])
	if w.Code != 303 {
		t.Fatal(w.Code)
	}
	cookie := w.Result().Cookies()[0]
	if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode {
		t.Fatal("wrong cookie flags")
	}
	r := httptest.NewRequest("GET", p.origin+"/", nil)
	r.RemoteAddr = local
	r.AddCookie(cookie)
	if !p.paired(r) {
		t.Fatal("valid cookie rejected")
	}
	p.expires = time.Now().Add(-time.Second)
	if p.paired(r) {
		t.Fatal("stale cookie")
	}
	w = login(p.origin, local, p.code)
	if w.Code != 303 || p.paired(r) {
		t.Fatal("expired session reused")
	}
}

func testSession(t *testing.T, g *loginGate, user identity, old sessionID) string {
	t.Helper()
	key, e := g.issue(user, old, "")
	if e != nil {
		t.Fatal(e)
	}
	return key
}
