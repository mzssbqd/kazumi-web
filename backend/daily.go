package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	mazeRoot   = "https://static.tvmaze.com/uploads/images/original_untouched/"
	mazeAPI    = "https://api.tvmaze.com"
	mappingURL = "https://rhilip.github.io/BangumiExtLinker/data/anime_map.json"
)

var (
	sections        = []string{"当季焦点", "近期佳作", "经典必看", "猜你喜欢", "遗珠推荐"}
	tmdbPath        = regexp.MustCompile(`^(tv|movie)/(\d+)(?:/season/\d+)?$`)
	tmdbFile        = regexp.MustCompile(`^/[a-zA-Z0-9]+\.jpg$`)
	mazeShow        = regexp.MustCompile(`^/shows/\d+$`)
	imageID         = regexp.MustCompile(`/(\d+)\.jpg$`)
	artID           = regexp.MustCompile(`^\d{1,10}$`)
	japaneseSummary = regexp.MustCompile(`[ぁ-んァ-ヶ]`)
	summarySuffix   = regexp.MustCompile(`\n\s*\[`)
	excludedArt     = []string{"1607751", "1275376", "1007660", "549570", "1299240", "565405", "1330673", "590823", "965532", "1232123", "854076", "570210", "1090279"}
)

type artLink struct {
	Bgm  any `json:"bgm_id"`
	TVDB any `json:"tvdb_id"`
	TMDB any `json:"tmdb_id"`
}

func hd(i object) bool {
	w, h := numeric(i["width"]), numeric(i["height"])
	return w >= 1920 && h >= 1080 && math.Abs(w/h-16.0/9) < .03
}

func (a *app) maze(ctx context.Context, id string) string {
	r, e := request(ctx, a.net.remote, "GET", mazeAPI+"/lookup/shows?thetvdb="+id, nil, nil)
	if e != nil {
		return ""
	}
	defer r.Body.Close()
	var show object
	if ok(r) {
		b, e := limited(r.Body, MiB)
		if e != nil || json.Unmarshal(b, &show) != nil {
			return ""
		}
	} else {
		to, e := r.Request.URL.Parse(r.Header.Get("Location"))
		if r.StatusCode == 404 || e != nil || to.Scheme != "https" || to.Host != "api.tvmaze.com" || !mazeShow.MatchString(to.Path) {
			return ""
		}
		data, e := remoteJSON(ctx, a.net.remote, "GET", mazeAPI+to.Path, nil, nil)
		if e != nil {
			return ""
		}
		show = obj(data)
	}
	if stringify(obj(show["externals"])["thetvdb"]) != id || show["type"] != "Animation" || !artID.MatchString(stringify(show["id"])) {
		return ""
	}
	images, e := remoteJSON(ctx, a.net.remote, "GET", mazeAPI+"/shows/"+stringify(show["id"])+"/images", nil, nil)
	if e != nil {
		return ""
	}
	for _, v := range list(images) {
		img := obj(obj(obj(v)["resolutions"])["original"])
		raw := str(img["url"])
		if obj(v)["type"] != "background" || !hd(img) || !strings.HasPrefix(raw, mazeRoot) {
			continue
		}
		if m := imageID.FindStringSubmatch(raw); m != nil && slices.Contains(excludedArt, m[1]) {
			continue
		}
		return raw
	}
	return ""
}

func (a *app) artwork(ctx context.Context, link artLink) string {
	match := tmdbPath.FindStringSubmatch(str(link.TMDB))
	if match != nil && a.tmdb != "" {
		raw := "https://api.themoviedb.org/3/" + match[1] + "/" + match[2] + "/images?include_image_language=null"
		data, _ := remoteJSON(ctx, a.net.remote, "GET", raw, http.Header{"Authorization": {"Bearer " + a.tmdb}}, nil)
		best, score := "", -1.0
		for _, v := range list(obj(data)["backdrops"]) {
			img := obj(v)
			name := str(img["file_path"])
			if !hd(img) || !has(img, "iso_639_1") || img["iso_639_1"] != nil || !tmdbFile.MatchString(name) {
				continue
			}
			count := number(img["vote_count"])
			quality := number(img["vote_average"]) * count / (count + 3)
			if quality > score {
				best = name
				score = quality
			}
		}
		if best != "" {
			return "https://image.tmdb.org/t/p/original" + best
		}
	}
	movie := match != nil && match[1] == "movie"
	id, group, field := stringify(link.TVDB), "tv", "showbackground"
	if movie {
		id, group, field = match[2], "movies", "moviebackground"
	}
	if artID.MatchString(id) && a.fanart != "" {
		data, _ := remoteJSON(ctx, a.net.remote, "GET", "https://webservice.fanart.tv/v3.2/"+group+"/"+id, http.Header{"Api-Key": {a.fanart}}, nil)
		best, score := "", -1.0
		for _, v := range list(obj(data)[field]) {
			img := obj(v)
			raw := str(img["url"])
			if hd(img) && (!truth(img["lang"]) || img["lang"] == "00") && strings.HasPrefix(raw, "https://assets.fanart.tv/fanart/") {
				if likes := numeric(img["likes"]); likes > score {
					score = likes
					best = raw
				}
			}
		}
		if best != "" {
			return best
		}
	}
	if path := a.index.stills[int(numeric(link.Bgm))]; path != "" {
		return mazeRoot + path
	}
	if !movie && artID.MatchString(id) {
		return a.maze(ctx, id)
	}
	return ""
}

func dayNumber(t time.Time) int { return int((t.Unix() + 8*3600) / 86400) }
func (a *app) daily(ctx context.Context, day int, proxy bool) (any, error) {
	return a.dailyCache.get(ctx, "daily:"+strconv.Itoa(day), 24*time.Hour, func(ctx context.Context) (any, error) {
		return encoded(a.buildDaily(ctx, day, proxy))
	})
}

func (a *app) buildDaily(ctx context.Context, day int, proxy bool) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, 16*time.Second)
	defer cancel()
	date := time.Unix(int64(day)*86400, 0).UTC()
	today := date.Format(time.DateOnly)
	since := func(t time.Time) []string { return []string{">=" + t.Format(time.DateOnly), "<=" + today} }
	quarter := time.Date(date.Year(), date.Month()-(date.Month()-1)%3, 1, 0, 0, 0, 0, time.UTC)
	plans := []struct {
		sort    string
		filters object
		offset  int
	}{
		{"heat", object{"air_date": since(quarter)}, 0},
		{"score", object{"air_date": since(date.AddDate(-2, 0, 0)), "rating_count": []string{">=300"}, "rating": []string{">=7"}}, 0},
		{"rank", object{"rank": []string{">0"}, "air_date": []string{"<" + strconv.Itoa(date.Year()-2) + "-01-01"}, "rating_count": []string{">=3000"}}, 0},
		{"heat", object{}, day % 10 * 20},
		{"score", object{"rating_count": []string{">=200", "<=4000"}, "rating": []string{">=7"}}, 0},
	}
	var wg sync.WaitGroup
	var links []artLink
	wg.Go(func() {
		ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		r, e := request(ctx, a.net.remote, "GET", mappingURL, nil, nil)
		if e != nil {
			return
		}
		defer r.Body.Close()
		if !ok(r) {
			return
		}
		b, e := limited(r.Body, 32*MiB)
		if e != nil || json.Unmarshal(b, &links) != nil {
			links = nil
		}
	})
	pages := make([][]object, len(plans))
	for i, plan := range plans {
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(ctx, 6500*time.Millisecond)
			defer cancel()
			plan.filters["type"] = []int{2}
			plan.filters["nsfw"] = false
			result, e := a.catalog(ctx, bgm+"/search/subjects?limit=20&offset="+strconv.Itoa(plan.offset), object{"keyword": "", "sort": plan.sort, "filter": plan.filters}, proxy)
			if e == nil {
				pages[i] = many(obj(result)["data"], true)
			}
		})
	}
	wg.Wait()
	ids := map[int]artLink{}
	seen := map[int]bool{}
	for _, link := range links {
		ids[int(numeric(link.Bgm))] = link
	}
	limit := 1
	keys := a.tmdb != "" || a.fanart != ""
	if keys {
		limit = 3
	}
	type job struct {
		feature object
		link    artLink
	}
	var jobs []job
	out := []object{}
	for i, page := range pages {
		rows := []object{}
		for _, s := range page {
			if !positive(s["id"]) || !truth(s["title"]) || seen[int(number(s["id"]))] || str(s["date"]) == "" || str(s["date"]) > today || !truth(s["summary"]) || japaneseSummary.MatchString(cut(str(s["summary"]), 60)) {
				continue
			}
			rows = append(rows, s)
		}
		count := 0
		for j := range rows {
			s := rows[(j+day*3)%len(rows)]
			id := int(number(s["id"]))
			if seen[id] {
				continue
			}
			summary := text(summarySuffix.Split(str(s["summary"]), 2)[0], 160)
			if summary == "" {
				continue
			}
			delete(s, "counts")
			delete(s, "aliases")
			s["summary"] = summary
			feature := object{"show": s, "section": sections[i]}
			link := ids[id]
			if path := a.index.stills[id]; path != "" {
				feature["image"] = mazeRoot + path
				out = append(out, feature)
			} else if count < limit && (artID.MatchString(stringify(link.TVDB)) || keys && truth(link.TMDB)) {
				jobs = append(jobs, job{feature, link})
				count++
			} else {
				continue
			}
			seen[id] = true
		}
	}
	for start := 0; start < len(jobs) && ctx.Err() == nil; start += 3 {
		batch := jobs[start:min(len(jobs), start+3)]
		for _, job := range batch {
			wg.Go(func() {
				ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
				defer cancel()
				if img := a.artwork(ctx, job.link); img != "" {
					job.feature["image"] = img
				}
			})
		}
		wg.Wait()
		for _, job := range batch {
			if job.feature["image"] != nil {
				out = append(out, job.feature)
			}
		}
	}
	if len(out) == 0 {
		return nil, errors.New("没有可用的每日横图")
	}
	return out, nil
}
