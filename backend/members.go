package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/scrypt"
	_ "modernc.org/sqlite"
)

// Keep the schema, salt encoding and owner namespace interchangeable with
// server/members.ts. Login names can change case. Profile owners never do.
const memberSchema = `
CREATE TABLE IF NOT EXISTS members (
  name TEXT PRIMARY KEY COLLATE NOCASE, id TEXT UNIQUE NOT NULL,
  salt TEXT NOT NULL, hash BLOB NOT NULL, created INTEGER NOT NULL, source TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS controls (
  id TEXT PRIMARY KEY, note TEXT DEFAULT '', disabled INTEGER DEFAULT 0, ai INTEGER DEFAULT 1
);
INSERT OR IGNORE INTO controls(id) SELECT id FROM members;
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY, note TEXT, created INTEGER, expires INTEGER, ended INTEGER, recipient TEXT
);
INSERT OR IGNORE INTO history SELECT id,'',expires-86400000,expires,NULL,NULL FROM invites;` + operationsSchema

type memberStore struct {
	*sessionBook
	policy   atomic.Pointer[sitePolicy]
	stats    siteCounters
	start    int64
	db       *sql.DB
	reserved map[string]bool
	hashing  atomic.Bool
}

type identity struct {
	name, principal string
	stamp           string // used only to recheck a member before issuing a session
}

const jsWhitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

var memberName = regexp.MustCompile(`^[a-zA-Z0-9_]{3,24}$`)
var invitationToken = regexp.MustCompile(`^[\w-]{43}$`)

func openMembers(dir string, reserved []string) (*memberStore, error) {
	if e := privateDir(dir); e != nil {
		return nil, e
	}
	file := filepath.Join(dir, "members.sqlite")
	// The Go process need not change its global umask to match Node's 0077.
	f, e := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if errors.Is(e, os.ErrExist) {
		f, _, e = privateFile(file, 1<<63-1)
	}
	if e != nil {
		return nil, e
	}
	if e = f.Close(); e != nil {
		return nil, e
	}
	dsn := url.URL{Scheme: "file", Path: file, RawQuery: "_txlock=immediate"}
	db, e := sql.Open("sqlite", dsn.String())
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	store := &memberStore{sessionBook: newSessionBook(), db: db, reserved: make(map[string]bool)}
	if _, e = db.Exec(memberSchema); e != nil {
		db.Close()
		return nil, e
	}
	if e = store.loadSettings(); e != nil {
		db.Close()
		return nil, e
	}
	for _, name := range reserved {
		used, err := store.exists(name)
		if err != nil || used {
			db.Close()
			if err != nil {
				return nil, err
			}
			return nil, errors.New("网关登录名与成员账号冲突")
		}
		store.reserved[strings.ToLower(name)] = true
	}
	return store, nil
}

func (s *memberStore) exists(name string) (bool, error) {
	var used bool
	e := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM members WHERE name = ?)", name).Scan(&used)
	return used, e
}

func (s *memberStore) derive(password, salt string) ([]byte, error) {
	// Limit memory use on small hosts. Never hold the database while hashing.
	if !s.hashing.CompareAndSwap(false, true) {
		return nil, fail(503, "正在验证其他账号，请稍后重试。")
	}
	defer s.hashing.Store(false)
	return scrypt.Key([]byte(password), []byte(salt), 32768, 8, 3, 64)
}

// A found member must never fall through to the Caddy verifier, even on a
// bad password. The verifier is only for the original gateway accounts.
func (s *memberStore) authenticate(name, password string) (identity, bool, error) {
	var canonical, id, salt string
	var hash []byte
	var disabled bool
	e := s.db.QueryRow("SELECT name, id, salt, hash, disabled FROM members JOIN controls USING(id) WHERE name = ?", name).Scan(&canonical, &id, &salt, &hash, &disabled)
	if errors.Is(e, sql.ErrNoRows) {
		return identity{}, false, nil
	}
	if e != nil {
		return identity{}, false, e
	}
	if disabled {
		return identity{}, true, nil
	}
	key, e := s.derive(password, salt)
	if e != nil || !hmac.Equal(key, hash) {
		return identity{}, true, e
	}
	var valid bool
	e = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM members JOIN controls USING(id)
    WHERE id=? AND name COLLATE BINARY=? AND salt=? AND disabled=0)`, id, canonical, salt).Scan(&valid)
	if e != nil || !valid {
		return identity{}, true, e
	}
	return identity{name: canonical, principal: "\x00member:" + id, stamp: salt}, true, nil
}

func invalidInvite() error {
	return fail(410, "邀请已使用、已撤销或已过期，请联系邀请人重新获取。")
}
func invitationDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

type memberQuery interface {
	QueryRow(string, ...any) *sql.Row
}

func checkInvitation(db memberQuery, value string) (int64, error) {
	if !invitationToken.MatchString(value) {
		return 0, invalidInvite()
	}
	var id int64
	e := db.QueryRow("SELECT id FROM invites WHERE digest = ? AND expires > ?", invitationDigest(value), time.Now().UnixMilli()).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return 0, invalidInvite()
	}
	return id, e
}

func (s *memberStore) check(db memberQuery, value string) (int64, error) {
	if !s.policy.Load().Registration {
		return 0, fail(403, "管理员已暂停邀请注册。")
	}
	return checkInvitation(db, value)
}

func note(value any) (string, error) {
	if !isString(value) || units(str(value)) > 80 {
		return "", bad("备注最多 80 个字")
	}
	return strings.Trim(str(value), jsWhitespace), nil
}

func (s *memberStore) invite(p object) (int64, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	policy := s.policy.Load()
	if !policy.Registration {
		return 0, "", fail(403, "请先开启邀请注册。")
	}
	hours := policy.InviteHours
	if has(p, "hours") {
		if !integer(p["hours"]) || !validInviteHours(int(number(p["hours"]))) {
			return 0, "", bad("请选择有效期")
		}
		hours = int(number(p["hours"]))
	}
	label := ""
	if has(p, "note") {
		var e error
		if label, e = note(p["note"]); e != nil {
			return 0, "", e
		}
	}
	now := time.Now().UnixMilli()
	expires := now + int64(hours)*3600000
	value := token(32)
	var id int64
	e := s.commit(func(tx *sql.Tx) error {
		if _, e := tx.Exec("DELETE FROM invites WHERE expires <= ?", now); e != nil {
			return e
		}
		var count int
		if e := tx.QueryRow("SELECT count(*) FROM invites").Scan(&count); e != nil {
			return e
		}
		if count >= 50 {
			return bad("已有 50 条待使用邀请，请先撤销多余的链接。")
		}
		res, e := tx.Exec("INSERT INTO invites (digest, expires) VALUES (?, ?)", invitationDigest(value), expires)
		if e != nil {
			return e
		}
		if id, e = res.LastInsertId(); e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO history VALUES(?,?,?,?,NULL,NULL)", id, label, now, expires); e != nil {
			return e
		}
		return audit(tx, "邀请", "生成邀请", fmt.Sprintf("#%d", id))
	})
	if e != nil {
		return 0, "", e
	}
	return id, value, nil
}

func finishInvite(tx *sql.Tx, id int64, name string) error {
	now := time.Now().UnixMilli()
	res, e := tx.Exec("DELETE FROM invites WHERE id=? AND expires>?", id, now)
	if e != nil {
		return e
	}
	if n, e := res.RowsAffected(); e != nil {
		return e
	} else if n == 0 {
		return invalidInvite()
	}
	action, target := "撤销邀请", fmt.Sprintf("#%d", id)
	var recipient any
	if name != "" {
		recipient = name
		action, target = "完成注册", target+" · "+name
	}
	if _, e = tx.Exec("UPDATE history SET ended=?,recipient=? WHERE id=?", now, recipient, id); e != nil {
		return e
	}
	return audit(tx, "邀请", action, target)
}

func (s *memberStore) revoke(id any) error {
	if !integer(id) {
		return invalidInvite()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.commit(func(tx *sql.Tx) error { return finishInvite(tx, int64(number(id)), "") })
}

func (s *memberStore) validateName(name string) error {
	if !memberName.MatchString(name) {
		return bad("账号请使用 3–24 位字母、数字或下划线。")
	}
	if used, e := s.exists(name); e != nil {
		return e
	} else if used || s.reserved[strings.ToLower(name)] {
		return fail(409, "此账号不可用，请换一个。")
	}
	return nil
}

func (s *memberStore) credentials(password string) (string, []byte, error) {
	if n := units(password); n < 10 || n > 128 || strings.Trim(password, jsWhitespace) == "" || strings.ContainsAny(password, "\x00\r\n") {
		return "", nil, bad("请设置 10–128 位密码，不能全为空格。")
	}
	var random [16]byte
	rand.Read(random[:])
	salt := hex.EncodeToString(random[:])
	hash, e := s.derive(password, salt)
	return salt, hash, e
}

// Only a direct request on the admin socket passes nil as invitation.
func (s *memberStore) create(name, password string, invitation *string) (identity, error) {
	if invitation != nil {
		if _, e := s.check(s.db, *invitation); e != nil {
			return identity{}, e
		}
	}
	if e := s.validateName(name); e != nil {
		return identity{}, e
	}
	salt, hash, e := s.credentials(password)
	if e != nil {
		return identity{}, e
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	uid := uuid()
	e = s.commit(func(tx *sql.Tx) error {
		source := "直接创建"
		// Registration can be paused or the invitation revoked while hashing.
		if invitation != nil {
			id, e := s.check(tx, *invitation)
			if e != nil {
				return e
			}
			if e = finishInvite(tx, id, name); e != nil {
				return e
			}
			source = fmt.Sprintf("邀请 #%d", id)
		}
		res, e := tx.Exec(`INSERT INTO members (name,id,salt,hash,created,source)
   VALUES (?,?,?,?,?,?) ON CONFLICT(name) DO NOTHING`, name, uid, salt, hash, time.Now().UnixMilli(), source)
		if e != nil {
			return e
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return fail(409, "此账号不可用，请换一个。")
		}
		if _, e = tx.Exec("INSERT INTO controls(id) VALUES(?)", uid); e != nil {
			return e
		}
		if invitation == nil {
			return audit(tx, "账号", "创建账号", name)
		}
		return nil
	})
	if e != nil {
		return identity{}, e
	}
	s.count(joins, 1)
	return identity{name: name, principal: "\x00member:" + uid, stamp: salt}, nil
}

func (s *memberStore) canAsk(name string) (bool, error) {
	if !s.policy.Load().AI {
		return false, nil
	}
	var allowed bool
	e := s.db.QueryRow("SELECT ai FROM members JOIN controls USING(id) WHERE name=?", name).Scan(&allowed)
	if errors.Is(e, sql.ErrNoRows) {
		return true, nil
	} // gateway account
	return allowed, e
}

func (s *memberStore) manage(p object) error {
	if !isString(p["name"]) {
		return bad("请选择成员")
	}
	name, op := str(p["name"]), str(p["op"])
	var id string
	e := s.db.QueryRow("SELECT id FROM members WHERE name COLLATE BINARY=?", name).Scan(&id)
	if errors.Is(e, sql.ErrNoRows) {
		return fail(404, "成员不存在或已更名，请刷新列表。")
	}
	if e != nil {
		return e
	}
	var salt string
	var hash []byte
	if op == "reset" {
		salt, hash, e = s.credentials(str(p["password"]))
		if e != nil {
			return e
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if op == "rename" {
		if e = s.validateName(str(p["next"])); e != nil {
			return e
		}
	}
	var revoked []sessionID
	if op == "reset" || op == "disable" || op == "rename" {
		revoked = s.matching(name, "")
	}
	e = s.commit(func(tx *sql.Tx) error {
		var current string
		if e := tx.QueryRow("SELECT name FROM members WHERE id=?", id).Scan(&current); e != nil {
			return e
		}
		if current != name {
			return fail(409, "账号已更名，请刷新列表。")
		}
		action, target := "", name
		switch op {
		case "reset":
			if _, e := tx.Exec("UPDATE members SET salt=?,hash=? WHERE id=?", salt, hash, id); e != nil {
				return e
			}
			action = "重置密码"
		case "rename":
			next := str(p["next"])
			if _, e := tx.Exec("UPDATE members SET name=? WHERE id=?", next, id); e != nil {
				return e
			}
			if _, e := tx.Exec("UPDATE access SET user=? WHERE user=?", next, name); e != nil {
				return e
			}
			if _, e := tx.Exec("UPDATE visitors SET user=? WHERE user=?", next, name); e != nil {
				return e
			}
			action, target = "修改登录名", name+" → "+next
		case "disable", "enable":
			if _, e := tx.Exec("UPDATE controls SET disabled=? WHERE id=?", op == "disable", id); e != nil {
				return e
			}
			action = "恢复账号"
			if op == "disable" {
				action = "停用账号"
			}
		case "edit":
			if !isBool(p["ai"]) {
				return bad("无效的账号操作")
			}
			label, e := note(p["note"])
			if e != nil {
				return e
			}
			if _, e = tx.Exec("UPDATE controls SET note=?,ai=? WHERE id=?", label, p["ai"], id); e != nil {
				return e
			}
			action = "更新备注和 AI 权限"
		default:
			return bad("无效的账号操作")
		}
		if len(revoked) > 0 && op != "rename" {
			if e := audit(tx, "会话", "退出全部设备", name); e != nil {
				return e
			}
		}
		if e := audit(tx, "账号", action, target); e != nil {
			return e
		}
		if len(revoked) > 0 && op == "rename" {
			return audit(tx, "会话", "退出全部设备", name)
		}
		return nil
	})
	if e == nil {
		for _, key := range revoked {
			delete(s.sessions, key)
		}
	}
	return e
}
