package main

import (
	"bytes"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

var (
	controls     = regexp.MustCompile(`[\x00-\x1f\x7f]`)
	avatarJPEG   = regexp.MustCompile(`^data:image/jpeg;base64,/9j/[A-Za-z0-9+/]+={0,2}$`)
	privateParam = regexp.MustCompile(`(?i)^(?:access_token|token|password|passwd|key|api_key|auth|authorization|signature|sign|session|cookie)$`)
)

func validPersonal(value any) bool {
	p := obj(value)
	line := func(v any, limit int) bool {
		s := str(v)
		return isString(v) && units(s) <= limit && strings.TrimSpace(s) == s && !controls.MatchString(s)
	}
	if len(p) != 3 || !line(p["nickname"], 24) || !line(p["bio"], 120) {
		return false
	}
	avatar := str(p["avatar"])
	return slices.Contains([]string{"cat", "rabbit", "bird", "ghost", "orbit", "fish"}, avatar) || len(avatar) <= 64*1024 && avatarJPEG.MatchString(avatar)
}

func validTime(v any) bool { t, ok := v.(float64); return ok && t >= 0 && t <= 8.64e15 }
func safeSource(s string) bool {
	// Account files can be exported. Reject embedded credentials and signed links.
	u, e := url.Parse(strings.ReplaceAll(strings.TrimSpace(s), `\`, "/"))
	if e != nil || u.User != nil || u.Fragment != "" {
		return false
	}
	for field := range strings.SplitSeq(u.RawQuery, "&") {
		name, _, _ := strings.Cut(field, "=")
		key, e := url.QueryUnescape(name)
		if e != nil || privateParam.MatchString(key) {
			return false
		}
	}
	return true
}

func validShow(s object) bool {
	if !only(s, "id", "title", "original", "cover", "tags", "date", "kind", "eps", "score", "rank") ||
		!integer(s["id"]) || !natural(s["eps"]) || list(s["tags"]) == nil ||
		has(s, "score") && (!validTime(s["score"]) || number(s["score"]) > 10) ||
		has(s, "rank") && !validTime(s["rank"]) {
		return false
	}
	for _, key := range []string{"title", "original", "cover", "date", "kind"} {
		if !isString(s[key]) {
			return false
		}
	}
	for _, v := range list(s["tags"]) {
		if !isString(v) {
			return false
		}
	}
	cover := str(s["cover"])
	return cover == "" || (strings.HasPrefix(cover, "https://lain.bgm.tv/") || strings.HasPrefix(cover, "https://cdn.bgm.tv/")) && safeSource(cover)
}

func validItem(id string, item object) bool {
	show := obj(item["show"])
	return only(item, "show", "status", "favorite", "watched", "rating", "note", "at") && validShow(show) && stringify(show["id"]) == id &&
		validTime(item["at"]) && slices.Contains([]string{"未收藏", "想看", "看过", "在看", "搁置", "抛弃"}, str(item["status"])) &&
		isBool(item["favorite"]) && isBool(item["watched"]) && (!has(item, "note") || isString(item["note"])) &&
		(!has(item, "rating") || natural(item["rating"]) && number(item["rating"]) <= 10)
}

func validHistory(key string, h object) bool {
	show := obj(h["show"])
	entry := obj(h["entry"])
	if !only(h, "show", "entry", "seconds", "duration", "complete", "at", "deleted") || !validShow(show) ||
		!only(entry, "special", "rule", "source", "title", "road", "episode", "label") ||
		!natural(entry["road"]) || !natural(entry["episode"]) || !isBool(h["complete"]) ||
		has(h, "deleted") && !isBool(h["deleted"]) || !validTime(h["at"]) || !validTime(h["seconds"]) || !validTime(h["duration"]) {
		return false
	}
	for _, field := range []string{"label", "source", "rule", "title"} {
		if !isString(entry[field]) {
			return false
		}
	}
	if !safeSource(str(entry["source"])) {
		return false
	}
	if has(entry, "special") {
		s := obj(entry["special"])
		if !only(s, "kind", "index", "id") || !positive(s["kind"]) || number(s["kind"]) > 6 || !natural(s["index"]) ||
			has(s, "id") && !integer(s["id"]) {
			return false
		}
	}
	// Match the frontend's JSON.stringify([id, rule, source, road, episode]).
	expected, e := encode([]any{show["id"], entry["rule"], entry["source"], entry["road"], entry["episode"]})
	if strings.ContainsAny(key, "\u2028\u2029") {
		expected = bytes.ReplaceAll(expected, []byte(`\u2028`), []byte("\u2028"))
		expected = bytes.ReplaceAll(expected, []byte(`\u2029`), []byte("\u2029"))
	}
	return e == nil && key == string(expected)
}

func snapshotOK(v any) bool {
	s := obj(v)
	if !only(s, "schema", "items", "history", "cleared", "shield") || s["schema"] != float64(1) || obj(s["items"]) == nil || obj(s["history"]) == nil || !validTime(s["cleared"]) {
		return false
	}
	if has(s, "shield") {
		shield := obj(s["shield"])
		if !only(shield, "text", "at") || !isString(shield["text"]) || !validTime(shield["at"]) {
			return false
		}
	}
	for key, item := range obj(s["items"]) {
		if !validItem(key, obj(item)) {
			return false
		}
	}
	for key, row := range obj(s["history"]) {
		if !validHistory(key, obj(row)) {
			return false
		}
	}
	return true
}
