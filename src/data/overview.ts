import { mainEpisodeIndex } from '../player/episode.ts'
import type { Watch } from './model.ts'
import type { Snapshot } from './sync.ts'

function episodeKey({ show, entry }: Watch) {
  const { special, episode, label } = entry
  const index = show.id > 0 ? mainEpisodeIndex(entry) : episode
  return [show.id, special?.kind ?? 0, special?.index ?? index ?? label].join(':')
}

export function overview(library: Snapshot, recentLimit = 3) {
  const latest = new Map<number, Watch>()
  const episodes = new Set<string>()
  for (const watch of Object.values(library.history)) {
    if (watch.deleted || watch.at <= library.cleared) continue
    const id = watch.show.id
    const previous = latest.get(id)
    if (!previous || previous.at < watch.at) latest.set(id, watch)

    // Count each episode once across sources, keeping specials separate from the main series.
    episodes.add(episodeKey(watch))
  }
  const items = Object.values(library.items)
  const viewed = new Set(latest.keys())
  for (const item of items) if (item.watched || item.status === '看过') viewed.add(item.show.id)
  return {
    shows: viewed.size,
    episodes: episodes.size,
    following: items.filter((item) => item.status !== '未收藏').length,
    favorites: items.filter((item) => item.favorite).length,
    recent: [...latest.values()].sort((a, b) => b.at - a.at).slice(0, recentLimit),
  }
}

// A replay on another day marks both days, but counts as one episode for the month.
export function monthOverview(dates: Map<number, Watch[]>) {
  const shows = new Set<number>()
  const episodes = new Set<string>()
  for (const entries of dates.values()) {
    for (const watch of entries) {
      shows.add(watch.show.id)
      episodes.add(episodeKey(watch))
    }
  }
  return { days: dates.size, shows: shows.size, episodes: episodes.size }
}

// A history record has the last playback time for an episode, not a session log.
export function profileContent(library: Snapshot, privateMode: boolean) {
  const items = Object.values(library.items).sort((a, b) => b.at - a.at)
  const favorites = items.filter(item => item.favorite)
  const shelves = {
    喜欢: favorites,
    在看: items.filter(item => item.status === '在看'),
    想看: items.filter(item => item.status === '想看'),
    看过: items.filter(item => item.watched || item.status === '看过'),
  }
  const counts = new Map<string, number>()
  for (const { show } of favorites.length ? favorites : shelves.在看) {
    for (const tag of new Set(show.tags)) {
      if (tag.trim() && tag.length <= 10) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  const tags = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([tag]) => tag)
  const months = new Map<number, Map<number, Watch[]>>()
  if (!privateMode) {
    const seen = new Set<string>()
    const history = Object.values(library.history).filter(w => !w.deleted && w.at > library.cleared)
    for (const watch of history.sort((a, b) => b.at - a.at)) {
      const date = new Date(watch.at)
      const month = date.getFullYear() * 12 + date.getMonth()
      const day = date.getDate()
      const key = [month, day, episodeKey(watch)].join(':')
      if (seen.has(key)) continue
      seen.add(key)
      if (!months.has(month)) months.set(month, new Map())
      const days = months.get(month)!
      if (!days.has(day)) days.set(day, [])
      days.get(day)!.push(watch)
    }
  }
  return { shelves, tags, months, notes: items.filter(item => item.note?.trim() || item.rating) }
}
