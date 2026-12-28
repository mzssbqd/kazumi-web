package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
	assets "kazumi/web"
)

type danRecord struct {
	Bgm, Media, Sn, Acg int
	Album               string
	Titles              []string
}

type entry struct {
	id    int
	title string
	terms []string
}

type danIndex struct {
	bili        []entry
	biliSubject []string
	subjects    []*entry
	byID        map[int]*entry
	original    map[int]string
	media       map[int][]int
	owners      map[int]int
	gamers      map[int][]danRecord
	bySN        map[int][]danRecord
	acgCount    map[int]int
	albums      map[int]string
	stills      map[int]string
}

func normalize(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return unicode.ToLower(r)
		}
		return -1
	}, norm.NFKC.String(s))
}

func matches(e *entry, q string) bool {
	for _, s := range e.terms {
		if strings.Contains(s, q) {
			return true
		}
	}
	return false
}

func embeddedJSON(path string, value any) error {
	data, e := assets.Files.ReadFile(path)
	if e != nil {
		return e
	}
	if path == "src/data/catalog.ts" {
		// The frontend stores this catalog as a JSON literal in a typed declaration.
		_, body, found := bytes.Cut(data, []byte("export const catalog: Anime[] = "))
		if !found {
			return errors.New("片单声明格式已更改")
		}
		data = bytes.TrimSuffix(bytes.TrimSpace(body), []byte(";"))
	}
	return json.Unmarshal(data, value)
}

func loadIndex() (*danIndex, error) {
	idx := &danIndex{byID: map[int]*entry{}, original: map[int]string{}, media: map[int][]int{}, owners: map[int]int{},
		gamers: map[int][]danRecord{}, bySN: map[int][]danRecord{}, acgCount: map[int]int{}, albums: map[int]string{}}
	var catalog []struct{ ID, Title, Alias string }
	var subjects map[string]struct {
		ID       int
		Name, CN string
	}
	var media, gamers, albums []danRecord
	for path, out := range map[string]any{
		"src/data/catalog.ts": &catalog, "src/data/subjects.json": &subjects, "src/data/backgrounds.json": &idx.stills,
		"server/bilibili.json": &media, "server/gamer.json": &gamers, "server/iqiyi.json": &albums,
	} {
		if err := embeddedJSON(path, out); err != nil {
			return nil, err
		}
	}
	var shelf []danRecord
	for _, v := range catalog {
		m, ok := subjects[v.ID]
		if !ok {
			return nil, errors.New("片单缺少条目 " + v.ID)
		}
		shelf = append(shelf, danRecord{Bgm: m.ID, Titles: []string{v.Title, v.Alias + " " + m.CN, m.Name}})
		idx.original[m.ID] = m.Name
	}
	for _, records := range [][]danRecord{media, gamers, albums, shelf} {
		for _, row := range records {
			e := idx.byID[row.Bgm]
			if e == nil {
				if len(row.Titles) == 0 {
					return nil, errors.New("弹幕索引缺少标题")
				}
				e = &entry{id: row.Bgm, title: row.Titles[0]}
				idx.byID[row.Bgm] = e
				idx.subjects = append(idx.subjects, e)
			}
			for _, s := range row.Titles {
				name := normalize(s)
				if !slices.Contains(e.terms, name) {
					e.terms = append(e.terms, name)
				}
			}
		}
	}
	local := map[int]danRecord{}
	for _, s := range shelf {
		local[s.Bgm] = s
		idx.byID[s.Bgm].title = s.Titles[0]
	}
	for _, r := range media {
		idx.media[r.Bgm] = append(idx.media[r.Bgm], r.Media)
		idx.owners[r.Media]++
		row := entry{id: r.Media, title: r.Titles[0], terms: []string{}}
		for _, title := range r.Titles {
			row.terms = append(row.terms, normalize(title))
		}
		if s, ok := local[r.Bgm]; ok {
			row.title = s.Titles[0]
			row.terms = append(row.terms, normalize(row.title), normalize(s.Titles[1]))
		}
		idx.bili = append(idx.bili, row)
		idx.biliSubject = append(idx.biliSubject, strconv.Itoa(r.Bgm))
	}
	for _, r := range gamers {
		idx.gamers[r.Bgm] = append(idx.gamers[r.Bgm], r)
		idx.bySN[r.Sn] = append(idx.bySN[r.Sn], r)
		idx.acgCount[r.Acg]++
	}
	for _, r := range albums {
		idx.albums[r.Bgm] = r.Album
	}
	return idx, nil
}

type multipartEntry struct {
	bgm       int
	bv, title string
	pattern   *regexp.Regexp
	count     int
}

var multipart = []multipartEntry{
	{139408, "BV1DJdfY8Er5", "阿松", regexp.MustCompile(`^阿松 S1E(\d+)$`), 25},
	{50, "BV1wb411p7bx", "机动战士高达（1979）", regexp.MustCompile(`^(\d+)\.`), 43},
}

type anime struct {
	Source string `json:"source,omitempty"`
	ID     any    `json:"animeId"`
	Title  string `json:"animeTitle"`
}

func (d *danIndex) search(q string, all bool) object {
	word := normalize(text(q, 100))
	result := []anime{}
	if word == "" {
		return object{"animes": result}
	}
	for _, v := range multipart {
		if word == strings.ToLower(v.bv) || word == strconv.Itoa(v.bgm) || strings.Contains(normalize(v.title), word) || strings.Contains(normalize(d.original[v.bgm]), word) {
			result = append(result, anime{"", v.bv, v.title + " · " + v.bv})
		}
	}
	var hits []entry
	byMedia := map[int]int{}
	for i := range d.bili {
		e := &d.bili[i]
		if d.biliSubject[i] == word || matches(e, word) {
			if i, ok := byMedia[e.id]; ok {
				hits[i].title = e.title
			} else {
				byMedia[e.id] = len(hits)
				hits = append(hits, *e)
			}
		}
	}
	md := strings.TrimPrefix(word, "md")
	if word != md && idPattern.MatchString(md) {
		id, _ := strconv.Atoi(md)
		if i, ok := byMedia[id]; ok {
			hits[i].title = word
		} else {
			hits = append(hits, entry{id: id, title: word})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool { return units(hits[i].title) < units(hits[j].title) })
	for _, v := range hits[:min(len(hits), 40)] {
		result = append(result, anime{"", v.id, v.title + " · md" + strconv.Itoa(v.id)})
	}
	if !all {
		return object{"animes": result}
	}
	for i := range result {
		result[i].Source = "Bilibili"
		result[i].Title += " · Bilibili"
	}
	if word != md && digits.MatchString(md) {
		return object{"animes": result}
	}
	var extra []*entry
	if n := strings.TrimPrefix(word, "bgm"); idPattern.MatchString(n) {
		id, _ := strconv.Atoi(n)
		e := d.byID[id]
		if e == nil {
			e = &entry{id: id, title: "Bangumi"}
		}
		extra = append(extra, e)
	} else {
		for _, e := range d.subjects {
			if matches(e, word) {
				extra = append(extra, e)
			}
		}
	}
	sort.SliceStable(extra, func(i, j int) bool { return units(extra[i].title) < units(extra[j].title) })
	for _, e := range extra[:min(len(extra), 20)] {
		result = append(result, anime{"Animeko", e.id, e.title + " · Animeko · bgm" + strconv.Itoa(e.id)})
		if d.albums[e.id] != "" {
			result = append(result, anime{"爱奇艺", e.id, e.title + " · 爱奇艺"})
		}
		for _, g := range d.gamers[e.id] {
			result = append(result, anime{"Gamer", g.Sn, e.title + " · Gamer · sn" + strconv.Itoa(g.Sn)})
		}
	}
	length := func(s string) int { v, _, _ := strings.Cut(s, " · "); return units(v) }
	sort.SliceStable(result, func(i, j int) bool { return length(result[i].Title) < length(result[j].Title) })
	found := map[string]int{}
	out := []anime{}
	for _, v := range result {
		key := v.Source + stringify(v.ID)
		if i, ok := found[key]; ok {
			out[i] = v
		} else {
			found[key] = len(out)
			out = append(out, v)
		}
	}
	return object{"animes": out[:min(len(out), 60)]}
}
