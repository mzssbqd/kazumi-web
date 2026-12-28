package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	bgm    = "https://api.bgm.tv/v0"
	next   = "https://next.bgm.tv/p1"
	mirror = "https://api.kazumi.fyi/kazumi/v1"
)

var (
	idPattern     = regexp.MustCompile(`^[1-9]\d{0,9}$`)
	seasonPattern = regexp.MustCompile(`^(19|20)\d{2}-(01|04|07|10)$`)
	rulePattern   = regexp.MustCompile(`^[\pL0-9_. -]{1,64}$`)
)

var componentEscapes = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func component(s string) string {
	return componentEscapes.Replace(url.QueryEscape(s))
}

// The optional second connection is restricted to unsigned public Bangumi
// reads. Both attempts use the same checked DNS dialer, TLS verification and
// overall deadline. Test transports and configured proxies remain independent.
type fixedSources struct {
	http.RoundTripper
	second http.RoundTripper
	after  time.Duration
	budget chan struct{}
}

type catalogRead struct {
	*fixedSources
	search []byte
}

func (g catalogRead) RoundTrip(req *http.Request) (*http.Response, error) {
	// Clone does not duplicate a request body. Only the public subject
	// search can have one here. Reconstruct its immutable filters for the
	// backup transport so simultaneous reads never share a cursor.
	send := func(rt http.RoundTripper, second bool) (*http.Response, error) {
		r := req.Clone(req.Context())
		if second && len(g.search) > 0 {
			r.Body = io.NopCloser(bytes.NewReader(g.search))
		}
		return rt.RoundTrip(r)
	}
	// Do not retry a returned HTTP status, including rate limits. A response
	// wins as soon as its headers arrive, before consuming the body.
	type outcome struct {
		response *http.Response
		err      error
	}
	results := make(chan outcome)
	stop := make(chan struct{})
	defer close(stop)
	launch := func(rt http.RoundTripper, extra bool) {
		go func() {
			if extra {
				defer func() { <-g.budget }()
			}
			response, err := send(rt, extra)
			select {
			case results <- outcome{response, err}:
			case <-stop:
				if response != nil {
					response.Body.Close()
				}
			}
		}()
	}
	launch(g.RoundTripper, false)
	timer := time.NewTimer(g.after)
	defer timer.Stop()
	ctx := req.Context()
	remaining := 1
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case first := <-results:
		if first.err == nil || !retryable(first.err) || ctx.Err() != nil {
			return first.response, first.err
		}
		// A dropped connection consumes the same one retry as a slow one.
		return send(g.second, true)
	case <-timer.C:
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		select {
		case g.budget <- struct{}{}:
			launch(g.second, true)
			remaining++
		default:
			// Leave a slow primary in place when another request is recovering.
		}
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case result := <-results:
			remaining--
			if remaining != 0 && result.err == nil && result.response.StatusCode >= 500 {
				// The other transport is already active. Do not let a failed
				// replica displace an in-flight successful response.
				result.response.Body.Close()
				continue
			}
			if result.err == nil || remaining == 0 {
				return result.response, result.err
			}
		}
	}
}

func metadataRequest(ctx context.Context, rt http.RoundTripper, method, raw string, h http.Header, b []byte) (*http.Response, error) {
	anonymous := method == "GET" && len(b) == 0 && len(h) == 0
	if origin, ok := rt.(*fixedSources); ok && anonymous && (strings.HasPrefix(raw, bgm+"/") || strings.HasPrefix(raw, next+"/")) {
		return request(ctx, catalogRead{fixedSources: origin}, method, raw, nil, nil)
	}
	r, e := request(ctx, rt, method, raw, h, b)
	if e != nil && anonymous && ctx.Err() == nil && retryable(e) {
		return request(ctx, rt, method, raw, h, b)
	}
	return r, e
}

func remoteJSON(ctx context.Context, rt http.RoundTripper, method, raw string, h http.Header, b []byte) (any, error) {
	if rt == nil {
		return nil, fail(503, "尚未配置本机资料代理，请关闭设置中的代理或配置后重启")
	}
	ctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	r, e := metadataRequest(ctx, rt, method, raw, h, b)
	if e != nil {
		return nil, e
	}
	defer r.Body.Close()
	if !ok(r) {
		msg := r.Request.URL.Hostname() + " 返回 " + strconv.Itoa(r.StatusCode)
		if r.StatusCode == 429 {
			msg += "，请稍后重试"
		}
		return nil, fail(502, msg)
	}
	if r.StatusCode == 204 {
		return object{}, nil
	}
	body, e := limited(r.Body, 32*MiB)
	if e != nil {
		return nil, e
	}
	var result any
	e = json.Unmarshal(bytes.TrimPrefix(body, []byte("\xef\xbb\xbf")), &result)
	return result, e
}

// The metadata mirror receives only public reads and subject search filters.
// Credential-bearing requests use remoteJSON directly with the official host.
func (a *app) catalog(ctx context.Context, raw string, payload object, proxy bool) (any, error) {
	rt := a.net.remote
	if a.cloud() && !a.official {
		raw = strings.Replace(raw, "https://api.bgm.tv/", "https://api.bgmapi.com/", 1)
		raw = strings.Replace(raw, "https://next.bgm.tv/", "https://api.kazumi.fyi/", 1)
	} else if !a.cloud() && proxy {
		rt = a.net.proxy
	}
	if payload == nil {
		return remoteJSON(ctx, rt, "GET", raw, nil, nil)
	}
	b, e := encode(payload)
	if e != nil {
		return nil, e
	}
	// Subject search uses POST only to send filters. Restrict the second
	// connection to this exact read operation at the official origin. No
	// redirects, bearer tokens, proxy requests or writes enter this path.
	endpoint, _, _ := strings.Cut(raw, "?")
	if origin, ok := rt.(*fixedSources); ok && endpoint == bgm+"/search/subjects" {
		// The page can send two different spellings concurrently. Give
		// them independent HTTP/1.1 connections instead of multiplexing
		// both on one stalled HTTP/2 socket. Keep the shared retry budget.
		search := *origin
		search.RoundTripper, search.second = origin.second, origin.RoundTripper
		rt = catalogRead{fixedSources: &search, search: b}
	}
	return remoteJSON(ctx, rt, "POST", raw, http.Header{"Content-Type": {"application/json"}}, b)
}

func copyIf(dst object, name string, src object, key string) {
	if v, ok := src[key]; ok {
		dst[name] = v
	}
}

func show(s object, detail bool) object {
	rating := obj(s["rating"])
	images := obj(s["images"])
	cover := str(images["large"])
	if !detail {
		cover = first(str(images["common"]), cover)
	}
	limit := 4
	if detail {
		limit = 14
	}
	rawTags := list(s["tags"])
	if rawTags == nil {
		rawTags = list(s["metaTags"])
	}
	tags := []string{}
	for _, t := range rawTags {
		tag := first(str(t), str(obj(t)["name"]))
		if !slices.Contains([]string{"日本", "TV", "WEB", "剧场版"}, tag) {
			tags = append(tags, tag)
		}
		if len(tags) == limit {
			break
		}
	}
	eps := s["eps"]
	if !truth(eps) {
		eps = s["total_episodes"]
	}
	if !truth(eps) {
		eps = 0
	}
	result := object{
		"id": s["id"], "title": first(str(s["name_cn"]), str(s["nameCN"]), str(s["name"])),
		"original": str(s["name"]), "cover": cover, "tags": tags,
		"date": first(str(s["date"]), str(obj(s["airtime"])["date"])),
		"kind": first(str(s["platform"]), str(obj(s["platform"])["type"])), "eps": eps,
	}
	copyIf(result, "score", rating, "score")
	copyIf(result, "rank", rating, "rank")
	copyIf(result, "votes", rating, "total")
	if truth(s["rank"]) {
		result["rank"] = s["rank"]
	}
	if detail {
		copyIf(result, "summary", s, "summary")
		counts := obj(rating["count"])
		keys := make([]string, 0, len(counts))
		for k := range counts {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return numeric(keys[i]) < numeric(keys[j]) })
		values := make([]any, 0, len(keys))
		for _, key := range keys {
			values = append(values, counts[key])
		}
		if arr := list(rating["count"]); arr != nil {
			values = arr
		}
		result["counts"] = values
		for _, v := range list(s["infobox"]) {
			row := obj(v)
			if row["key"] != "别名" {
				continue
			}
			var aliases []string
			for _, name := range list(row["value"]) {
				if value := text(obj(name)["v"], 100); value != "" {
					aliases = append(aliases, value)
				}
				if len(aliases) == 20 {
					break
				}
			}
			if len(aliases) > 0 {
				result["aliases"] = aliases
			}
			break
		}
	}
	return result
}

func many(rows any, detail bool) []object {
	result := make([]object, 0, len(list(rows)))
	for _, v := range list(rows) {
		s := obj(v)
		if has(s, "subject") {
			s = obj(s["subject"])
		}
		if truth(s["id"]) && !truth(s["nsfw"]) && (!truth(s["type"]) || s["type"] == float64(2)) {
			result = append(result, show(s, detail))
		}
	}
	return result
}

func searchBody(p object) object {
	order := str(p["sort"])
	if !slices.Contains([]string{"heat", "rank", "score", "match"}, order) {
		order = "heat"
	}
	low := ">=0"
	if n := bounded(p["minRank"], 99999); n > 0 {
		low = ">=" + strconv.Itoa(n)
	} else if order == "rank" {
		low = ">0"
	}
	high := bounded(p["maxRank"], 99999)
	if high == 0 {
		high = 99999
	}
	filter := object{"type": []int{2}, "nsfw": false, "rank": []string{low, "<=" + strconv.Itoa(high)}}
	if arr := list(p["tags"]); arr != nil {
		tags := []string{}
		for _, v := range arr {
			if t := text(v, 32); t != "" {
				tags = append(tags, t)
			}
			if len(tags) == 8 {
				break
			}
		}
		filter["tag"] = tags
	}
	if year := bounded(p["year"], 2100); year != 0 {
		filter["air_date"] = []string{fmt.Sprintf(">=%d-01-01", year), fmt.Sprintf("<%d-01-01", year+1)}
	}
	if minScore, maxScore := bounded(p["minScore"], 10), bounded(p["maxScore"], 10); minScore > 0 || maxScore > 0 {
		if maxScore == 0 {
			maxScore = 10
		}
		filter["rating"] = []string{">=" + strconv.Itoa(minScore), "<=" + strconv.Itoa(maxScore)}
	}
	if truth(p["day"]) {
		filter["air_weekday"] = []int{bounded(p["day"], 7)}
	}
	return object{"keyword": text(p["q"], 100), "sort": order, "filter": filter}
}

func (a *app) metadata(ctx context.Context, action string, p object, proxy bool) (any, error) {
	limit := bounded(p["limit"], 100)
	if limit == 0 {
		limit = 24
	}
	page := fmt.Sprintf("?limit=%d&offset=%d", limit, bounded(p["offset"], 10000))
	get := func(raw string) (any, error) { return a.catalog(ctx, raw, nil, proxy) }
	id := stringify(p["id"])
	switch action {
	case "trending":
		raw := next + "/trending/subjects" + page + "&type=2"
		if truth(p["mirror"]) {
			raw = mirror + "/popular/subjects" + page
		}
		data, e := get(raw)
		if e != nil {
			return nil, e
		}
		if list(obj(data)["data"]) == nil {
			return nil, fail(502, "无法读取来源，请检查网络或更换来源")
		}
		return many(obj(data)["data"], false), nil
	case "calendar":
		raw := next + "/calendar"
		if season := stringify(p["season"]); season != "" {
			if !seasonPattern.MatchString(season) {
				return nil, bad("季度格式不正确")
			}
			date, _ := time.Parse("2006-01", season)
			raw = mirror + "/calendar/season?start=" + season + "-01&end=" + date.AddDate(0, 3, 0).Format(time.DateOnly)
		}
		data, e := get(raw)
		if e != nil {
			return nil, e
		}
		var week [7][]object
		for i := range week {
			week[i] = many(obj(data)[strconv.Itoa(i+1)], false)
		}
		return week, nil
	case "search":
		data, e := a.catalog(ctx, bgm+"/search/subjects"+page, searchBody(p), proxy)
		if e != nil {
			return nil, e
		}
		if list(obj(data)["data"]) == nil {
			return nil, fail(502, "无法读取来源，请检查网络或更换来源")
		}
		result := object{"items": many(obj(data)["data"], false)}
		copyIf(result, "total", obj(data), "total")
		return result, nil
	case "catalog", "plugin":
		file := strings.TrimSpace(str(p["name"]))
		if action == "catalog" {
			file = "index"
		}
		if !rulePattern.MatchString(file) {
			return nil, bad("规则名无效")
		}
		base := "https://raw.githubusercontent.com/Predidit/KazumiRules/main/"
		if truth(p["mirror"]) {
			base = "https://raw.gitcode.com/gh_mirrors/ka/KazumiRules/raw/main/"
		}
		return get(base + component(file) + ".json")
	case "danmaku":
		return a.signedDanmaku(ctx, p)
	case "releases":
		data, e := get("https://api.github.com/repos/Predidit/Kazumi/releases/latest")
		if e != nil {
			return nil, e
		}
		result := object{}
		copyIf(result, "version", obj(data), "tag_name")
		copyIf(result, "link", obj(data), "html_url")
		return result, nil
	}
	endpoints := map[string]string{
		"detail":             bgm + "/subjects/" + id,
		"episodes":           bgm + "/episodes" + page + "&subject_id=" + id + "&type=" + strconv.Itoa(bounded(p["type"], 6)),
		"relations":          bgm + "/subjects/" + id + "/subjects",
		"characters":         bgm + "/subjects/" + id + "/characters",
		"staff":              bgm + "/subjects/" + id + "/persons",
		"comments":           next + "/subjects/" + id + "/comments" + page,
		"episode-comments":   next + "/episodes/" + id + "/comments" + page,
		"character":          next + "/characters/" + id,
		"character-comments": next + "/characters/" + id + "/comments" + page,
	}
	raw, found := endpoints[action]
	if !found {
		return nil, fail(404, "未知接口")
	}
	if !idPattern.MatchString(id) {
		return nil, bad("作品或剧集编号无效")
	}
	data, e := get(raw)
	if e != nil {
		return nil, e
	}
	switch action {
	case "detail":
		if obj(data) == nil {
			return nil, fail(502, "无法读取来源，请检查网络或更换来源")
		}
		return show(obj(data), true), nil
	case "relations":
		if list(data) == nil {
			return nil, fail(502, "无法读取来源，请检查网络或更换来源")
		}
		results := []object{}
		for _, v := range list(data) {
			s := obj(v)
			if s["type"] == float64(2) && !truth(s["nsfw"]) {
				item := show(s, false)
				copyIf(item, "relation", s, "relation")
				results = append(results, item)
			}
		}
		return results, nil
	}
	return data, nil
}

func (a *app) signedDanmaku(ctx context.Context, p object) (any, error) {
	if !a.signed() {
		return nil, fail(503, "未配置弹弹play 凭据，可导入 XML 或 JSON 弹幕")
	}
	path, query := "/api/v2/", ""
	if truth(p["q"]) {
		path += "search/episodes"
		query = "?anime=" + component(text(p["q"], 100)) + "&v2=true"
	} else {
		id := stringify(p["episode"])
		if truth(p["bgm"]) {
			path += "bangumi/bgmtv/"
			id = stringify(p["bgm"])
		} else if truth(p["series"]) {
			path += "bangumi/"
			id = stringify(p["series"])
		} else {
			path += "comment/"
		}
		if !idPattern.MatchString(id) {
			return nil, bad("作品或剧集编号无效")
		}
		path += id
		if truth(p["episode"]) {
			query = "?withRelated=true&chConvert=" + strconv.Itoa(bounded(p["convert"], 2))
		}
	}
	stamp := strconv.FormatInt(time.Now().Unix(), 10)
	digest := sha256.Sum256([]byte(a.dandanID + stamp + path + a.dandanKey))
	h := http.Header{"X-Auth": {"1"}, "X-Appid": {a.dandanID}, "X-Timestamp": {stamp}, "X-Signature": {base64.StdEncoding.EncodeToString(digest[:])}}
	return remoteJSON(ctx, a.net.remote, "GET", "https://api.dandanplay.net"+path+query, h, nil)
}

func (a *app) bgmSync(ctx context.Context, p object) (any, error) {
	key := text(p["token"], 512)
	if key == "" {
		return nil, bad("缺少 Bangumi 个人令牌")
	}
	h := http.Header{"Authorization": {"Bearer " + key}, "Content-Type": {"application/json"}}
	if p["operation"] == "push" {
		if !positive(p["type"]) || number(p["type"]) > 5 {
			return nil, bad("无效的收藏状态")
		}
		id := stringify(p["id"])
		if !idPattern.MatchString(id) {
			return nil, bad("作品或剧集编号无效")
		}
		data := object{"type": p["type"]}
		if truth(p["rate"]) {
			data["rate"] = bounded(p["rate"], 10)
		}
		b, _ := encode(data)
		return remoteJSON(ctx, a.net.remote, "POST", bgm+"/users/-/collections/"+id, h, b)
	}
	me, e := remoteJSON(ctx, a.net.remote, "GET", bgm+"/me", h, nil)
	if e != nil {
		return nil, e
	}
	raw := bgm + "/users/" + component(str(obj(me)["username"])) + "/collections?subject_type=2&limit=50&offset=" + strconv.Itoa(bounded(p["offset"], 100000))
	data, e := remoteJSON(ctx, a.net.remote, "GET", raw, h, nil)
	if e != nil {
		return nil, e
	}
	if list(obj(data)["data"]) == nil {
		return nil, fail(502, "无法读取来源，请检查网络或更换来源")
	}
	items := []object{}
	for _, row := range list(obj(data)["data"]) {
		v := obj(row)
		s := obj(v["subject"])
		if s == nil {
			continue
		}
		item := object{"show": show(s, false), "at": nil}
		copyIf(item, "type", v, "type")
		copyIf(item, "rate", v, "rate")
		if t, e := time.Parse(time.RFC3339, str(v["updated_at"])); e == nil {
			item["at"] = t.UnixMilli()
		}
		items = append(items, item)
	}
	result := object{"items": items}
	copyIf(result, "name", obj(me), "nickname")
	copyIf(result, "total", obj(data), "total")
	return result, nil
}
