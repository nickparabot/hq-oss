/**
 * @jest-environment node
 *
 * Where rows are listed (spec A.4, A.5, A.7): AC-C2, AC-C3 (7-day boundary), AC-C4, AC-C5, AC-C7,
 * AC-C8, AC-C15, AC-C18.
 */
import { automationsA11y, automationsByProfile, automationsMeta, automationsView, classify, homeLayout, inWindow, summarise, untitled, WINDOW_S } from './automations'
import type { HomeSession } from './model'

const NOW_MS = 1_900_000_000_000
const NOW = NOW_MS / 1000
const H = 3600

function row(id: string, source: string | undefined, agoS: number, over: Partial<HomeSession> = {}): HomeSession {
  const r: HomeSession = { id, title: `T ${id}`, preview: `P ${id}`, startedAt: NOW - agoS, lastActive: NOW - agoS, messageCount: 1, profile: 'nick', ...over }
  if (source !== undefined) r.source = source
  return r
}

const SESSIONS: HomeSession[] = [
  row('c-hq', 'hq', 1 * H),
  row('w-1', 'webhook', 2 * H, { title: 'A6 push notifications progress' }),
  row('c-tg', 'telegram', 5 * H),
  row('cr-1', 'cron', 6 * H, { title: 'Muchiround daily brief' }),
  row('k-1', 'kanban', 30 * H, { profile: 'linus' }),
  row('o-empty', '', 40 * H),
  row('o-missing', undefined, 41 * H),
  row('o-new', 'something_new', 42 * H),
  row('w-old', 'webhook', 8 * 24 * H)
]

describe('7-day window (C-7, AC-C3)', () => {
  it('exactly 7 × 24 h ago is out; a second later than that is in', () => {
    expect(inWindow(NOW - WINDOW_S, NOW_MS)).toBe(false)
    expect(inWindow(NOW - WINDOW_S + 1, NOW_MS)).toBe(true)
    const rows = classify([row('a', 'cron', WINDOW_S), row('b', 'cron', WINDOW_S - 1)], {}, [])
    expect(summarise(rows, new Map(), NOW_MS)).toMatchObject({ count: 1, total: 2, latest: { id: 'b' } })
  })
})

describe('Home layout (AC-C2, AC-C3, AC-C4, AC-C5)', () => {
  it('pinned rows (either kind), then the Automations row, then Conversations newest first', () => {
    const rows = classify(SESSIONS, {}, ['cr-1', 'c-tg'])
    const l = homeLayout({ rows, status: new Map(), query: '', nowMs: NOW_MS })
    expect(l.pinned.map((r) => r.id)).toEqual(['c-tg', 'cr-1'])
    expect(l.pinned.find((r) => r.id === 'cr-1')?.label).toBe('Cron')
    expect(l.conversations.map((r) => r.id)).toEqual(['c-hq'])
    expect(l.conversations.every((r) => r.kind === 'conversation')).toBe(true)
    expect(l.automations).toMatchObject({ count: 6, total: 7, latest: { id: 'w-1' }, waiting: 0 })
    expect(automationsMeta(l.automations!)).toBe('6 this week · Webhook: A6 push notifications progress')
  })

  it('no Automation row appears among Conversations unless pinned or continued by you', () => {
    const rows = classify(SESSIONS, { continued: new Set(['w-1']) }, [])
    const l = homeLayout({ rows, status: new Map(), query: '', nowMs: NOW_MS })
    expect(l.conversations.map((r) => r.id)).toEqual(['c-hq', 'w-1', 'c-tg'])
    expect(l.automations?.count).toBe(5)
  })

  it('AC-C4: the waiting badge counts listed Automation sessions waiting; none waiting, no badge', () => {
    const rows = classify(SESSIONS, {}, [])
    const status = new Map([
      ['w-1', 'waiting'],
      ['o-empty', 'waiting'],
      ['c-hq', 'waiting'],
      ['k-1', 'working']
    ])
    const s = homeLayout({ rows, status, query: '', nowMs: NOW_MS }).automations!
    expect(s.waiting).toBe(2)
    expect(automationsA11y(s, '2 h ago')).toBe('Automations, 6 this week, latest Webhook A6 push notifications progress, 2 h ago, 2 waiting on you')
    expect(homeLayout({ rows, status: new Map(), query: '', nowMs: NOW_MS }).automations?.waiting).toBe(0)
  })

  it('AC-C5: hidden with no Automation rows; "Nothing this week" when every one is older', () => {
    expect(homeLayout({ rows: classify([row('c', 'hq', 1)], {}, []), status: new Map(), query: '', nowMs: NOW_MS }).automations).toBeNull()
    const old = homeLayout({ rows: classify([row('c', 'hq', 1), row('w', 'webhook', 9 * 24 * H)], {}, []), status: new Map(), query: '', nowMs: NOW_MS }).automations!
    expect(old).toMatchObject({ count: 0, total: 1, latest: null })
    expect(automationsMeta(old)).toBe('Nothing this week')
    expect(automationsA11y(old, '')).toBe('Automations, Nothing this week')
  })

  it('AC-C15: search covers both kinds in two groups, ignores the window, and labels Automations', () => {
    const rows = classify(SESSIONS, {}, ['cr-1'])
    const l = homeLayout({ rows, status: new Map(), query: ' p ', nowMs: NOW_MS })
    expect(l.search?.conversations.map((r) => r.id)).toEqual(['c-hq', 'c-tg'])
    expect(l.search?.automations.map((r) => r.id)).toEqual(['w-1', 'cr-1', 'k-1', 'o-empty', 'o-missing', 'o-new', 'w-old'])
    expect(l.search?.automations.map((r) => r.label)).toEqual(['Webhook', 'Cron', 'Kanban', 'Other', 'Other', 'Other · something_new', 'Webhook'])
    expect(l.pinned).toEqual([])
    const none = homeLayout({ rows, status: new Map(), query: 'zzz', nowMs: NOW_MS })
    expect(none.search).toEqual({ conversations: [], automations: [] })
  })
})

describe('Automations screen (AC-C7, AC-C8)', () => {
  const rows = classify(SESSIONS, {}, ['k-1'])

  it('window rows, pinned first then newest; "Show older" counts the older loaded rows', () => {
    const v = automationsView({ rows, segment: 'all', showOlder: false, nowMs: NOW_MS })
    expect(v.rows.map((r) => r.id)).toEqual(['k-1', 'w-1', 'cr-1', 'o-empty', 'o-missing', 'o-new'])
    expect(v.older).toBe(1)
    const all = automationsView({ rows, segment: 'all', showOlder: true, nowMs: NOW_MS })
    expect(all.rows.map((r) => r.id)).toContain('w-old')
    expect(all.older).toBe(0)
  })

  it('kind segments with counts; a 0 segment is hidden (All never is)', () => {
    const v = automationsView({ rows, segment: 'all', showOlder: false, nowMs: NOW_MS })
    expect(v.segments).toEqual([
      { key: 'all', label: 'All', count: 6 },
      { key: 'webhook', label: 'Webhook', count: 1 },
      { key: 'cron', label: 'Cron', count: 1 },
      { key: 'kanban', label: 'Kanban', count: 1 },
      { key: 'other', label: 'Other', count: 3 }
    ])
    expect(automationsView({ rows, segment: 'other', showOlder: false, nowMs: NOW_MS }).rows.map((r) => r.id)).toEqual(['o-empty', 'o-missing', 'o-new'])
    const onlyHq = automationsView({ rows: classify([row('c', 'hq', 1)], {}, []), segment: 'cron', showOlder: false, nowMs: NOW_MS })
    expect(onlyHq.segments).toEqual([{ key: 'all', label: 'All', count: 0 }])
    expect(onlyHq.segment).toBe('all')
  })

  it('"Untitled <label> run" for an empty title', () => {
    expect(untitled('Webhook')).toBe('Untitled webhook run')
    expect(untitled('Other · foo')).toBe('Untitled other run')
    expect(untitled('')).toBe('Untitled other run')
  })

  it('per-agent counts for the face sheet, any age', () => {
    expect(Object.fromEntries(automationsByProfile(rows))).toEqual({ nick: 6, linus: 1 })
  })
})
