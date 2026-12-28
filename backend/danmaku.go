package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const gamerAPI = "https://api.gamer.com.tw/anime/v1/"

var (
	digits  = regexp.MustCompile(`^\d+$`)
	doctype = regexp.MustCompile(`(?i)<!DOCTYPE`)
)

type comment struct {
	Params string `json:"p"`
	Text   string `json:"m"`
}

func danID(v any) bool { return positive(v) && number(v) <= 9999999999 }
func series(source string, episodes []object) object {
	return object{"bangumi": object{"source": source, "episodes": episodes}}
}

func episodeTitle(name, sub string) string {
	if name != "" && sub != "" {
		return name + " · " + sub
	}
	return first(name, sub)
}

func (a *app) danJSON(ctx context.Context, raw string) (object, error) {
	data, e := remoteJSON(ctx, a.net.remote, "GET", raw, nil, nil)
	return obj(data), e
}

// Share only overlapping requests for an identical public episode. The next
// refresh always contacts the provider. A viewer leaving early must not stop
// other viewers, but the last disconnect cancels the upstream transfer.
type episodeFeeds struct {
	mu     sync.Mutex
	active map[[32]byte]*episodeFetch
}

type episodeFetch struct {
	done    chan struct{}
	waiters int
	cancel  context.CancelFunc
	body    *episodeBody
	err     error
}

type episodeBody struct {
	data []byte
	gzip func() []byte
}

func (a *app) publicEpisode(ctx context.Context, key [32]byte, p object) (any, error) {
	group := &a.feeds
	group.mu.Lock()
	f := group.active[key]
	if f == nil {
		if group.active == nil {
			group.active = make(map[[32]byte]*episodeFetch)
		}
		// Each provider sets its own deadline. Do not tie it to the first
		// request's lifetime once multiple clients can share the transfer.
		upstream, cancel := context.WithCancel(context.WithoutCancel(ctx))
		f = &episodeFetch{done: make(chan struct{}), cancel: cancel}
		group.active[key] = f
		go func() {
			defer cancel()
			value, err := a.publicDanmaku(upstream, p)
			if err == nil {
				var data []byte
				data, err = encode(value)
				f.body = &episodeBody{data: data, gzip: sync.OnceValue(func() []byte { return gzipJSON(data) })}
			}
			f.err = err
			group.mu.Lock()
			if group.active[key] == f {
				delete(group.active, key)
			}
			close(f.done)
			group.mu.Unlock()
		}()
	}
	f.waiters++
	group.mu.Unlock()
	select {
	case <-f.done:
		return f.body, f.err
	case <-ctx.Done():
		group.mu.Lock()
		f.waiters--
		if f.waiters == 0 && group.active[key] == f {
			delete(group.active, key)
			f.cancel()
		}
		group.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (a *app) publicDanmaku(ctx context.Context, p object) (any, error) {
	source := str(p["source"])
	if isString(p["q"]) && p["aggregate"] == true {
		return a.index.search(str(p["q"]), true), nil
	}
	if !truth(p["source"]) || source == "Bilibili" {
		return a.bilibili(ctx, p)
	}
	if source == "爱奇艺" {
		return a.iqiyi(ctx, p)
	}
	if source != "Gamer" && source != "Animeko" {
		return nil, bad("未知的弹幕来源")
	}
	if has(p, "episode") {
		if !danID(p["episode"]) {
			return nil, bad("弹幕编号无效")
		}
		return a.feed(ctx, source, stringify(p["episode"]))
	}
	if source == "Gamer" {
		return a.gamer(ctx, p)
	}
	key, num := p["bgm"], p["number"]
	if key == nil {
		key = p["series"]
	}
	if num == nil {
		num = float64(1)
	}
	if !danID(key) || !danID(num) {
		return nil, bad("弹幕编号无效")
	}
	return a.animeko(ctx, number(key), int(number(num)), has(p, "bgm"))
}

// Each input belongs to one request. Trim sender metadata in place after
// the first four nonempty fields (time, mode, size, color). Preserve malformed
// attributes exactly as the source parser does.
func stripBiliSenders(data []byte) []byte {
	const prefix = `<d p="`
	start, read, written := 0, 0, 0
	for {
		i := bytes.Index(data[start:], []byte(prefix))
		if i < 0 {
			break
		}
		start += i + len(prefix)
		end := bytes.IndexByte(data[start:], '"')
		if end < 0 {
			break
		}
		end += start
		field := start
		for n := 0; n < 4; n++ {
			comma := bytes.IndexByte(data[field:end], ',')
			if comma <= 0 {
				break
			}
			if n == 3 {
				written += copy(data[written:], data[read:field+comma])
				read = end
			}
			field += comma + 1
		}
		// A malformed value may end with another opening prefix.
		start = max(start, end-len(prefix)+1)
		if read == end {
			start = end + 1
		}
	}
	if read == 0 {
		return data
	}
	return data[:written+copy(data[written:], data[read:])]
}

func (a *app) bilibili(ctx context.Context, p object) (any, error) {
	if isString(p["q"]) {
		return a.index.search(str(p["q"]), false), nil
	}
	if has(p, "episode") {
		if !positive(p["episode"]) {
			return nil, bad("弹幕编号无效")
		}
		cid := stringify(p["episode"])
		b, e := a.danBytes(ctx, "https://comment.bilibili.com/"+cid+".xml", "Bilibili 弹幕", 14*time.Second, 3*MiB)
		if e != nil {
			return nil, e
		}
		if !bytes.Contains(b, []byte("<chatid>"+cid+"</chatid>")) || bytes.Contains(b, []byte("<!")) && doctype.Match(b) {
			return nil, fail(502, "Bilibili 未返回对应分集的弹幕")
		}
		return object{"xml": string(stripBiliSenders(b))}, nil
	}
	for _, v := range multipart {
		if p["bgm"] == float64(v.bgm) || p["series"] == v.bv {
			return a.cache.get(ctx, "bili:parts:"+v.bv, 5*time.Minute, func(ctx context.Context) (any, error) {
				raw, e := a.danJSON(ctx, "https://api.bilibili.com/x/web-interface/view?bvid="+v.bv)
				if e != nil {
					return nil, e
				}
				data := obj(raw["data"])
				if raw["code"] != float64(0) || data["bvid"] != v.bv || !strings.Contains(str(data["title"]), v.title) || list(data["pages"]) == nil {
					return nil, fail(502, "Bilibili 分集索引不匹配")
				}
				episodes := []object{}
				for _, row := range list(data["pages"]) {
					part := obj(row)
					m := v.pattern.FindStringSubmatch(str(part["part"]))
					if m == nil || !positive(part["cid"]) {
						continue
					}
					n, _ := strconv.Atoi(m[1])
					if n < 1 || n > v.count {
						continue
					}
					episodes = append(episodes, object{"number": n, "episodeId": part["cid"], "episodeTitle": part["part"]})
				}
				if len(episodes) == 0 {
					return nil, fail(404, "没有可匹配的正片分集")
				}
				return encoded(series("Bilibili", episodes), nil)
			})
		}
	}
	media := int(number(p["series"]))
	if has(p, "bgm") {
		if !positive(p["bgm"]) {
			return nil, bad("弹幕编号无效")
		}
		rows := a.index.media[int(number(p["bgm"]))]
		if len(rows) == 0 {
			return object{"errorMessage": "暂无对应的 Bilibili 条目，可手动搜索片名或输入 md 号。"}, nil
		}
		media = rows[0]
		if len(rows) != 1 || a.index.owners[media] != 1 {
			return object{"errorMessage": "这部作品有多个对应条目，请手动选择作品和集数。"}, nil
		}
	} else if !positive(p["series"]) {
		return nil, bad("弹幕编号无效")
	}
	return a.cache.get(ctx, "bili:season:"+strconv.Itoa(media), 5*time.Minute, func(ctx context.Context) (any, error) {
		const base = "https://api.bilibili.com/pgc/"
		info, e := a.danJSON(ctx, base+"review/user?media_id="+strconv.Itoa(media))
		if e != nil {
			return nil, e
		}
		id := obj(obj(info["result"])["media"])["season_id"]
		if info["code"] != float64(0) || !positive(id) {
			return nil, fail(502, "Bilibili 暂未提供这部作品的分集信息")
		}
		raw, e := a.danJSON(ctx, base+"view/web/season?season_id="+stringify(id))
		if e != nil {
			return nil, e
		}
		data := obj(raw["result"])
		if raw["code"] != float64(0) || data["media_id"] != float64(media) || data["season_id"] != id || list(data["episodes"]) == nil {
			return nil, fail(502, "Bilibili 分集信息不匹配，请手动选择其他作品")
		}
		episodes := []object{}
		for _, row := range list(data["episodes"]) {
			ep := obj(row)
			if ep["section_type"] != float64(0) || !positive(ep["cid"]) {
				continue
			}
			title := strings.TrimSpace(stringify(ep["title"]))
			result := object{"episodeId": ep["cid"]}
			if digits.MatchString(title) {
				result["number"] = numeric(title)
				title = "第 " + title + " 集"
			} else if slices.Contains([]string{"原版", "正片", "全片", "原声版"}, title) {
				result["number"] = 1
			}
			if v := number(ep["duration"]); v > 0 {
				result["seconds"] = v / 1000
			}
			result["episodeTitle"] = episodeTitle(title, str(ep["long_title"]))
			episodes = append(episodes, result)
		}
		if len(episodes) == 0 {
			return nil, fail(404, "这部作品暂无可匹配的 Bilibili 正片")
		}
		return encoded(series("Bilibili", episodes), nil)
	})
}

func (a *app) animeko(ctx context.Context, id float64, num int, auto bool) (any, error) {
	page := func(start int) (object, error) {
		key := fmt.Sprintf("animeko:%s:%d", decimal(id), start)
		v, e := a.cache.get(ctx, key, 5*time.Minute, func(ctx context.Context) (any, error) {
			raw, e := a.danJSON(ctx, bgm+"/episodes?subject_id="+decimal(id)+"&type=0&limit=100&offset="+strconv.Itoa(start))
			if e != nil {
				return nil, e
			}
			if list(raw["data"]) == nil || !integer(raw["total"]) {
				return nil, fail(502, "Bangumi 分集信息无效")
			}
			episodes := []object{}
			for _, row := range list(raw["data"]) {
				ep := obj(row)
				if _, ok := ep["sort"].(float64); !ok || ep["subject_id"] != id || ep["type"] != float64(0) || !positive(ep["id"]) {
					continue
				}
				result := object{"episodeId": ep["id"], "number": ep["sort"]}
				copyIf(result, "seconds", ep, "duration_seconds")
				title := "第 " + stringify(ep["sort"]) + " 集"
				if positive(ep["ep"]) {
					result["seasonNumber"] = ep["ep"]
					if ep["ep"] != ep["sort"] {
						title = "第 " + stringify(ep["ep"]) + " 集（总" + title + "）"
					}
				}
				result["episodeTitle"] = episodeTitle(title, first(str(ep["name_cn"]), str(ep["name"])))
				episodes = append(episodes, result)
			}
			return object{"source": "Animeko", "episodes": episodes, "total": raw["total"], "pageSize": 100}, nil
		})
		return obj(v), e
	}
	start := (num - 1) / 100 * 100
	data, e := page(start)
	if e != nil {
		return nil, e
	}
	if auto && start > 0 && len(data["episodes"].([]object)) == 0 && number(data["total"]) > 0 && float64(start) >= number(data["total"]) {
		data, e = page(0)
		if e != nil {
			return nil, e
		}
	}
	if len(data["episodes"].([]object)) == 0 {
		return nil, fail(404, "没有对应的 Bangumi 正片")
	}
	return object{"bangumi": data}, nil
}

func (a *app) gamer(ctx context.Context, p object) (any, error) {
	auto := has(p, "bgm")
	key := p["series"]
	if auto {
		key = p["bgm"]
	}
	if !danID(key) {
		return nil, bad("弹幕编号无效")
	}
	id := int(number(key))
	rows := a.index.bySN[id]
	if auto {
		rows = a.index.gamers[id]
	}
	if len(rows) == 0 {
		return object{"errorMessage": "暂无动画疯条目"}, nil
	}
	v := rows[0]
	if auto && (len(rows) != 1 || len(a.index.bySN[v.Sn]) != 1 || a.index.acgCount[v.Acg] != 1) {
		return object{"errorMessage": "动画疯合并了多个季度，请手动选集"}, nil
	}
	return a.cache.get(ctx, "gamer:"+strconv.Itoa(v.Sn), 5*time.Minute, func(ctx context.Context) (any, error) {
		raw, e := a.danJSON(ctx, gamerAPI+"video.php?videoSn="+strconv.Itoa(v.Sn))
		if e != nil {
			return nil, e
		}
		data := obj(raw["data"])
		anime := obj(data["anime"])
		main := list(obj(anime["episodes"])["0"])
		if arr := list(anime["episodes"]); len(arr) > 0 {
			main = list(arr[0])
		}
		if anime["acgSn"] != float64(v.Acg) || obj(data["video"])["videoSn"] != float64(v.Sn) || main == nil {
			return nil, fail(502, "动画疯分集与条目不匹配")
		}
		episodes := []object{}
		for _, row := range main {
			ep := obj(row)
			n := stringify(ep["episode"])
			if !positive(ep["videoSn"]) || !idPattern.MatchString(n) {
				continue
			}
			episodes = append(episodes, object{"number": numeric(n), "episodeId": ep["videoSn"], "episodeTitle": "第 " + n + " 集"})
		}
		if len(episodes) == 0 {
			return nil, fail(404, "没有对应的动画疯正片")
		}
		return encoded(series("Gamer", episodes), nil)
	})
}

func (a *app) danBytes(ctx context.Context, raw, name string, timeout time.Duration, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	r, e := request(ctx, a.net.remote, "GET", raw, nil, nil)
	if e != nil {
		return nil, e
	}
	defer r.Body.Close()
	if !ok(r) {
		return nil, fail(502, fmt.Sprintf("%s请求失败（%d）", name, r.StatusCode))
	}
	// Content-Length is a capacity hint only. Check the actual decoded size
	// independently, including chunked transfers and compressed responses.
	if n := r.ContentLength; n >= 4096 && n <= min(limit, 512*1024) && r.Header.Get("Content-Encoding") == "" {
		var out bytes.Buffer
		out.Grow(int(n) + bytes.MinRead)
		read, err := out.ReadFrom(io.LimitReader(r.Body, limit+1))
		if read > limit {
			return nil, fail(413, "响应内容过大")
		}
		return out.Bytes(), err
	}
	return limited(r.Body, limit)
}

func (a *app) feed(ctx context.Context, source, id string) (any, error) {
	gamer := source == "Gamer"
	raw := "https://api.animeko.org/v1/danmaku/" + id
	if gamer {
		raw = gamerAPI + "danmu.php?geo=TW%2CHK&videoSn=" + id
	}
	b, e := a.danBytes(ctx, raw, source+" 弹幕", 12*time.Second, 4*MiB)
	if e != nil {
		return nil, e
	}
	return decodeFeed(b, source)
}

// Only decode fields needed by the player. Sender identifiers and unrelated
// attributes never enter the result or an intermediate map per comment.
type gamerLine struct {
	Text     string `json:"text"`
	Time     any    `json:"time"`
	Position any    `json:"position"`
	Color    any    `json:"color"`
}

type animekoLine struct {
	Info struct {
		Text     string `json:"text"`
		PlayTime any    `json:"playTime"`
		Location string `json:"location"`
		Color    any    `json:"color"`
	} `json:"danmakuInfo"`
}

func decodeFeed(data []byte, source string) (any, error) {
	gamer := source == "Gamer"
	var comments []comment
	count := -1
	begin := func(n int) {
		count = n
		comments = make([]comment, 0, n)
	}
	add := func(content string, rawTime, placement, color any) {
		t, ok := rawTime.(float64)
		if !ok || t < 0 {
			return
		}
		msg := cut(strings.TrimSpace(content), 300)
		if msg == "" {
			return
		}
		mode := byte('1')
		if gamer {
			t /= 10
			switch placement {
			case float64(1), "1":
				mode = '5'
			case float64(2), "2":
				mode = '4'
			}
		} else {
			t /= 1000
			switch placement {
			case "TOP":
				mode = '5'
			case "BOTTOM":
				mode = '4'
			}
		}
		rgb := uint64(0xffffff)
		if c := str(color); gamer && len(c) == 7 && c[0] == '#' {
			if n, err := strconv.ParseUint(c[1:], 16, 24); err == nil {
				rgb = n
			}
		} else if integer(color) {
			rgb = uint64(int64(number(color))) & 0xffffff
		}
		var scratch [64]byte
		p := strconv.AppendFloat(scratch[:0], max(t, 0), 'f', -1, 64)
		p = append(p, ',', mode, ',')
		p = strconv.AppendUint(p, rgb, 10)
		p = append(p, ',')
		p = append(p, source...)
		comments = append(comments, comment{string(p), msg})
	}
	var err error
	if gamer {
		var reply struct {
			Data struct {
				Rows []gamerLine `json:"danmu"`
			} `json:"data"`
		}
		if err = json.Unmarshal(data, &reply); err == nil && reply.Data.Rows != nil {
			begin(len(reply.Data.Rows))
			for _, v := range reply.Data.Rows {
				add(v.Text, v.Time, v.Position, v.Color)
			}
		}
	} else {
		var reply struct {
			Rows []animekoLine `json:"danmakuList"`
		}
		if err = json.Unmarshal(data, &reply); err == nil && reply.Rows != nil {
			begin(len(reply.Rows))
			for _, v := range reply.Rows {
				add(v.Info.Text, v.Info.PlayTime, v.Info.Location, v.Info.Color)
			}
		}
	}
	if err != nil {
		// A malformed row must not discard valid neighbours. Use the
		// tolerant representation only on a type mismatch.
		if _, ok := err.(*json.UnmarshalTypeError); !ok {
			return nil, err
		}
		var raw any
		if e := json.Unmarshal(data, &raw); e != nil {
			return nil, e
		}
		rows := list(obj(raw)["danmakuList"])
		if gamer {
			rows = list(obj(obj(raw)["data"])["danmu"])
		}
		if rows != nil {
			begin(len(rows))
			for _, row := range rows {
				if gamer {
					v := obj(row)
					add(str(v["text"]), v["time"], v["position"], v["color"])
				} else {
					v := obj(obj(row)["danmakuInfo"])
					add(str(v["text"]), v["playTime"], v["location"], v["color"])
				}
			}
		}
	}
	if count < 0 {
		return nil, fail(502, source+" 弹幕格式无效")
	}
	if count > 0 && len(comments) == 0 {
		return nil, fail(502, source+" 未能解析弹幕")
	}
	return object{"comments": comments}, nil
}
