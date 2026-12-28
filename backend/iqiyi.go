package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const iqAPI = "https://pcw-api.iqiyi.com/"

func (a *app) iqJSON(ctx context.Context, raw string) (object, error) {
	b, err := a.danBytes(ctx, raw, "爱奇艺", 8*time.Second, MiB)
	if err != nil {
		return nil, err
	}
	var data object
	err = json.Unmarshal(b, &data)
	return data, err
}

func (a *app) iqiyi(ctx context.Context, p object) (any, error) {
	if has(p, "episode") {
		if !positive(p["episode"]) {
			return nil, bad("爱奇艺弹幕编号无效")
		}
		return a.iqComments(ctx, number(p["episode"]))
	}
	key, num := p["bgm"], p["number"]
	if key == nil {
		key = p["series"]
	}
	if num == nil {
		num = float64(1)
	}
	if !positive(key) || !positive(num) || number(num) > 100000 {
		return nil, bad("爱奇艺分集编号无效")
	}
	album := a.index.albums[int(number(key))]
	if album == "" {
		return object{"errorMessage": "暂无唯一对应的爱奇艺专辑"}, nil
	}
	page := strconv.Itoa((int(number(num)) + 49) / 50)
	return a.cache.get(ctx, "iqiyi:"+album+":"+page, 5*time.Minute, func(ctx context.Context) (any, error) {
		ctx, cancel := context.WithTimeout(ctx, 16*time.Second)
		defer cancel()
		info, e := a.iqJSON(ctx, "https://pcw-api.iq.com/api/decode/"+album+"?platformId=3&modeCode=intl&langCode=sg")
		if e != nil {
			return nil, e
		}
		if info["code"] != "0" || !positive(info["data"]) {
			return nil, fail(502, "爱奇艺专辑编号无效")
		}
		raw, e := a.iqJSON(ctx, iqAPI+"albums/album/avlistinfo?aid="+stringify(info["data"])+"&page="+page+"&size=50")
		if e != nil {
			return nil, e
		}
		data := obj(raw["data"])
		if raw["code"] != "A00000" || numeric(data["albumId"]) != info["data"] || list(data["epsodelist"]) == nil {
			return nil, fail(502, "爱奇艺分集与条目不匹配")
		}
		episodes := []object{}
		for _, v := range list(data["epsodelist"]) {
			ep := obj(v)
			if ep["contentType"] != float64(1) || ep["effective"] != true || !positive(ep["tvId"]) || !positive(ep["order"]) {
				continue
			}
			episodes = append(episodes, object{"episodeId": ep["tvId"], "number": ep["order"], "episodeTitle": episodeTitle(str(ep["name"]), str(ep["subtitle"]))})
		}
		if len(episodes) == 0 {
			return nil, fail(404, "没有对应的爱奇艺正片")
		}
		s := object{"source": "爱奇艺", "episodes": episodes, "pageSize": 50}
		if total := numeric(data["total"]); positive(total) {
			s["total"] = total
		}
		return encoded(object{"bangumi": s}, nil)
	})
}

var (
	showTime  = regexp.MustCompile(`<showTime>(\d+(?:\.\d+)?)</showTime>`)
	iqColor   = regexp.MustCompile(`(?i)<color>([\da-f]{6})</color>`)
	iqContent = regexp.MustCompile(`<content>([^<]+)</content>`)
	entities  = strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&apos;", "'")
)

func iqSegment(b []byte, limit int) ([]comment, error) {
	z, e := zlib.NewReader(bytes.NewReader(b))
	if e != nil {
		return nil, e
	}
	defer z.Close()
	data, e := limited(z, 4*MiB)
	if e != nil {
		return nil, e
	}
	if !bytes.Contains(data, []byte("<code>A00000</code>")) || !bytes.Contains(data, []byte("</danmu>")) || doctype.Match(data) {
		return nil, fail(502, "爱奇艺弹幕格式无效")
	}
	rows := strings.Split(string(data), "<bulletInfo>")[1:]
	count := min(limit, len(rows))
	out := make([]comment, 0, count)
	for i := range count {
		row := rows[i*len(rows)/count]
		tm := showTime.FindStringSubmatch(row)
		msg := iqContent.FindStringSubmatch(row)
		if tm == nil || msg == nil {
			continue
		}
		t, err := strconv.ParseFloat(tm[1], 64)
		content := text(msg[1], 300)
		if err != nil || content == "" {
			continue
		}
		color := int64(0xffffff)
		if c := iqColor.FindStringSubmatch(row); c != nil {
			color, _ = strconv.ParseInt(c[1], 16, 32)
		}
		out = append(out, comment{decimal(t) + ",1," + strconv.FormatInt(color, 10) + ",爱奇艺", strings.Clone(entities.Replace(content))})
	}
	if len(rows) > 0 && len(out) == 0 {
		return nil, fail(502, "爱奇艺未能解析弹幕")
	}
	return out, nil
}

func (a *app) iqComments(ctx context.Context, id float64) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, 16*time.Second)
	defer cancel()
	raw, e := a.iqJSON(ctx, iqAPI+"video/video/baseinfo/"+decimal(id))
	if e != nil {
		return nil, e
	}
	data := obj(raw["data"])
	if raw["code"] != "A00000" || data["tvId"] != id || !positive(data["durationSec"]) {
		return nil, fail(502, "爱奇艺分集信息无效")
	}
	if data["displayBarrage"] == false {
		return nil, fail(404, "本集未开放爱奇艺弹幕")
	}
	digits := fmt.Sprintf("%04d", int(id)%10000)
	base := "https://cmts.iqiyi.com/bullet/" + digits[:2] + "/" + digits[2:] + "/" + decimal(id) + "_300_"
	total := (int(number(data["durationSec"])) + 299) / 300
	count := min(total, 30)
	parts := make([][]comment, count)
	// Bound concurrent requests and preserve timeline order when replies race.
	var wg sync.WaitGroup
	for worker := range min(3, count) {
		wg.Go(func() {
			for i := worker; i < count && ctx.Err() == nil; i += 3 {
				b, err := a.danBytes(ctx, base+strconv.Itoa(i+1)+".z", "爱奇艺", 8*time.Second, MiB)
				if err == nil {
					parts[i], _ = iqSegment(b, 10000/count)
				}
			}
		})
	}
	wg.Wait()
	good := 0
	comments := []comment{}
	for _, part := range parts {
		if part != nil {
			good++
			comments = append(comments, part...)
		}
	}
	if good == 0 {
		return nil, fail(502, "爱奇艺弹幕分片均未能加载")
	}
	result := object{"comments": comments}
	if good < total {
		result["warning"] = fmt.Sprintf("爱奇艺弹幕仅加载了 %d/%d 个分片", good, total)
	}
	return result, nil
}
