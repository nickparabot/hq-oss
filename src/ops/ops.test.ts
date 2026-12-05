import { randomBytes } from 'node:crypto'

import { opsFeatures, opsVisible, probe, EMPTY_HEALTH } from '../backends/registry'
import { ContentCache, MemoryBlobs } from '../storage/vault'
import { BODY_SLACK, BriefBook, KEEP_BODIES, chipKind, decisionLabels, decisionRefOf, decisionRefs, linkDecisions, parseBrief, parseBriefList, resolveChip } from './briefs'
import { deployTone, parseDeploys, parsePrs, reviewLabel } from './integrations'

const ID1 = 'brf_aaaaaaaaaaaaaaaa1'
const ID2 = 'brf_bbbbbbbbbbbbbbbb2'

function cache() {
  const secrets = new Map<string, string>()
  const store = {
    getItemAsync: async (k: string) => secrets.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void secrets.set(k, v)
  }
  const blobs = new MemoryBlobs()
  return { blobs, cache: new ContentCache({ secrets: store, blobs, random: (n) => new Uint8Array(randomBytes(n)) }) }
}

const summary = (id: string, t: number, extra: Record<string, unknown> = {}) => ({ id, kind: 'daily', title: `Brief ${id}`, profile: 'nick', created_at: t, bytes: 10, decisions: 1, ...extra })

describe('briefs parsing (AC-53, AC-54)', () => {
  it('keeps valid summaries, newest first, drops bad ids and control characters', () => {
    const list = parseBriefList({ briefs: [summary(ID1, 100), summary('nope', 300), summary(ID2, 200, { title: 'A\u202eB\nC', kind: 'weekly' })], count: 7 })
    expect(list?.count).toBe(7)
    expect(list?.briefs.map((b) => b.id)).toEqual([ID2, ID1])
    expect(list?.briefs[0]).toMatchObject({ title: 'AB C', kind: 'weekly' })
  })

  it('refuses a body for another id', () => {
    expect(parseBrief({ ...summary(ID1, 1), body: '# hi' }, ID2)).toBeNull()
    expect(parseBrief({ ...summary(ID1, 1), body: '# hi' }, ID1)?.body).toBe('# hi')
  })
})

describe('decision chips (AC-55)', () => {
  it('finds refs and links bare ones, leaving existing links alone', () => {
    const body = 'Pick: hq-decision:task:muchiround:t_1 and [this](hq-decision:event:e1e1e1e1) hq-decision:task:muchiround:t_1'
    expect(decisionRefs(body)).toEqual(['task:muchiround:t_1', 'event:e1e1e1e1'])
    const linked = linkDecisions(body)
    expect(linked).toContain('[Decision task:muchiround:t_1](hq-decision:task:muchiround:t_1)')
    expect(linked).toContain('[this](hq-decision:event:e1e1e1e1)')
    expect(decisionRefOf('hq-decision:task:b:t')).toBe('task:b:t')
    expect(decisionRefOf('https://x')).toBeNull()
    expect(decisionRefOf('hq-decision:../../x')).toBeNull()
  })

  it('routes open items to the inbox flow and says when they are gone or unknown', () => {
    const open = [
      { itemRef: 'task:muchiround:t_1', eventId: null, target: { type: 'task', board: 'muchiround', taskId: 't_1' }, kind: 'needs_input' as const, tier: 'T0' as const, title: 'Ship\u202e it\nsecond line' },
      { itemRef: 'event:e1e1e1e1e1', eventId: 'e1e1e1e1e1', target: { type: 'session', sessionId: 's1' }, kind: 'sudo' as const, tier: 'T0' as const }
    ]
    const card = { state: 'open', route: '/decision/b1/kanban:muchiround:t_1', kind: 'Kanban', highRisk: false, itemTitle: 'Ship it second line' }
    expect(resolveChip('b1', 'task:muchiround:t_1', open)).toEqual(card)
    expect(resolveChip('b1', 'kanban:muchiround:t_1', open)).toEqual(card)
    expect(resolveChip('b1', 'event:e1e1e1e1e1', open)).toEqual({ state: 'open', route: '/e/b1/e1e1e1e1e1', kind: 'Sudo', highRisk: false, itemTitle: '' })
    expect(resolveChip('b1', 'task:muchiround:t_9', open)).toEqual({ state: 'decided', text: 'Already decided' })
    expect(resolveChip('b1', 'task:muchiround:t_1', null).state).toBe('unknown')
  })
})

describe('BriefBook offline cache (AC-54, AC-57)', () => {
  it('caches the list and bodies encrypted, tracks unread, falls back when offline, prunes', async () => {
    const { cache: c, blobs } = cache()
    const book = new BriefBook(c)
    let online = true
    let feed = [summary(ID1, 100)]
    const api = {
      briefs: async () => {
        if (!online) throw new Error('offline')
        return { briefs: feed, count: feed.length }
      },
      brief: async (id: string) => {
        if (!online) throw new Error('offline')
        return { ...summary(id, 100), body: `secret body ${id}` }
      }
    }
    const live = await book.refresh('b1', api, 5000)
    expect(live).toMatchObject({ stale: false, unread: [ID1], at: 5000 })
    expect((await book.open('b1', ID1, api))?.stale).toBe(false)
    await book.markRead('b1', ID1)
    // Nothing readable on disk.
    expect(blobs.map.size).toBeGreaterThan(0)
    for (const bytes of blobs.map.values()) expect(Buffer.from(bytes).toString('utf8')).not.toContain('secret body')
    online = false
    const off = await book.refresh('b1', api, 9000)
    expect(off).toMatchObject({ stale: true, unread: [], at: 5000 })
    expect(await book.open('b1', ID1, api)).toMatchObject({ stale: true, brief: { body: `secret body ${ID1}` } })
    // ID1 leaves the feed: its body is pruned.
    online = true
    feed = [summary(ID2, 200)]
    await book.refresh('b1', api, 10000)
    online = false
    expect(await book.open('b1', ID1, api)).toBeNull()
    // Another backend sees nothing.
    expect(await book.cached('b2')).toBeNull()
  })

  it('prunes bodies opened outside the index (push tap) against the live kept-30 list (N-4)', async () => {
    const { cache: c, blobs } = cache()
    const book = new BriefBook(c)
    const id = (i: number) => `brf_${String(i).padStart(16, 'x')}`
    let feed = [summary(ID1, 100)]
    const api = {
      briefs: async () => ({ briefs: feed, count: feed.length }),
      brief: async (bid: string) => ({ ...summary(bid, 100), body: `body ${bid}` })
    }
    const bodies = () => [...blobs.map.keys()].filter((k) => k.startsWith('b1/brief.')).length
    await book.refresh('b1', api, 1000)
    await book.open('b1', ID1, api)
    // A push opens a brief the index has never listed: cached now, gone at the next refresh.
    await book.open('b1', ID2, api)
    expect(bodies()).toBe(2)
    await book.refresh('b1', api, 2000)
    expect(bodies()).toBe(1)
    expect(await book.open('b1', ID2, { briefs: async () => null, brief: async () => Promise.reject(new Error('off')) })).toBeNull()
    // Between refreshes, opening many briefs never keeps more than 30 + slack bodies,
    // and a body the kept index names is never the one evicted.
    for (let i = 0; i < KEEP_BODIES + BODY_SLACK + 15; i += 1) await book.open('b1', id(i), api)
    expect(bodies()).toBe(KEEP_BODIES + BODY_SLACK)
    expect([...blobs.map.keys()]).toContain(`b1/brief.${ID1.toLowerCase()}`)
    feed = []
    await book.refresh('b1', api, 3000)
    expect(bodies()).toBe(0)
  })

  it('throws when offline with nothing cached', async () => {
    const book = new BriefBook(cache().cache)
    await expect(book.refresh('b1', { briefs: async () => Promise.reject(new Error('down')), brief: async () => null })).rejects.toThrow('down')
  })
})

describe('Ops tab visibility (AC-53)', () => {
  it('reads briefs and integrations from capabilities', async () => {
    const off = { needsYou: false, reason: 'not_wired' } as const
    expect(opsFeatures({ features: { briefs: 3 }, integrations: { github: { enabled: true } } })).toEqual({ briefs: 3, github: true, deploy: false, rooms: off })
    expect(opsFeatures({ features: { briefs: true } })).toEqual({ briefs: 0, github: false, deploy: false, rooms: off })
    expect(opsVisible(null)).toBe(false)
    expect(opsVisible({ briefs: 0, github: false, deploy: false, rooms: off })).toBe(false)
    expect(opsVisible({ briefs: 1, github: false, deploy: false, rooms: off })).toBe(true)
    const h = await probe(
      { capabilities: async () => ({ features: { briefs: 2 } }), kanbanBoards: async () => [], kanbanBoard: async () => ({}), profileNames: async () => [] },
      EMPTY_HEALTH,
      1
    )
    expect(h.ops).toEqual({ briefs: 2, github: false, deploy: false, rooms: off })
  })
})

describe('PRs and deploys (read-only)', () => {
  it('rebuilds PR links from validated parts and drops junk', () => {
    const r = parsePrs({
      prs: [
        { repo: 'example-org/hq', number: 7, title: 'A8', url: 'https://evil.example', draft: false, author: 'linus', review_state: 'APPROVED', updated_at: '2026-10-31T10:00:00Z' },
        { repo: 'example-org/hq', number: 7, title: 'dupe' },
        { repo: '../x', number: 1 },
        { repo: 'a/b', number: 2, title: 'old', review_state: 'weird', updated_at: '2026-10-01T00:00:00Z', draft: true }
      ],
      errors: [{ repo: 'a/c', error: 'gh_failed' }, { repo: 'a/c', error: 'has spaces' }]
    })
    expect(r?.prs.map((p) => p.url)).toEqual(['https://github.com/example-org/hq/pull/7', 'https://github.com/a/b/pull/2'])
    expect(r?.prs[1].review).toBe('NONE')
    expect(r?.errors).toEqual([{ repo: 'a/c', error: 'gh_failed' }])
    expect(reviewLabel('APPROVED', true).text).toBe('Draft')
  })

  it('parses deploy rows and their tone', () => {
    const d = parseDeploys({ apps: [{ app: 'zim', environment: 'prod', state: 'running:healthy', commit: 'abcdef1234567', branch: 'main' }, { app: 'Bad App' }, { app: 'tv', environment: 'prod', error: 'deploy_error' }] })
    expect(d?.map((x) => [x.app, x.commit, deployTone(x)])).toEqual([
      ['zim', 'abcdef1', 'good'],
      ['tv', '', 'danger']
    ])
    expect(parseDeploys({})).toBeNull()
  })
})

describe('brief push tap (A8)', () => {
  it('opens the brief, and only for a well-formed id', () => {
    const { planTap } = jest.requireActual('../push/links') as typeof import('../push/links')
    const { parseEvent } = jest.requireActual('../push/wire') as typeof import('../push/wire')
    const raw = (briefId: string) => ({ v: 1, event_id: 'evt_12345678', kind: 'brief', channel: 'hq.briefs', priority: 0, created_at: 1, profile: 'nick', state: 'info', target: { type: 'brief', brief_id: briefId } })
    const ok = parseEvent(raw(ID1), 'evt_12345678')
    expect(ok?.target).toEqual({ type: 'brief', briefId: ID1 })
    expect(planTap(ok)).toEqual({ kind: 'brief', briefId: ID1 })
    expect(parseEvent(raw('../x'), 'evt_12345678')?.target).toEqual({ type: 'none' })
  })
})

describe('chipKind (Anton A8 N-6)', () => {
  it("names the inbox item's real kind, whatever the brief's link text says", () => {
    expect(chipKind({ kind: 'approval', tier: 'T1' })).toBe('Approval · High risk')
    expect(chipKind({ kind: 'clarify', tier: 'T0' })).toBe('Question')
    expect(chipKind({ kind: 'sudo' })).toBe('Sudo')
    expect(chipKind({})).toBe('Request')
    // A brief that calls a high-risk approval "a quick question" still gets the real kind.
    const body = '[A quick question](hq-decision:event:e2e2e2e2e2)'
    const chip = resolveChip('b1', 'event:e2e2e2e2e2', [{ itemRef: 'event:e2e2e2e2e2', eventId: 'e2e2e2e2e2', target: { type: 'session' }, kind: 'approval', tier: 'T1' }])
    expect(decisionLabels(body).get('event:e2e2e2e2e2')).toBe('A quick question')
    expect(chip).toMatchObject({ state: 'open', kind: 'Approval · High risk', highRisk: true })
  })
})

describe('decisionLabels (AC-55 chip text)', () => {
  it('uses the first link text per ref, plain text, capped', () => {
    const body = '[**Launch** region](hq-decision:kanban:default:t_1)\n[again](hq-decision:kanban:default:t_1)\nhq-decision:req:abc\n[' + 'x'.repeat(120) + '](hq-decision:ask:a)'
    const l = decisionLabels(body)
    expect(l.get('kanban:default:t_1')).toBe('Launch region')
    expect(l.has('req:abc')).toBe(false)
    expect(l.get('ask:a')).toHaveLength(80)
  })
})
