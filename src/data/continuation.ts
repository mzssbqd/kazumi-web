import type { Show } from './model.ts'

export type Release = Pick<Show, 'id' | 'title' | 'date'>
type Entry = { show: Release; season: number; format?: string }
export type FollowUp = {
  anchor: Release
  next: Release[]
  related: Release[]
  previous: boolean
}

export function release({ id, title, date }: Release): Release {
  return { id, title, date }
}

// A direct sequel link or consecutive explicit season numbers establish a
// sequel. Chronology alone only establishes another release in the series.
export function continuation(anchor: Release, rows: Entry[], linked: Release[] = []): FollowUp {
  const main = rows.filter(e => !e.format)
  const source = main.find(e => e.show.id === anchor.id)
  const next = linked.length ? linked : source?.season
    ? main.filter(e => e.season === source.season + 1).map(e => e.show) : []
  const others = main.filter(e => e.show.id !== anchor.id && !(source?.season && e.season === source.season))
  const related = others.filter(e => {
    if (source?.season && e.season) return e.season > source.season
    return !anchor.date || !e.show.date || e.show.date > anchor.date
  })
  return {
    anchor: release(anchor),
    next: next.slice(0, 3).map(release),
    related: related.slice(0, 4).map(e => release(e.show)),
    previous: others.length > related.length,
  }
}

export function continuationReply({ anchor, next, related, previous }: FollowUp, day: string) {
  const names = (rows: Release[]) => rows.map(s => '《' + s.title + '》').join('、')
  if (next.length) {
    if (next.every(s => !s.date)) return '有，' + names(next) + '已经有条目了，不过还没查到确定的开播日期。'
    const dated = next.map(s => '《' + s.title + '》' + (!s.date ? '开播日期待定'
      : s.date <= day ? '于 ' + s.date + ' 开播' : '预计于 ' + s.date + ' 开播'))
    return '有。' + dated.join('，') + '。'
  }
  if (related.length) return '这个系列还收录了' + names(related) + '。这些是相关篇章，暂时无法确认哪部算下一季。'
  if (previous) return '这个系列已有多部作品。' + names([anchor]) + '之后的续作暂时还没查到。'
  return '目前查到的资料还不足以确认' + names([anchor]) + '是否有下一季。'
}

// The ordinary search can finish later than the AI worker. Reconcile only
// the same public subject, preserving a confirmed sequel over weaker evidence.
export function withTimeline(facts: FollowUp, rows: Entry[]) {
  const start = rows.find(e => !e.format && e.show.id === facts.anchor.id)
  if (!start) return facts
  if (facts.next.length) {
    const next = facts.next.map(s => {
      const fromPage = rows.find(e => !e.format && e.show.id === s.id)?.show
      return fromPage?.date ? release(fromPage) : s
    })
    return { ...facts, next }
  }
  const page = continuation(start.show, rows)
  return page.next.length || page.related.length || (!facts.related.length && page.previous) ? page : facts
}
