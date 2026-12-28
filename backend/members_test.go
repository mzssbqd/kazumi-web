//go:build linux || darwin

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func fixtureMembers(t *testing.T, dir string) *memberStore {
	t.Helper()
	s, e := openMembers(dir, []string{"owner", "retired"})
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.db.Close() })
	return s
}

func TestMemberStore(t *testing.T) {
	dir := filepath.Join(newPrivateDirectory(t), "reserved ? #")
	s := fixtureMembers(t, dir)
	const password = "test-only: 成员密码🌱"
	id, invite, e := s.invite(nil)
	if e != nil {
		t.Fatal(e)
	}
	for _, name := range []string{"OWNER", "Retired", "x", "a b", "abc:", "汉字测试", strings.Repeat("x", 25)} {
		if _, err := s.create(name, password, &invite); err == nil {
			t.Fatal(name)
		}
	}
	for _, pass := range []string{"weak", strings.Repeat("🌱", 65), strings.Repeat("\ufeff", 12), password + "\x00", password + "\n", password + "\r"} {
		_, err := s.create("guest", pass, &invite)
		expectCode(t, err, 400)
	}
	if got, e := checkInvitation(s.db, invite); e != nil || got != id {
		t.Fatal("validation consumed an invitation", e)
	}
	var group sync.WaitGroup
	var winners []identity
	var mu sync.Mutex
	for _, name := range []string{"one", "two", "three", "four"} {
		group.Go(func() {
			who, err := s.create(name, password, &invite)
			if err == nil {
				mu.Lock()
				winners = append(winners, who)
				mu.Unlock()
			} else {
				var se *serviceError
				if !errors.As(err, &se) || (se.code != 503 && se.code != 410) {
					t.Errorf("unexpected registration response: %v", err)
				}
			}
		})
	}
	group.Wait()
	if len(winners) != 1 || !strings.HasPrefix(winners[0].principal, "\x00member:") {
		t.Fatal("expected one winner")
	}
	who := winners[0]
	_, err := s.create("another", password, &invite)
	expectCode(t, err, 410)
	_, err = s.create(strings.ToUpper(who.name), password, nil)
	expectCode(t, err, 409)
	_, secret, err := s.invite(nil)
	if err != nil {
		t.Fatal(err)
	}
	s.db.Close()
	file := filepath.Join(dir, "members.sqlite")
	b, err := os.ReadFile(file)
	if err != nil || bytes.Contains(b, []byte(password)) || bytes.Contains(b, []byte(secret)) {
		t.Fatal("expected only derived secrets", err)
	}
	if info, e := os.Stat(file); e != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unexpected database permissions", e)
	}
	if other, e := openMembers(dir, []string{strings.ToUpper(who.name)}); e == nil {
		other.db.Close()
		t.Fatal("accepted a gateway conflict")
	}
	s = fixtureMembers(t, dir)
	if got, found, e := s.authenticate(strings.ToUpper(who.name), password); e != nil || !found || got != who {
		t.Fatal("identity changed when reopened", e)
	}
	if got, found, e := s.authenticate(who.name, "incorrect"); e != nil || !found || got.name != "" {
		t.Fatal("wrong member password must not fall through to the verifier", e)
	}
	if _, found, e := s.authenticate("owner", password); e != nil || found {
		t.Fatal("gateway login should fall through", e)
	}
	state, e := s.snapshot()
	if e != nil || len(state["members"].([]object)) != 1 || len(state["invites"].([]object)) != 1 {
		t.Fatal("missing data", e)
	}
	if _, e = checkInvitation(s.db, secret); e != nil {
		t.Fatal(e)
	}
}

func TestMemberRevocation(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	id, value, e := s.invite(nil)
	if e != nil {
		t.Fatal(e)
	}
	result := make(chan error, 1)
	go func() {
		_, e := s.create("member", "test-only-member", &value)
		result <- e
	}()
	limit := time.Now().Add(3 * time.Second)
	for !s.hashing.Load() {
		if time.Now().After(limit) {
			t.Fatal("hash job did not start")
		}
		time.Sleep(time.Millisecond)
	}
	if e = s.revoke(float64(id)); e != nil {
		t.Fatal(e)
	}
	expectCode(t, <-result, 410)
	if exists, e := s.exists("member"); exists || e != nil {
		t.Fatal("revoked invite created a member", e)
	}
}

func TestMemberInviteLimits(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	id, old, e := s.invite(nil)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.db.Exec("UPDATE invites SET expires = ? WHERE id = ?", time.Now().UnixMilli(), id); e != nil {
		t.Fatal(e)
	}
	_, e = checkInvitation(s.db, old)
	expectCode(t, e, 410)
	for range 50 {
		if id, _, e = s.invite(nil); e != nil {
			t.Fatal(e)
		}
	}
	_, _, e = s.invite(nil)
	expectCode(t, e, 400)
	for _, invalid := range []any{"2", false, nil, 0.5, 1e16} {
		expectCode(t, s.revoke(invalid), 410)
	}
	if e = s.revoke(float64(id)); e != nil {
		t.Fatal(e)
	}
	expectCode(t, s.revoke(float64(id)), 410)
	if _, _, e = s.invite(nil); e != nil {
		t.Fatal(e)
	}
	state, e := s.snapshot()
	if e != nil || len(state["invites"].([]object)) != 50 {
		t.Fatal("limit", e)
	}
}

const adminOrigin = "http://127.0.0.1:25775"

func TestAdminHost(t *testing.T) {
	for _, host := range []string{"127.0.0.1:1024", "127.0.0.1:25775", "127.0.0.1:65535"} {
		if !validAdminHost(host) {
			t.Errorf("rejected launcher host %q", host)
		}
	}
	for _, host := range []string{"", "127.0.0.1", "127.0.0.1:1023", "127.0.0.1:65536",
		"127.0.0.1:01024", "127.0.0.1:+1024", "127.0.0.1:1234/", "localhost:25775",
		"127.0.0.2:25775", "127.0.0.1.example.org:25775", "127.0.0.1:1234:5678"} {
		if validAdminHost(host) {
			t.Errorf("accepted non-launcher host %q", host)
		}
	}
}

func TestAdminSession(t *testing.T) {
	dir := newPrivateDirectory(t)
	a := &adminGate{dir: dir}
	if e := a.rotate(); e != nil {
		t.Fatal(e)
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, httptest.NewRequest("GET", adminOrigin+"/health", nil))
	if w.Code != 403 {
		t.Fatal("accepted TCP")
	}
	var keys []string
	for range 9 {
		ticket, e := os.ReadFile(filepath.Join(dir, "ticket"))
		if e != nil {
			t.Fatal(e)
		}
		enter := object{"op": "enter", "ticket": string(ticket)}
		key, e := a.authorize(enter, "")
		if e != nil || len(key) != sessionChars || slices.Contains(keys, key) || a.ticket == string(ticket) {
			t.Fatal("ticket rotation", e)
		}
		keys = append(keys, key)
		_, e = a.authorize(enter, "")
		expectCode(t, e, 401)
	}
	_, e := a.authorize(object{"op": "list"}, keys[0])
	expectCode(t, e, 401)
	if _, e = a.authorize(object{"op": "list"}, keys[1]); e != nil {
		t.Fatal(e)
	}
	a.sessions[0].expires = time.Now()
	_, e = a.authorize(object{"op": "list"}, keys[1])
	expectCode(t, e, 401)
}

func TestAdminCommands(t *testing.T) {
	for _, test := range []struct {
		raw   string
		valid bool
	}{
		{`"\ud83c\udf31"`, true}, {`"\ud800"`, false}, {`"abc\udc01"`, false},
		{`"\ud800\u0000"`, false}, {`"\\ud800"`, true}, {`"\ufffd"`, true},
		{`"\ud800\udfff\ud801"`, false}, {`"\ufffd\ud800\udfff"`, true},
	} {
		raw := `{"password":` + test.raw + `}`
		if !json.Valid([]byte(raw)) {
			t.Fatal("invalid test")
		}
		r := httptest.NewRequest("POST", "/manage", strings.NewReader(raw))
		r.Header = http.Header{"Origin": {adminOrigin}, "X-Kazumi": {"web"}, "Content-Type": {"application/json"}}
		p, e := readCommand(httptest.NewRecorder(), r, adminOrigin)
		if e != nil || (p["password"] != nil) != test.valid {
			t.Fatal("password validation", test.raw, e)
		}
	}
}

func TestMemberTransactionRollback(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	id, value, err := s.invite(nil)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a write failure after the invite deletion inside the transaction.
	if _, err := s.db.Exec(`CREATE TRIGGER fail_member BEFORE INSERT ON members
		BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.create("guest", strings.Repeat("🌱", 64), &value); err == nil {
		t.Fatal("failed insert reported success")
	}
	if got, err := checkInvitation(s.db, value); err != nil || got != id {
		t.Fatal("failed insert consumed an invite", err)
	}
	if _, err := s.db.Exec("DROP TRIGGER fail_member"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.create("guest", strings.Repeat("🌱", 5), &value); err != nil {
		t.Fatal(err)
	}
	_, err = checkInvitation(s.db, value)
	expectCode(t, err, 410)
}

func TestAdminConfiguration(t *testing.T) {
	dir := newPrivateDirectory(t)
	g, e := newLogin("https://player.example.org", "", dir, "former:current", nil)
	if e != nil {
		t.Fatal(e)
	}
	for _, users := range []string{"", "one, ", ",two"} {
		if _, _, err := g.openAdmin(dir, users, nil); err == nil {
			t.Fatal("empty reserved name accepted")
		}
	}
	if _, _, err := g.openAdmin("relative", "user", nil); err == nil {
		t.Fatal("relative admin path accepted")
	}
	open := filepath.Join(dir, "open")
	if err := os.Mkdir(open, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0777); err != nil {
		t.Fatal(err)
	}
	if _, _, err := g.openAdmin(open, "user", nil); err == nil {
		t.Fatal("public admin directory accepted")
	}
	if g.store != nil {
		t.Fatal("unconfigured registration")
	}
	req := httptest.NewRequest("GET", "/login?join", nil)
	req.RemoteAddr, req.Host = "@", "player.example.org"
	req.Header.Set("X-Forwarded-Proto", "https")
	res := httptest.NewRecorder()
	g.ServeHTTP(res, req)
	if res.Code != 200 || strings.Contains(res.Body.String(), "受邀注册") {
		t.Fatal("registration page active without admin setup")
	}
}

func TestOneUseAdminTicket(t *testing.T) {
	a := &adminGate{dir: newPrivateDirectory(t)}
	if e := a.rotate(); e != nil {
		t.Fatal(e)
	}
	enter := object{"op": "enter", "ticket": a.ticket}
	results := make(chan error, 16)
	for range cap(results) {
		go func() {
			_, e := a.authorize(enter, "")
			results <- e
		}()
	}
	admitted := 0
	for range cap(results) {
		if e := <-results; e == nil {
			admitted++
		} else {
			expectCode(t, e, 401)
		}
	}
	if admitted != 1 {
		t.Fatal("expected one new admin session", admitted)
	}
}
