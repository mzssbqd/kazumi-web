package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	fastjson "github.com/goccy/go-json"
)

const maxProfileBytes = 8 * MiB
const maxBackups = 5
const maxFileSize = maxProfileBytes*(maxBackups+1) + 64*1024 + 4096

func digest(s string) string           { sum := sha256.Sum256([]byte(s)); return hex.EncodeToString(sum[:]) }
func profileScope(owner string) string { return digest("fanying/profile/v1\x00" + owner) }

// Bound lock and stamp storage independently of account count. Only the
// version, file identity, digest and byte offsets survive a request.
type profileSlot struct {
	sync.Mutex
	stamp                fileStamp
	verified             [sha256.Size]byte
	layout               profileLayout
	path                 string
	revision, generation float64
}

var profileLocks [128]profileSlot

func accountSlot(scope string) *profileSlot {
	return &profileLocks[sha256.Sum256([]byte(scope))[0]%128]
}

func atomicFile(path string, data []byte) error {
	return atomicWrite(path, func(f *os.File) error {
		_, err := f.Write(data)
		return err
	})
}

func atomicWrite(path string, write func(*os.File) error) error {
	tmp := filepath.Join(filepath.Dir(path), "."+token(16)+".tmp")
	f, e := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	err := write(f)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = replaceFile(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

// Snapshots contain validated JSON maps, lists and scalars. Keep map keys in
// a deterministic order so the verified layout is reusable after a restart.
func snapshotJSON(v any) ([]byte, error) {
	return fastjson.MarshalWithOption(v, fastjson.DisableHTMLEscape())
}

func checkRequest(p object, scope string) error {
	op := str(p["op"])
	fields := []string{"op", "scope", "revision"}
	switch op {
	case "read", "backup":
	case "write":
		fields = append(fields, "data")
	case "edit":
		fields = append(fields, "personal")
	case "restore", "preview":
		fields = append(fields, "backup")
	default:
		return bad("无效的资料操作")
	}
	if !only(p, fields...) {
		return bad("资料字段无效")
	}
	if (op != "read" || has(p, "scope")) && p["scope"] != scope {
		return fail(403, "当前账号已切换，请刷新页面")
	}
	if (op != "read" || has(p, "revision")) && !natural(p["revision"]) {
		return bad("资料版本无效")
	}
	if (op == "restore" || op == "preview") && !natural(p["backup"]) {
		return bad("恢复点无效")
	}
	if op == "write" {
		if !snapshotOK(p["data"]) {
			return bad("资料格式无效或包含不支持的字段")
		}
		// Serialize a validated snapshot once for the atomic write and HTTP reply.
		b, e := snapshotJSON(p["data"])
		if e != nil || len(b) > maxProfileBytes {
			return fail(413, "资料超过 8 MB")
		}
		p["data"] = json.RawMessage(b)
	}
	if op == "edit" && !validPersonal(p["personal"]) {
		return bad("个人资料格式无效")
	}
	return nil
}

// Only checkRequest and unpackVerified produce RawMessages. All other
// snapshots have passed schema validation but still need encoding.
func payloadBytes(value any) ([]byte, error) {
	if b, ok := value.(json.RawMessage); ok {
		return b, nil
	}
	return snapshotJSON(value)
}

func profileHead(record object, disk bool) ([]byte, error) {
	meta := make(object, len(record))
	for key, v := range record {
		if key != "data" && (!disk || key != "backups") {
			meta[key] = v
		}
	}
	head, err := encode(meta)
	if err != nil {
		return nil, err
	}
	return head[:len(head)-1], nil
}

func encodeProfile(record object) ([]byte, error) {
	if !has(record, "data") {
		return encode(record)
	}
	header, err := profileHead(record, false)
	if err != nil {
		return nil, err
	}
	data, err := payloadBytes(record["data"])
	if err != nil {
		return nil, err
	}
	b := make([]byte, 0, len(header)+len(data)+9)
	b = append(b, header...)
	b = append(b, `,"data":`...)
	b = append(b, data...)
	return append(b, '}'), nil
}

// Store byte ranges, never payloads, alongside the digest. Index zero is the
// current library. The other ranges correspond to its ordered restore points.
type profileLayout [1 + maxBackups]struct{ start, end int }

// Write each validated library once. A buffered file combines small fields
// and passes large snapshots through without assembling a second full file.
func writeProfile(w io.Writer, record object) (profileLayout, error) {
	var spans profileLayout
	points := list(record["backups"])
	if len(points) > maxBackups {
		return spans, errors.New("too many backups")
	}
	prefix, err := profileHead(record, true)
	if err != nil {
		return spans, err
	}
	n := 0
	write := func(b []byte) error {
		n += len(b)
		if n > maxFileSize {
			return fail(413, "资料超过 8 MB")
		}
		_, err := w.Write(b)
		return err
	}
	for i := range len(points) + 1 {
		data := record["data"]
		if i > 0 {
			point := obj(points[i-1])
			data = point["data"]
			if i == 1 {
				prefix = append(prefix[:0], `,"backups":[{"at":`...)
			} else {
				prefix = append(prefix[:0], `},{"at":`...)
			}
			prefix = strconv.AppendInt(prefix, int64(number(point["at"])), 10)
		}
		payload, err := payloadBytes(data)
		if err != nil {
			return spans, err
		}
		if err = write(append(prefix, `,"data":`...)); err != nil {
			return spans, err
		}
		spans[i].start = n
		if err = write(payload); err != nil {
			return spans, err
		}
		spans[i].end = n
	}
	if len(points) == 0 {
		return spans, write([]byte(`,"backups":[]}`))
	}
	return spans, write([]byte(`}]}`))
}

func persistProfile(path string, state object, slot *profileSlot) error {
	h := sha256.New()
	var layout profileLayout
	err := atomicWrite(path, func(f *os.File) error {
		out := bufio.NewWriter(io.MultiWriter(f, h))
		var err error
		layout, err = writeProfile(out, state)
		if err != nil {
			return err
		}
		return out.Flush()
	})
	if err != nil {
		return err
	}
	slot.path = path
	slot.stamp = fileStamp{}
	slot.layout = layout
	slot.verified = [sha256.Size]byte(h.Sum(nil))
	return nil
}

func validProfile(p object, scope string) bool {
	if !only(p, "scope", "revision", "generation", "data", "backups", "personal") || p["scope"] != scope ||
		!positive(p["revision"]) || !natural(p["generation"]) || number(p["generation"]) > number(p["revision"]) ||
		has(p, "personal") && !validPersonal(p["personal"]) || !snapshotOK(p["data"]) ||
		list(p["backups"]) == nil || len(list(p["backups"])) > maxBackups {
		return false
	}
	prev := float64(maxSafe)
	for _, v := range list(p["backups"]) {
		b := obj(v)
		if !only(b, "at", "data") || !positive(b["at"]) || number(b["at"]) >= prev || !snapshotOK(b["data"]) {
			return false
		}
		prev = number(b["at"])
	}
	return true
}

func unchanged(scope string, revision, generation float64) object {
	return object{"scope": scope, "revision": revision, "generation": generation, "unchanged": true}
}

// Only use raw snapshot bytes from a file we already validated and
// serialized in this process. A different digest, an external edit or a
// restart always takes the full validation path, including every backup.
func unpackVerified(b []byte, layout profileLayout) (object, error) {
	// A verified file can be 48 MiB. Decode its envelope once, replacing
	// each library in the input to json.Unmarshal with a null placeholder.
	// The actual payloads are views into this request's private read buffer.
	var payloads [1 + maxBackups]json.RawMessage
	header := make([]byte, 0, 512)
	last, count := 0, 0
	for i, span := range layout {
		if span.start == 0 {
			break
		}
		if span.start <= last || span.end <= span.start || span.end >= len(b) {
			return nil, errors.New("invalid profile offsets")
		}
		header = append(header, b[last:span.start]...)
		header = append(header, "null"...)
		payloads[i] = b[span.start:span.end:span.end]
		last = span.end
		count++
	}
	header = append(header, b[last:]...)
	var record struct {
		Scope                string
		Generation, Revision float64
		Personal             object
		Backups              []struct{ At float64 }
	}
	if err := json.Unmarshal(header, &record); err != nil {
		return nil, err
	}
	if count != len(record.Backups)+1 {
		return nil, errors.New("invalid profile layout")
	}
	points := make([]any, len(record.Backups))
	for i, p := range record.Backups {
		points[i] = object{"at": p.At, "data": payloads[i+1]}
	}
	result := object{"scope": record.Scope, "generation": record.Generation, "revision": record.Revision, "data": payloads[0], "backups": points}
	if record.Personal != nil {
		result["personal"] = record.Personal
	}
	return result, nil
}

func (slot *profileSlot) load(path, scope string, check any) (object, error) {
	file, stamp, e := privateFile(path, maxFileSize)
	if errors.Is(e, os.ErrNotExist) {
		data := object{"schema": float64(1), "items": object{}, "history": object{}, "cleared": float64(0)}
		return object{"scope": scope, "revision": float64(0), "generation": float64(0), "data": data, "backups": []any{}}, nil
	}
	if e != nil {
		return nil, e
	}
	defer file.Close()
	if slot.path == path && slot.stamp == stamp && slot.revision == check {
		return unchanged(scope, slot.revision, slot.generation), nil
	}
	b := make([]byte, stamp.size+1)
	n, err := io.ReadFull(file, b)
	if n != int(stamp.size) || err != io.ErrUnexpectedEOF {
		return nil, fail(500, "服务器资料损坏，已停止读写以保护原文件")
	}
	b = b[:n]
	var state object
	if slot.path == path && slot.verified == sha256.Sum256(b) {
		state, e = unpackVerified(b, slot.layout)
		if e != nil {
			return nil, e
		}
	} else {
		if json.Unmarshal(b, &state) != nil || !validProfile(state, scope) {
			return nil, fail(500, "服务器资料损坏，已停止读写以保护原文件")
		}
		// Old Node files may use another property order. Only reuse the raw
		// representation if it is exactly what the validated encoder produced.
		slot.verified = [sha256.Size]byte{}
		h := sha256.New()
		if layout, err := writeProfile(h, state); err == nil {
			slot.layout = layout
			slot.verified = [sha256.Size]byte(h.Sum(nil))
		}
	}
	slot.path = path
	slot.stamp = stamp
	slot.revision = number(state["revision"])
	slot.generation = number(state["generation"])
	return state, nil
}

func profile(dir, owner string, p object) (out object, err error) {
	if strings.TrimSpace(owner) == "" {
		return nil, fail(403, "请先登录")
	}
	scope := profileScope(owner)
	if e := checkRequest(p, scope); e != nil {
		return nil, e
	}
	path := filepath.Join(dir, scope+".json")
	slot := accountSlot(scope)
	slot.Lock()
	defer slot.Unlock()
	defer func() {
		var se *serviceError
		if err != nil && !errors.As(err, &se) {
			err = fail(500, "服务器资料读写失败，请检查存储目录和权限")
		}
	}()
	if e := privateDir(dir); e != nil {
		return nil, e
	}
	op := str(p["op"])
	var check any
	if op == "read" {
		check = p["revision"]
	}
	state, e := slot.load(path, scope, check)
	if e != nil {
		return nil, e
	}
	rev, gen := number(state["revision"]), number(state["generation"])
	if check == rev {
		return unchanged(scope, rev, gen), nil
	}
	if op != "read" && p["revision"] != rev {
		return nil, fail(409, "其他设备已更新资料，请重新读取")
	}
	backups := list(state["backups"])
	data := state["data"]
	if op == "restore" || op == "preview" {
		i := slices.IndexFunc(backups, func(v any) bool { return obj(v)["at"] == p["backup"] })
		if i < 0 {
			return nil, fail(404, "未找到该恢复点")
		}
		data = obj(backups[i])["data"]
	}
	if op != "read" && op != "preview" {
		if rev >= maxSafe {
			return nil, fail(500, "资料版本无效")
		}
		if op == "backup" || op == "restore" {
			at := float64(time.Now().UnixMilli())
			if len(backups) > 0 {
				at = max(at, number(obj(backups[0])["at"])+1)
			}
			backups = append([]any{object{"at": at, "data": state["data"]}}, backups[:min(maxBackups-1, len(backups))]...)
		}
		switch op {
		case "restore":
			gen++
		case "write":
			data = p["data"]
		case "edit":
			state["personal"] = p["personal"]
		}
		rev++
		state["revision"] = rev
		state["generation"] = gen
		state["data"] = data
		state["backups"] = backups
		if e := persistProfile(path, state, slot); e != nil {
			return nil, e
		}
	}
	times := make([]float64, len(backups))
	for i, v := range backups {
		times[i] = number(obj(v)["at"])
	}
	out = object{"scope": scope, "revision": rev, "generation": gen, "backups": times, "data": data}
	copyIf(out, "personal", state, "personal")
	return out, nil
}

func (g *loginGate) profileRequest(w http.ResponseWriter, r *http.Request, id sessionID) error {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "private, no-store")
	if g.user(id) == "" {
		return fail(401, "请重新登录")
	}
	if r.Method != "POST" || r.RequestURI != "/api/profile" || !sameSite(r, g.origin) || r.Header.Get("X-Kazumi") != "web" {
		return fail(403, "仅接受本站请求")
	}
	if mimeType(r.Header.Get("Content-Type")) != "application/json" {
		return fail(415, "需要 JSON")
	}
	if g.dir == "" {
		return fail(503, "未配置资料存储")
	}
	p, e := readJSON(w, r, maxProfileBytes, "资料超过 8 MB")
	if e != nil {
		return e
	}
	account := g.active(id)
	user := account.name
	if user == "" {
		return fail(401, "请重新登录")
	}
	owner := g.owner(account)
	if p["op"] == "identity" && len(p) == 1 {
		jsonReply(w, r, 200, object{"scope": profileScope(owner)}, false)
		return nil
	}
	result, e := profile(g.dir, owner, p)
	if e != nil {
		return e
	}
	if g.user(id) != user {
		return fail(401, "请重新登录")
	}
	if result["unchanged"] != true {
		result["username"] = user
		if g.store != nil {
			result["activity"] = true
		}
	}
	reply, e := encodeProfile(result)
	if e != nil {
		return e
	}
	jsonReply(w, r, 200, encodedJSON(reply), false)
	return nil
}
