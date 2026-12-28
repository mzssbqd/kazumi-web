package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const operationsSchema = `
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER, kind TEXT, action TEXT, target TEXT);
CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, views INTEGER DEFAULT 0, logins INTEGER DEFAULT 0,
  failures INTEGER DEFAULT 0, joins INTEGER DEFAULT 0, plays INTEGER DEFAULT 0, errors INTEGER DEFAULT 0,
  relay INTEGER DEFAULT 0, requests INTEGER DEFAULT 0, faults INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS visitors (day TEXT, user TEXT, PRIMARY KEY(day,user)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS access (user TEXT PRIMARY KEY COLLATE NOCASE, last INTEGER, logins INTEGER);`

type sitePolicy struct {
	Registration bool   `json:"registration"`
	AI           bool   `json:"ai"`
	Relay        bool   `json:"relay"`
	Hours        int    `json:"hours"`
	Devices      int    `json:"devices"`
	InviteHours  int    `json:"inviteHours"`
	Announcement string `json:"announcement"`
	RelayLimit   int    `json:"relayLimit"`
}

func validInviteHours(n int) bool {
	switch n {
	case 1, 6, 24, 72, 168:
		return true
	}
	return false
}

func (p sitePolicy) valid() bool {
	return (p.Hours == 12 || validInviteHours(p.Hours)) && validInviteHours(p.InviteHours) &&
		p.Devices >= 0 && p.Devices <= 20 && units(p.Announcement) <= 150 && p.RelayLimit >= 0 && p.RelayLimit <= 100000
}

func (s *memberStore) loadSettings() error {
	if _, e := s.db.Exec("INSERT OR IGNORE INTO settings VALUES (2,?)", strconv.FormatInt(time.Now().UnixMilli(), 10)); e != nil {
		return e
	}
	if e := s.db.QueryRow("SELECT value FROM settings WHERE id=2").Scan(&s.start); e != nil {
		return e
	}
	p := sitePolicy{Registration: true, AI: true, Relay: true, Hours: 12, InviteHours: 24}
	var raw string
	e := s.db.QueryRow("SELECT value FROM settings WHERE id=1").Scan(&raw)
	if e == nil {
		if e = json.Unmarshal([]byte(raw), &p); e != nil || !p.valid() {
			return errors.New("无法读取站点设置")
		}
	} else if !errors.Is(e, sql.ErrNoRows) {
		return e
	}
	s.policy.Store(&p)
	return nil
}

// Serialise administrative updates with issuing and revoking sessions.
// Do not hold this lock while deriving a key or probing a service.
func (s *memberStore) commit(fn func(*sql.Tx) error) error {
	tx, e := s.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if e = fn(tx); e != nil {
		return e
	}
	return tx.Commit()
}

func audit(tx *sql.Tx, kind, action, target string) error {
	if _, e := tx.Exec("INSERT INTO audit(at,kind,action,target) VALUES(?,?,?,?)", time.Now().UnixMilli(), kind, action, target); e != nil {
		return e
	}
	_, e := tx.Exec("DELETE FROM audit WHERE id <= (SELECT MAX(id)-1000 FROM audit)")
	return e
}
func (s *memberStore) logEvent(kind, action, target string) error {
	return s.commit(func(tx *sql.Tx) error { return audit(tx, kind, action, target) })
}

func (s *memberStore) configure(data object) error {
	if !isBool(data["registration"]) || !isBool(data["ai"]) || !isBool(data["relay"]) ||
		!natural(data["hours"]) || !natural(data["devices"]) || !natural(data["inviteHours"]) ||
		!isString(data["announcement"]) || !natural(data["relayLimit"]) {
		return bad("请检查站点设置。")
	}
	p := sitePolicy{Registration: data["registration"].(bool), AI: data["ai"].(bool), Relay: data["relay"].(bool),
		Hours: int(number(data["hours"])), Devices: int(number(data["devices"])), InviteHours: int(number(data["inviteHours"])),
		Announcement: str(data["announcement"]), RelayLimit: int(number(data["relayLimit"]))}
	if !p.valid() {
		return bad("请检查站点设置。")
	}
	p.Announcement = strings.Trim(p.Announcement, jsWhitespace)
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.policy.Load()
	if *old == p {
		return nil
	}
	var changes []string
	for _, x := range []struct {
		label   string
		changed bool
	}{
		{"邀请注册", old.Registration != p.Registration}, {"AI 找番", old.AI != p.AI}, {"视频中转", old.Relay != p.Relay},
		{"会话时长", old.Hours != p.Hours}, {"登录上限", old.Devices != p.Devices}, {"邀请时长", old.InviteHours != p.InviteHours},
		{"登录公告", old.Announcement != p.Announcement}, {"流量提醒", old.RelayLimit != p.RelayLimit},
	} {
		if x.changed {
			changes = append(changes, x.label)
		}
	}
	raw, e := json.Marshal(p)
	if e != nil {
		return e
	}
	e = s.commit(func(tx *sql.Tx) error {
		if _, e := tx.Exec("INSERT OR REPLACE INTO settings VALUES (1,?)", string(raw)); e != nil {
			return e
		}
		return audit(tx, "站点", "更新设置", strings.Join(changes, "、"))
	})
	if e == nil {
		s.policy.Store(&p)
	}
	return e
}

const (
	views = iota
	logins
	failures
	joins
	plays
	playbackErrors
	relayBytes
	requests
	faults
	counterCount
)
const msPerDay = int64(86400000)

func siteDay(ms int64) int64    { return (ms + 8*3600000) / msPerDay }
func dayStamp(day int64) string { return time.UnixMilli(day * msPerDay).UTC().Format(time.DateOnly) }

type dailyTotals [counterCount]int64
type siteCounters struct {
	mu       sync.Mutex
	pending  map[int64]*dailyTotals
	flushing sync.Mutex
	cleaned  int64
}

func (c *siteCounters) totals(day int64) *dailyTotals {
	if c.pending == nil {
		c.pending = make(map[int64]*dailyTotals)
	}
	t := c.pending[day]
	if t == nil {
		t = &dailyTotals{}
		c.pending[day] = t
	}
	return t
}

func (s *memberStore) count(key int, n int64) {
	c := &s.stats
	day := siteDay(time.Now().UnixMilli())
	c.mu.Lock()
	c.totals(day)[key] += n
	c.mu.Unlock()
}

// Requests only update in-memory counters. Swap the pending batch out of the
// hot path and put it back on a failed transaction, including across midnight.
func (s *memberStore) flush() error {
	c := &s.stats
	c.flushing.Lock()
	defer c.flushing.Unlock()
	today := siteDay(time.Now().UnixMilli())
	c.mu.Lock()
	pending := c.pending
	c.pending = nil
	c.mu.Unlock()
	if len(pending) == 0 && c.cleaned == today {
		return nil
	}
	e := s.commit(func(tx *sql.Tx) error {
		for d, t := range pending {
			_, e := tx.Exec(`INSERT INTO daily(day,views,logins,failures,joins,plays,errors,relay,requests,faults)
     VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET views=views+excluded.views,
     logins=logins+excluded.logins,failures=failures+excluded.failures,joins=joins+excluded.joins,
     plays=plays+excluded.plays,errors=errors+excluded.errors,relay=relay+excluded.relay,
     requests=requests+excluded.requests,faults=faults+excluded.faults`,
				dayStamp(d), t[views], t[logins], t[failures], t[joins], t[plays], t[playbackErrors], t[relayBytes], t[requests], t[faults])
			if e != nil {
				return e
			}
		}
		if c.cleaned != today {
			since := dayStamp(today - 29)
			if _, e := tx.Exec("DELETE FROM daily WHERE day < ?", since); e != nil {
				return e
			}
			if _, e := tx.Exec("DELETE FROM visitors WHERE day < ?", since); e != nil {
				return e
			}
		}
		return nil
	})
	if e == nil {
		c.cleaned = today
		return nil
	}
	c.mu.Lock()
	for d, t := range pending {
		keep := c.totals(d)
		for k, v := range t {
			keep[k] += v
		}
	}
	c.mu.Unlock()
	return e
}

func (s *memberStore) startCounters() func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	save := func() {
		if s.flush() != nil {
			log.Print("暂时无法保存站点统计")
		}
	}
	go func() {
		defer close(done)
		timer := time.NewTicker(15 * time.Second)
		defer timer.Stop()
		for {
			select {
			case <-timer.C:
				save()
			case <-ctx.Done():
				return
			}
		}
	}()
	return func() { cancel(); <-done; save() }
}

type sessionBook struct {
	mu       sync.RWMutex
	sessions map[sessionID]session
	sequence uint64
}

func newSessionBook() *sessionBook { return &sessionBook{sessions: make(map[sessionID]session)} }

func deviceLabel(agent string) string {
	for _, pair := range [][2]string{{"iPhone", "iOS"}, {"iPad", "iOS"}, {"Android", "Android"}, {"Macintosh", "macOS"}, {"Windows", "Windows"}, {"Linux", "Linux"}} {
		if strings.Contains(agent, pair[0]) {
			return pair[1]
		}
	}
	return "其他"
}

func (s *memberStore) recordLogin(user identity, now int64) error {
	return s.commit(func(tx *sql.Tx) error {
		// The account may have been reset, renamed or disabled between validating
		// the password and acquiring the session lock. Never resurrect it.
		if user.principal != "" {
			var ok bool
			e := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM members JOIN controls USING(id)
   WHERE name COLLATE BINARY=? AND id=? AND salt=? AND disabled=0)`,
				user.name, strings.TrimPrefix(user.principal, "\x00member:"), user.stamp).Scan(&ok)
			if e != nil {
				return e
			}
			if !ok {
				return fail(401, "账号或密码有误，请重新输入。")
			}
		}
		if _, e := tx.Exec(`INSERT INTO access VALUES(?,?,1) ON CONFLICT(user)
   DO UPDATE SET last=excluded.last,logins=logins+1`, user.name, now); e != nil {
			return e
		}
		if _, e := tx.Exec("INSERT OR IGNORE INTO visitors VALUES(?,?)", dayStamp(siteDay(now)), user.name); e != nil {
			return e
		}
		return audit(tx, "会话", "登录成功", user.name)
	})
}

func (s *memberStore) visit(id sessionID, view bool) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.sessions[id]
	now := time.Now()
	if !ok || !row.expires.After(now) {
		return false, nil
	}
	ms := now.UnixMilli()
	if view || siteDay(row.seen) != siteDay(ms) {
		if _, e := s.db.Exec("INSERT OR IGNORE INTO visitors VALUES(?,?)", dayStamp(siteDay(ms)), row.name); e != nil {
			return false, e
		}
	}
	row.seen = ms
	s.sessions[id] = row
	if view {
		s.count(views, 1)
	}
	return true, nil
}

func (s *memberStore) activity(id sessionID, event string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	row, ok := s.sessions[id]
	if !ok || !row.expires.After(now) {
		return 401
	}
	ms := now.UnixMilli()
	switch event {
	case "stop":
		row.playing = 0
	case "pulse", "play", "error":
		if event != "error" {
			row.playing = ms
		}
		if event != "pulse" && ms-row.lastPulse > 2000 {
			if event == "play" {
				s.count(plays, 1)
			} else {
				s.count(playbackErrors, 1)
			}
			row.lastPulse = ms
		}
	default:
		return 400
	}
	s.sessions[id] = row
	return 204
}

func (s *memberStore) matching(name, id string) []sessionID {
	var keys []sessionID
	for key, row := range s.sessions {
		if row.name == name && (id == "" || row.id == id) {
			keys = append(keys, key)
		}
	}
	return keys
}
func (s *memberStore) kick(name, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keys := s.matching(name, id)
	if len(keys) == 0 {
		return fail(409, "会话已经结束，请刷新列表。")
	}
	action := "退出全部设备"
	if id != "" {
		action = "结束单个会话"
	}
	if e := s.logEvent("会话", action, name); e != nil {
		return e
	}
	for _, k := range keys {
		delete(s.sessions, k)
	}
	return nil
}

// Only fixed, explicitly projected SQL columns become wire fields. Credentials,
// bearer tokens, principals and raw user agents must never enter a snapshot.
func (s *memberStore) readRows(query string, args ...any) ([]object, error) {
	rows, e := s.db.Query(query, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	cols, e := rows.Columns()
	if e != nil {
		return nil, e
	}
	values := make([]any, len(cols))
	pointers := make([]any, len(cols))
	for i := range cols {
		pointers[i] = &values[i]
	}
	result := []object{}
	for rows.Next() {
		if e := rows.Scan(pointers...); e != nil {
			return nil, e
		}
		row := make(object, len(cols))
		for i, key := range cols {
			row[key] = values[i]
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func (s *memberStore) snapshot() (object, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if e := s.flush(); e != nil {
		return nil, e
	}
	now := time.Now()
	today := siteDay(now.UnixMilli())
	start := siteDay(s.start)
	result := object{"now": now.UnixMilli(), "start": s.start, "policy": s.policy.Load()}
	for _, r := range []struct{ key, query string }{
		{"members", "SELECT name,created,source,disabled,note,ai FROM members JOIN controls USING(id) ORDER BY created DESC"},
		{"history", "SELECT id,note,created,expires,ended,recipient FROM history ORDER BY id DESC LIMIT 500"},
		{"invites", "SELECT id,expires FROM invites WHERE expires > ? ORDER BY id DESC"},
		{"access", "SELECT user,last,logins FROM access"},
		{"audit", "SELECT id,at,kind,action,target FROM audit ORDER BY id DESC LIMIT 500"},
	} {
		var args []any
		if r.key == "invites" {
			args = []any{now.UnixMilli()}
		}
		rows, e := s.readRows(r.query, args...)
		if e != nil {
			return nil, e
		}
		result[r.key] = rows
	}
	daily, e := s.readRows("SELECT day,views,logins,failures,joins,plays,errors,relay,requests,faults FROM daily")
	if e != nil {
		return nil, e
	}
	visits, e := s.readRows("SELECT day,COUNT(*) AS n FROM visitors GROUP BY day")
	if e != nil {
		return nil, e
	}
	days := make([]object, 30)
	byDay := make(map[string]object, 30)
	for i := range days {
		d := today - 29 + int64(i)
		key := dayStamp(d)
		days[i] = object{"day": key, "tracked": d >= start, "users": int64(0)}
		byDay[key] = days[i]
	}
	for _, r := range daily {
		if day := byDay[str(r["day"])]; day != nil {
			for k, v := range r {
				day[k] = v
			}
		}
	}
	for _, r := range visits {
		if day := byDay[str(r["day"])]; day != nil {
			day["users"] = r["n"]
		}
	}
	result["days"] = days
	active := make([]session, 0, len(s.sessions))
	playing := map[string]bool{}
	for _, row := range s.sessions {
		if !row.expires.After(now) {
			continue
		}
		active = append(active, row)
		if row.playing > 0 && now.UnixMilli()-row.playing < 65000 {
			playing[row.name] = true
		}
	}
	sort.Slice(active, func(i, j int) bool { return active[i].sequence < active[j].sequence })
	rows := make([]object, 0, len(active))
	for _, r := range active {
		rows = append(rows, object{"id": r.id, "user": r.name, "started": r.started, "seen": r.seen, "expires": r.expires.UnixMilli(), "device": r.device})
	}
	result["sessions"], result["playing"] = rows, len(playing)
	return result, nil
}
