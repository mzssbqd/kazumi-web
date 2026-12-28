package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	historyName   = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,96}\.jsonl$`)
	historyExport = regexp.MustCompile(`^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$`)
	shieldName    = regexp.MustCompile(`(?i)^[a-f0-9]{32}\.json$`)
	shieldExport  = regexp.MustCompile(`^[a-f0-9]{32}\.json$`)
	strongTag     = regexp.MustCompile(`^"[!#-~]*"$`)
)

func nativeShow(b object) bool {
	if !only(b, "id", "type", "name", "nameCn", "airDate", "ratingScore", "rank", "images", "tags") ||
		!positive(b["id"]) || b["type"] != float64(2) || !isString(b["name"]) || !isString(b["nameCn"]) || !isString(b["airDate"]) {
		return false
	}
	if _, ok := b["ratingScore"].(float64); has(b, "ratingScore") && !ok {
		return false
	}
	img := obj(b["images"])
	if has(b, "rank") && !natural(b["rank"]) || !only(img, "common") || has(img, "common") && !isString(img["common"]) || list(b["tags"]) == nil {
		return false
	}
	for _, v := range list(b["tags"]) {
		if !only(obj(v), "name") || !isString(obj(v)["name"]) {
			return false
		}
	}
	return true
}

// Native exports may append a new device file only. Never allow tombstones,
// overwrites, snapshots or arbitrary paths from a remote directory listing.
func validNativeHistory(device, body string) bool {
	lines := strings.Split(strings.TrimRight(body, " \r\n\t"), "\n")
	if len(lines)%2 != 0 {
		return false
	}
	common := []string{"deviceId", "seq", "eventId", "updatedAt", "episode", "entryKind", "adapterName", "entityKey", "bangumiItem", "op"}
	progress := append(common, "road", "progressMs")
	state := append(common, "lastSrc", "lastWatchEpisodeName", "carriesWatchState")
	var prev object
	for i, line := range lines {
		var row object
		if json.Unmarshal([]byte(line), &row) != nil {
			return false
		}
		item := obj(row["bangumiItem"])
		if row["deviceId"] != device || row["seq"] != float64(i+1) || row["eventId"] != device+":"+strconv.Itoa(i+1) ||
			!natural(row["updatedAt"]) || number(row["updatedAt"]) > 8.64e15 || !positive(row["episode"]) ||
			row["entryKind"] != "online" || str(row["adapterName"]) == "" ||
			row["entityKey"] != str(row["adapterName"])+stringify(item["id"])+"::online" || !nativeShow(item) {
			return false
		}
		if i%2 == 0 {
			if row["op"] != "upsertProgress" || !only(row, progress...) || !natural(row["road"]) || !natural(row["progressMs"]) {
				return false
			}
			prev = row
		} else if row["op"] != "upsertWatchState" || row["carriesWatchState"] != true || !only(row, state...) || str(row["lastSrc"]) == "" ||
			!isString(row["lastWatchEpisodeName"]) || row["entityKey"] != prev["entityKey"] || row["episode"] != prev["episode"] || row["updatedAt"] != prev["updatedAt"] {
			return false
		}
	}
	return true
}

func validNativeShield(device, body string) bool {
	var file object
	if json.Unmarshal([]byte(body), &file) != nil || file["version"] != float64(1) || len(list(file["entries"])) == 0 {
		return false
	}
	for _, v := range list(file["entries"]) {
		row := obj(v)
		rule := str(row["rule"])
		if row["deviceId"] != device || row["deleted"] != false || row["updatedAt"] != float64(0) || rule == "" || units(rule) > 64 || strings.ContainsAny(rule, "\r\n") {
			return false
		}
	}
	return true
}

func validateNative(name, body string, history bool) error {
	if history && !historyExport.MatchString(name) || !history && !shieldExport.MatchString(name) {
		return bad("原版同步文件名无效")
	}
	if strings.TrimSpace(body) == "" {
		return bad("原版设备文件为空")
	}
	if len(body) > 8*MiB {
		return fail(413, "原版设备文件超过 8 MB")
	}
	device, _, _ := strings.Cut(name, ".")
	if history && !validNativeHistory(device, body) || !history && !validNativeShield(device, body) {
		return bad("原版设备文件内容无效")
	}
	return nil
}

func (n network) webdav(ctx context.Context, p object, private bool) (any, error) {
	u, err := publicURL(str(p["url"]))
	if err != nil {
		return nil, err
	}
	if u.Scheme != "https" || u.RawQuery != "" || u.Fragment != "" {
		return nil, bad("请填写不带查询参数的 HTTPS WebDAV 目录")
	}
	ctx, cancel := context.WithTimeout(ctx, 17*time.Second)
	defer cancel()
	base := strings.TrimSuffix(u.String(), "/") + "/"
	auth := base64.StdEncoding.EncodeToString([]byte(str(p["name"]) + ":" + str(p["password"])))
	h := http.Header{"Authorization": {"Basic " + auth}}
	op := str(p["op"])
	switch op {
	case "exportChanges", "exportShield", "changes", "shield":
		export := strings.HasPrefix(op, "export")
		history := op == "changes" || op == "exportChanges"
		file := str(p["file"])
		folder := "danmakuShield/"
		if history {
			folder = "history/changes/"
		}
		target := base + "kazumiSync/" + folder + file
		if export {
			if !private {
				return nil, fail(403, "此版本不支持原版设备导出")
			}
			body := str(p["text"])
			if e := validateNative(file, body, history); e != nil {
				return nil, e
			}
			h.Set("If-None-Match", "*")
			h.Set("Content-Type", "application/json")
			if history {
				h.Set("Content-Type", "application/x-ndjson")
			}
			res, e := n.outgoing(ctx, target, "PUT", h, []byte(body), true)
			if e != nil {
				return nil, e
			}
			defer res.Body.Close()
			switch res.StatusCode {
			case 412:
				return nil, fail(409, "原版设备文件已存在，已停止写入")
			case 404, 409:
				return nil, fail(409, "原版目录不可用，请核对 WebDAV 根目录并先在原版启用对应同步")
			}
			if !ok(res) {
				return nil, fail(502, fmt.Sprintf("原版设备文件创建失败 (%d)", res.StatusCode))
			}
			return object{"ok": true}, nil
		}
		if p["file"] != nil && !isString(p["file"]) || file != "" && (history && !historyName.MatchString(file) || !history && !shieldName.MatchString(file)) {
			return nil, bad("原版同步文件名无效")
		}
		var body []byte
		method, kind, limit := "GET", "文件", int64(8*MiB)
		if file == "" {
			method, kind, limit = "PROPFIND", "目录", 512*1024
			h.Set("Depth", "1")
			h.Set("Content-Type", "application/xml; charset=utf-8")
			body = []byte(`<?xml version="1.0" encoding="UTF-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`)
		}
		res, e := n.outgoing(ctx, target, method, h, body, true)
		if e != nil {
			return nil, e
		}
		defer res.Body.Close()
		if res.StatusCode == 404 && file == "" {
			return object{"missing": true}, nil
		}
		if !ok(res) {
			return nil, fail(502, fmt.Sprintf("原版 WebDAV %s读取失败 (%d)", kind, res.StatusCode))
		}
		b, e := limited(res.Body, limit)
		if e != nil {
			return nil, e
		}
		return object{"text": strings.TrimPrefix(string(b), "\ufeff")}, nil
	case "read", "snapshot":
		target := base + "kazumi-web-v1.json"
		if op == "snapshot" {
			target = base + "kazumiSync/history/snapshot.json"
		}
		res, e := n.outgoing(ctx, target, "GET", h, nil, true)
		if e != nil {
			return nil, e
		}
		defer res.Body.Close()
		if res.StatusCode == 404 {
			return object{"missing": true}, nil
		}
		if !ok(res) {
			return nil, fail(502, fmt.Sprintf("WebDAV 读取失败 (%d)", res.StatusCode))
		}
		b, e := limited(res.Body, 8*MiB)
		if e != nil {
			return nil, e
		}
		var data any
		if e = json.Unmarshal([]byte(strings.TrimPrefix(string(b), "\ufeff")), &data); e != nil {
			return nil, e
		}
		result := object{"data": data, "etag": nil}
		if tag := res.Header.Get("ETag"); tag != "" && (!private || strongTag.MatchString(tag)) {
			result["etag"] = tag
		}
		return result, nil
	}
	if op != "write" || !truth(p["data"]) {
		return nil, bad("无效的同步操作")
	}
	tag := str(p["etag"])
	if private && (p["newFile"] == true && p["etag"] != nil || p["newFile"] != true && !strongTag.MatchString(tag)) {
		return nil, bad("WebDAV 文件版本无效，已停止写入以免覆盖其他设备")
	}
	if tag != "" {
		h.Set("If-Match", tag)
	} else if truth(p["newFile"]) {
		h.Set("If-None-Match", "*")
	} else {
		return nil, bad("WebDAV 没有返回版本标识，已停止写入以免覆盖其他设备")
	}
	h.Set("Content-Type", "application/json")
	body, e := encode(p["data"])
	if e != nil {
		return nil, e
	}
	res, e := n.outgoing(ctx, base+"kazumi-web-v1.json", "PUT", h, body, true)
	if e != nil {
		return nil, e
	}
	defer res.Body.Close()
	if res.StatusCode == 412 {
		status := 502
		if private {
			status = 409
		}
		return nil, fail(status, "远程清单刚刚发生了变化，请重新合并")
	}
	if !ok(res) {
		return nil, fail(502, fmt.Sprintf("WebDAV 写入失败 (%d)", res.StatusCode))
	}
	return object{"ok": true}, nil
}
