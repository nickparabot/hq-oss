/**
 * D8 AC-C10 and AC-C10a (Anton RC-1): an approval or a clarify raised in an Automation session
 * (webhook, empty source, missing source, an unseen source) and a Kanban `needs_input` card are
 * never hidden. One pipeline, end to end on the phone side, from the gateway's `session.list` rows
 * (through the real `listSessions` parser) to every surface:
 *
 *   1. Needs you (buildInbox) lists it with the same tier, order and actions as an `hq` request;
 *   2. the session is on the Automations screen under "Other" (and in "All"), not in Home's
 *      Conversations;
 *   3. the owning agent's face badge (attributeLive + waitingCount) counts it;
 *   4. the Automations row's waiting badge (AC-C4) counts it.
 *
 * Point 5 (the push: same channel and content-free body as an `hq` session) is the connector's
 * outbox; it is asserted in connector/tests/test_d8_sources.py against the real hooks and outbox.
 */
import { listSessions, type Rpc } from '../chat/api'
import type { HeldRequest } from '../chat/requests'
import { buildInbox, type InboxItem } from '../decisions/inbox'
import type { NeedsInputItem } from '../decisions/kanban'
import { automationsView, classify, homeLayout } from './automations'
import { attributeLive, mergeSessions, ownersOf, waitingCount } from './model'

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0)
const sec = (minAgo: number) => Math.floor((NOW - minAgo * 60_000) / 1000)

/** Gateway rows as `session.list` returns them; `source` absent on the "missing" row. */
const RAW = {
  nick: [
    { id: 'hq-1', title: 'Chat with Kuda', source: 'hq', started_at: sec(30) },
    { id: 'wh-1', title: 'A6 webhook', source: 'webhook', started_at: sec(40) },
    { id: 'empty-1', title: 'Empty source', source: '', started_at: sec(50) },
    { id: 'missing-1', title: 'Missing source', started_at: sec(60) },
    { id: 'new-1', title: 'Unseen source', source: 'something_new', started_at: sec(70) }
  ],
  linus: [{ id: 'kb-1', title: 'Kanban run t_1', source: 'kanban', started_at: sec(80) }]
}
const AUTOMATION_IDS = ['wh-1', 'empty-1', 'missing-1', 'new-1']
const UNKNOWN_IDS = ['empty-1', 'missing-1', 'new-1']

const rpcFor = (profile: keyof typeof RAW): Rpc => ({ request: (async () => ({ sessions: RAW[profile] })) as Rpc['request'] })

function approval(id: string, sessionId: string, at: number): HeldRequest {
  return {
    id,
    kind: 'approval',
    tier: 'T1',
    sessionId,
    title: 'Approve command',
    detail: '',
    replayed: false,
    receivedAt: at,
    state: 'open',
    approval: { command: 'git push origin main', truncated: false, description: 'Push the release branch', toolName: 'terminal' }
  } as HeldRequest
}
function clarify(id: string, sessionId: string, at: number): HeldRequest {
  return {
    id,
    kind: 'clarify',
    tier: 'T0',
    sessionId,
    title: 'Question',
    detail: '',
    replayed: false,
    receivedAt: at,
    state: 'open',
    clarify: { questions: [{ qid: 'q1', question: 'Which repo?', choices: ['hq', 'zim-platform'], multi: false }] }
  }
}
const needsInput: NeedsInputItem = { board: 'muchiround', taskId: 't_1', title: 'Kanban run t_1', assignee: 'linus', reason: 'Need a decision', blockedAt: sec(5), options: null }

/** What a Needs you card renders and acts on: everything but identity, context and time. */
const shape = (i: InboxItem) => ({ source: i.source, tier: i.tier, question: i.question, recommended: i.recommended, version: i.version })

async function load() {
  const lists = [
    { profile: 'nick', rows: await listSessions(rpcFor('nick'), 'nick') },
    { profile: 'linus', rows: await listSessions(rpcFor('linus'), 'linus') }
  ]
  return { lists, sessions: mergeSessions(lists) }
}

describe('never hidden (AC-C10, AC-C10a)', () => {
  it('the parser keeps the source, and a missing source stays missing', async () => {
    const { sessions } = await load()
    const by = new Map(sessions.map((s) => [s.id, s]))
    expect(by.get('wh-1')?.source).toBe('webhook')
    expect(by.get('empty-1')?.source).toBe('')
    expect('source' in (by.get('missing-1') ?? {}) ? by.get('missing-1')?.source : undefined).toBeUndefined()
    expect(by.get('new-1')?.source).toBe('something_new')
  })

  it('1. Needs you: same tier, order and actions as the same request from an hq session', async () => {
    const { sessions } = await load()
    const titles = new Map(sessions.map((s) => [s.id, s.title]))
    const ids = ['hq-1', ...AUTOMATION_IDS]
    const requests = ids.flatMap((sid, i) => [approval(`a-${sid}`, sid, NOW - 60_000 + i), clarify(`c-${sid}`, sid, NOW - 30_000 + i)])
    const inbox = buildInbox({ requests, kanban: [needsInput], sessionTitles: titles, snoozes: {}, now: NOW })

    // Every request is listed: five approvals in High risk, five clarifies plus the card in Questions.
    expect(inbox.high.map((i) => i.key)).toEqual(ids.map((sid) => `req:a-${sid}`))
    // Oldest first in each group (AC-21): the card was blocked 5 min ago, before the clarifies.
    expect(inbox.other.map((i) => i.key)).toEqual(['kanban:muchiround:t_1', ...ids.map((sid) => `req:c-${sid}`)])
    // Same card as the hq one: tier, question, recommended action, snooze version.
    const hqA = shape(inbox.high[0])
    const hqC = shape(inbox.other.find((i) => i.key === 'req:c-hq-1')!)
    for (const sid of AUTOMATION_IDS) {
      expect(shape(inbox.high.find((i) => i.key === `req:a-${sid}`)!)).toEqual(hqA)
      expect(shape(inbox.other.find((i) => i.key === `req:c-${sid}`)!)).toEqual(hqC)
    }
    expect(hqA.tier).toBe('T1')
    expect(hqA.recommended).toBeNull() // never a one-tap T1 (AC-22)
    expect(hqC.recommended).toBe('hq')
    // The Kanban run's needs_input card is there too, as a T0 question.
    expect(inbox.other[0]).toMatchObject({ source: 'needs_input', tier: 'T0', context: 'Kanban run t_1 · @linus' })
  })

  it('2. listed on the Automations screen under Other (and All), never in Home\u2019s Conversations', async () => {
    const { sessions } = await load()
    const rows = classify(sessions, { botChatIds: new Set(), continued: new Set() }, [])
    const home = homeLayout({ rows, status: new Map(), query: '', nowMs: NOW })
    expect(home.conversations.map((r) => r.id)).toEqual(['hq-1'])
    const all = automationsView({ rows, segment: 'all', showOlder: false, nowMs: NOW })
    for (const id of [...AUTOMATION_IDS, 'kb-1']) expect(all.rows.map((r) => r.id)).toContain(id)
    const other = automationsView({ rows, segment: 'other', showOlder: false, nowMs: NOW })
    expect(other.rows.map((r) => r.id).sort()).toEqual([...UNKNOWN_IDS].sort())
    expect(rows.filter((r) => UNKNOWN_IDS.includes(r.id)).map((r) => r.label)).toEqual(['Other', 'Other', 'Other · something_new'])
  })

  it('3 and 4. the face badge and the Automations row badge count every waiting session', async () => {
    const { lists, sessions } = await load()
    // session.active_list: every one of them waiting on a decision.
    const live = new Map<string, string>([['hq-1', 'waiting'], ...AUTOMATION_IDS.map((id) => [id, 'waiting'] as [string, string]), ['kb-1', 'waiting']])
    const { byProfile, unattributed } = attributeLive(live, ownersOf(lists))
    expect(unattributed).toEqual([])
    expect(waitingCount(byProfile.get('nick') ?? [])).toBe(5) // hq + webhook + the three unknowns
    expect(waitingCount(byProfile.get('linus') ?? [])).toBe(1) // his Kanban run

    const rows = classify(sessions, { botChatIds: new Set(), continued: new Set() }, [])
    expect(homeLayout({ rows, status: live, query: '', nowMs: NOW }).automations?.waiting).toBe(5) // 4 + Kanban
    for (const id of UNKNOWN_IDS) {
      const one = new Map([[id, 'waiting']])
      expect({ id, waiting: homeLayout({ rows, status: one, query: '', nowMs: NOW }).automations?.waiting }).toEqual({ id, waiting: 1 })
    }
  })
})
