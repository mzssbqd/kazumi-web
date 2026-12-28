//go:build linux || darwin

package main

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func testPolicy(t *testing.T, s *memberStore) object {
	t.Helper()
	b, e := json.Marshal(s.policy.Load())
	if e != nil {
		t.Fatal(e)
	}
	var p object
	if e = json.Unmarshal(b, &p); e != nil {
		t.Fatal(e)
	}
	return p
}

func watchHash(t *testing.T, s *memberStore) {
	t.Helper()
	limit := time.Now().Add(5 * time.Second)
	for !s.hashing.Load() {
		if time.Now().After(limit) {
			t.Fatal("no active password derivation")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestConcurrentAdminChanges(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	g := &loginGate{store: s, sessionBook: s.sessionBook}
	const password = "private-test-only"
	user, e := s.create("Reader", password, nil)
	if e != nil {
		t.Fatal(e)
	}
	id := cookieID(testSession(t, g, user, sessionID{}))
	result := make(chan identity, 1)
	go func() {
		u, found, e := s.authenticate("reader", password)
		if e != nil || !found {
			t.Errorf("invalid lookup: found=%t err=%v", found, e)
		}
		result <- u
	}()
	watchHash(t, s)
	if e = s.manage(object{"op": "disable", "name": "Reader"}); e != nil {
		t.Fatal(e)
	}
	if next := <-result; next.name != "" || g.user(id) != "" {
		t.Fatal("disabled member still authenticated")
	}
	_, e = g.issue(user, sessionID{}, "")
	expectCode(t, e, 401)
	if e = s.manage(object{"op": "enable", "name": "Reader"}); e != nil {
		t.Fatal(e)
	}
	if e = s.manage(object{"op": "reset", "name": "Reader", "password": password + "2"}); e != nil {
		t.Fatal(e)
	}
	_, e = g.issue(user, sessionID{}, "")
	expectCode(t, e, 401)
	fresh, _, e := s.authenticate("reader", password+"2")
	if e != nil || fresh.principal != user.principal {
		t.Fatal("changed profile identity", e)
	}
	if e = s.manage(object{"op": "rename", "name": "Reader", "next": "Reader_2"}); e != nil {
		t.Fatal(e)
	}
	_, e = g.issue(fresh, sessionID{}, "")
	expectCode(t, e, 401)
	if len(s.sessions) != 0 {
		t.Fatal("stale login reinstated a revoked session")
	}
}

func TestRegistrationPausesDuringHash(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	_, value, e := s.invite(nil)
	if e != nil {
		t.Fatal(e)
	}
	done := make(chan error, 1)
	go func() {
		_, e := s.create("newcomer", "test-only:密码🌱", &value)
		done <- e
	}()
	watchHash(t, s)
	p := testPolicy(t, s)
	p["registration"] = false
	if e = s.configure(p); e != nil {
		t.Fatal(e)
	}
	expectCode(t, <-done, 403)
	if _, e = checkInvitation(s.db, value); e != nil {
		t.Fatal("policy consumed an invite", e)
	}
	if used, e := s.exists("newcomer"); e != nil || used {
		t.Fatal("policy failed")
	}
}

func TestAdminRollbackAndLimits(t *testing.T) {
	dir := newPrivateDirectory(t)
	s := fixtureMembers(t, dir)
	g := &loginGate{store: s, sessionBook: s.sessionBook}
	user, e := s.create("reader", "fixture-only", nil)
	if e != nil {
		t.Fatal(e)
	}
	p := testPolicy(t, s)
	p["hours"], p["devices"] = float64(1), float64(1)
	id := cookieID(testSession(t, g, user, sessionID{}))
	if _, e = s.db.Exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit
    BEGIN SELECT RAISE(ABORT,'fixture');END;`); e != nil {
		t.Fatal(e)
	}
	if e = s.configure(p); e == nil || s.policy.Load().Hours != 12 {
		t.Fatal("committed rejected policy")
	}
	if e = s.manage(object{"op": "disable", "name": "reader"}); e == nil || g.user(id) != "reader" {
		t.Fatal("revoked valid session on rollback")
	}
	if e = s.kick("reader", ""); e == nil || g.user(id) != "reader" {
		t.Fatal("kicked on failed audit")
	}
	if _, e = s.db.Exec("DROP TRIGGER fail_audit"); e != nil {
		t.Fatal(e)
	}
	if e = s.configure(p); e != nil {
		t.Fatal(e)
	}
	second, e := g.issue(user, sessionID{}, "iPhone")
	if e != nil {
		t.Fatal(e)
	}
	if len(s.sessions) != 1 || g.user(id) != "" {
		t.Fatal("did not evict oldest device")
	}
	r := s.sessions[cookieID(second)]
	if r.device != "iOS" || r.expires.UnixMilli()-r.started != 3600000 {
		t.Fatal("device policy mismatch")
	}
	if _, e = s.db.Exec(`WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<1100)
 INSERT INTO audit(at,kind,action,target) SELECT n,'站点','test','' FROM series`); e != nil {
		t.Fatal(e)
	}
	if e = s.logEvent("站点", "test", ""); e != nil {
		t.Fatal(e)
	}
	var n int
	if e = s.db.QueryRow("SELECT count(*) FROM audit").Scan(&n); e != nil || n != 1000 {
		t.Fatal(n, e)
	}
	snap, e := s.snapshot()
	if e != nil || len(snap["audit"].([]object)) != 500 {
		t.Fatal(e)
	}
	for _, secret := range []string{user.principal, user.stamp, second, "fixture-only"} {
		data, _ := json.Marshal(snap)
		if bytes.Contains(data, []byte(strings.TrimPrefix(secret, "\x00"))) {
			t.Fatal("snapshot exposed private data")
		}
	}
}

func TestUpgradeMemberDatabase(t *testing.T) {
	dir := newPrivateDirectory(t)
	file := filepath.Join(dir, "members.sqlite")
	db, e := sql.Open("sqlite", file)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec(strings.Split(memberSchema, "CREATE TABLE IF NOT EXISTS controls")[0]); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO members VALUES ('guest','fixture','test',x'01',1,'direct')"); e != nil {
		t.Fatal(e)
	}
	value := token(32)
	if _, e = db.Exec("INSERT INTO invites VALUES (7,?,?)", invitationDigest(value), time.Now().Add(time.Hour).UnixMilli()); e != nil {
		t.Fatal(e)
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	if e = os.Chmod(file, 0600); e != nil {
		t.Fatal(e)
	}
	s := fixtureMembers(t, dir)
	if ok, e := s.canAsk("guest"); !ok || e != nil {
		t.Fatal(e)
	}
	id, e := s.check(s.db, value)
	if e != nil || id != 7 {
		t.Fatal(e)
	}
	if e = s.revoke(float64(id)); e != nil {
		t.Fatal(e)
	}
	state, e := s.snapshot()
	if e != nil {
		t.Fatal(e)
	}
	hist := state["history"].([]object)
	if len(hist) != 1 || hist[0]["ended"] == nil || hist[0]["recipient"] != nil {
		t.Fatal(hist)
	}
	if e = s.db.Close(); e != nil {
		t.Fatal(e)
	}
	reopened := fixtureMembers(t, dir)
	if e = reopened.manage(object{"op": "edit", "name": "guest", "ai": false, "note": "archived"}); e != nil {
		t.Fatal(e)
	}
	if ok, e := reopened.canAsk("guest"); ok || e != nil {
		t.Fatal("missing enforcement", e)
	}
}

func TestDailyCounters(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	utc := time.Date(2028, 2, 29, 16, 0, 0, 0, time.UTC).UnixMilli()
	if dayStamp(siteDay(utc-1)) != "2028-02-29" || dayStamp(siteDay(utc)) != "2028-03-01" {
		t.Fatal("wrong rollover")
	}
	if _, e := s.db.Exec(`INSERT INTO daily(day) VALUES ('2000-01-01');
 INSERT INTO visitors VALUES ('2000-01-01','fixture');
 CREATE TRIGGER fail_once BEFORE INSERT ON daily BEGIN SELECT RAISE(ABORT,'fixture'); END;`); e != nil {
		t.Fatal(e)
	}
	s.count(requests, 73)
	if e := s.flush(); e == nil {
		t.Fatal("expected transient failure")
	}
	if _, e := s.db.Exec("DROP TRIGGER fail_once"); e != nil {
		t.Fatal(e)
	}
	stop := s.startCounters()
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			for range 500 {
				s.count(requests, 1)
				s.count(relayBytes, 512)
			}
		})
	}
	group.Go(func() {
		for range 20 {
			if e := s.flush(); e != nil {
				t.Error(e)
			}
		}
	})
	group.Wait()
	stop()
	var n, bytes, old int64
	if e := s.db.QueryRow("SELECT sum(requests),sum(relay) FROM daily").Scan(&n, &bytes); e != nil {
		t.Fatal(e)
	}
	if n != 4073 || bytes != 4000*512 {
		t.Fatal("dropped or doubled request counters", n, bytes)
	}
	if e := s.db.QueryRow("SELECT count(*) FROM visitors WHERE day='2000-01-01'").Scan(&old); e != nil || old != 0 {
		t.Fatal("failed retention cleanup", e)
	}
}

// Exercise a real keep-alive socket. Only the middle response, including the
// error headers and trailing chunk, must be charged to the relay.
func TestWireStatistics(t *testing.T) {
	s := fixtureMembers(t, newPrivateDirectory(t))
	root := newPrivateDirectory(t)
	socket := filepath.Join(root, "traffic.sock")
	l, e := net.Listen("unix", socket)
	if e != nil {
		t.Fatal(e)
	}
	web := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wrapped := s.record(w, r)
		defer s.complete(wrapped)
		if r.URL.Path == "/media/chunk" {
			wrapped.WriteHeader(502)
			wrapped.Flush()
		}
		io.WriteString(wrapped, "fixture")
	})}
	done := make(chan error, 1)
	go func() { done <- web.Serve(s.trackWeb(web, l)) }()
	defer func() { web.Close(); <-done }()
	conn, e := net.DialTimeout("unix", socket, time.Second)
	if e != nil {
		t.Fatal(e)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	var traffic bytes.Buffer
	reader := bufio.NewReader(io.TeeReader(conn, &traffic))
	var want int
	for _, p := range []string{"/index.html", "/media/chunk", "/version.json"} {
		traffic.Reset()
		if _, e = fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: fixture\r\n\r\n", p); e != nil {
			t.Fatal(e)
		}
		res, e := http.ReadResponse(reader, nil)
		if e != nil {
			t.Fatal(e)
		}
		b, e := io.ReadAll(res.Body)
		res.Body.Close()
		if e != nil || string(b) != "fixture" {
			t.Fatal("invalid body", e)
		}
		if p == "/media/chunk" {
			want = traffic.Len()
		}
	}
	if e = s.flush(); e != nil {
		t.Fatal(e)
	}
	var n, f, total int
	if e = s.db.QueryRow("SELECT sum(requests),sum(faults),sum(relay) FROM daily").Scan(&n, &f, &total); e != nil {
		t.Fatal(e)
	}
	if n != 3 || f != 1 || total != want || total < 80 {
		t.Fatal(n, f, total, want)
	}
}
