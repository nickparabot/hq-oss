/**
 * Board (PRD 8.3, AC-46 to AC-50): the stock Kanban plugin API, read on the phone.
 *
 * Pure (no React Native): parse and bound what the backend sends (SR-10), build the three views
 * (By status, By assignee, Stuck), and run the only two writes v1 allows: Comment, and Unblock
 * with a comment. Nothing here creates, assigns, archives, links or re-prioritises a card (AC-50):
 * the client has no method for it and the edge has no route for it.
 */
import type { DeviceClient } from '../backends/client'
import { blockedReason, decisionComment } from '../decisions/kanban'

export const COLUMN_ORDER = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done'] as const
export const COLUMN_TITLE: Record<string, string> = {
  triage: 'Triage',
  todo: 'Todo',
  scheduled: 'Scheduled',
  ready: 'Ready',
  running: 'Running',
  blocked: 'Blocked',
  review: 'Review',
  done: 'Done'
}
export const BLOCK_KIND_TEXT: Record<string, string> = {
  needs_input: 'Needs input',
  dependency: 'Waiting on another card',
  capability: 'Hard blocker',
  transient: 'Flaky failure'
}

/** Most cards one board may show (a 4 MiB reply is already capped by the client). */
export const MAX_CARDS = 3000
export const MAX_BOARDS = 20
/** Stuck: a parent blocked, crashed or given up for longer than this (AC-47). */
export const STUCK_PARENT_SECONDS = 24 * 3600
/** Per-card reads the Stuck view may spend on one refresh (light on data, PRD 3.6). */
export const STUCK_FETCH_BUDGET = 60
export const MAX_COMMENT_CHARS = 4000
const MAX_BODY_CHARS = 20_000
const MAX_COMMENTS = 200

const ID = /^[A-Za-z0-9_-]{1,64}$/

export interface BoardRef {
  slug: string
  name: string
  current: boolean
  total: number
  /** Cards per status, from GET /boards. */
  counts: Record<string, number>
}

export interface CardSummary {
  id: string
  title: string
  assignee: string
  status: string
  priority: number
  /** Epoch seconds. */
  createdAt: number
  startedAt: number
  completedAt: number
  blockKind: string
  parents: number
  children: number
  comments: number
  progress: { done: number; total: number } | null
  summary: string
  failures: number
}

export interface BoardData {
  columns: { name: string; cards: CardSummary[] }[]
  /** Server time (epoch seconds) when the board was read. */
  now: number
  total: number
  /** More cards than MAX_CARDS: the rest are not shown. */
  truncated: boolean
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}
function s(v: unknown, max = 500): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}
function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export function parseBoards(raw: unknown): BoardRef[] {
  const out: BoardRef[] = []
  const current = s(obj(raw).current, 64)
  for (const b of arr(obj(raw).boards)) {
    const r = obj(b)
    const slug = s(r.slug, 64)
    if (!ID.test(slug) || r.archived === true) continue
    const counts: Record<string, number> = {}
    for (const [k, v] of Object.entries(obj(r.counts))) if (/^[a-z_]{1,20}$/.test(k)) counts[k] = n(v)
    out.push({ slug, name: s(r.name, 80) || slug, current: r.is_current === true || slug === current, total: n(r.total), counts })
    if (out.length >= MAX_BOARDS) break
  }
  return out
}

function card(raw: unknown): CardSummary | null {
  const t = obj(raw)
  const id = s(t.id, 64)
  if (!ID.test(id)) return null
  const links = obj(t.link_counts)
  const prog = obj(t.progress)
  return {
    id,
    title: s(t.title, 300) || id,
    assignee: s(t.assignee, 64),
    status: s(t.status, 20),
    priority: n(t.priority),
    createdAt: n(t.created_at),
    startedAt: n(t.started_at),
    completedAt: n(t.completed_at),
    blockKind: s(t.block_kind, 20),
    parents: n(links.parents),
    children: n(links.children),
    comments: n(t.comment_count),
    progress: n(prog.total) > 0 ? { done: n(prog.done), total: n(prog.total) } : null,
    summary: s(t.latest_summary, 200),
    failures: n(t.consecutive_failures)
  }
}

/** GET /board → columns in workflow order. Unknown columns are kept after the known ones. */
export function parseBoard(raw: unknown): BoardData {
  const r = obj(raw)
  const byName = new Map<string, CardSummary[]>()
  let total = 0
  let truncated = false
  for (const c of arr(r.columns)) {
    const name = s(obj(c).name, 20)
    if (!/^[a-z_]{1,20}$/.test(name) || name === 'archived') continue
    const cards = byName.get(name) ?? []
    for (const t of arr(obj(c).tasks)) {
      if (total >= MAX_CARDS) {
        truncated = true
        break
      }
      const parsed = card(t)
      if (!parsed) continue
      cards.push({ ...parsed, status: parsed.status || name })
      total += 1
    }
    byName.set(name, cards)
  }
  const names = [...COLUMN_ORDER.filter((x) => byName.has(x)), ...[...byName.keys()].filter((x) => !(COLUMN_ORDER as readonly string[]).includes(x))]
  return { columns: names.map((name) => ({ name, cards: byName.get(name) ?? [] })), now: n(r.now) || Math.floor(Date.now() / 1000), total, truncated }
}

export interface Section {
  key: string
  title: string
  cards: CardSummary[]
  /** Starts collapsed (Done, PRD 8.3). */
  collapsed: boolean
}

/** By status (default view): every non-empty column in workflow order; Done collapsed. */
export function byStatus(board: BoardData): Section[] {
  return board.columns
    .filter((c) => c.cards.length)
    .map((c) => ({ key: c.name, title: COLUMN_TITLE[c.name] ?? c.name, cards: c.cards, collapsed: c.name === 'done' }))
}

/** By assignee: open cards (not done) per assignee, busiest first; Unassigned last. */
export function byAssignee(board: BoardData): Section[] {
  const rank = new Map<string, number>(COLUMN_ORDER.map((c, i) => [c, i]))
  const groups = new Map<string, CardSummary[]>()
  for (const col of board.columns) {
    if (col.name === 'done') continue
    for (const c of col.cards) {
      const list = groups.get(c.assignee) ?? []
      list.push(c)
      groups.set(c.assignee, list)
    }
  }
  return [...groups.entries()]
    .sort(([a, x], [b, y]) => Number(a === '') - Number(b === '') || y.length - x.length || a.localeCompare(b))
    .map(([who, cards]) => ({
      key: `@${who}`,
      title: who ? `@${who}` : 'Unassigned',
      cards: [...cards].sort((a, b) => (rank.get(a.status) ?? 99) - (rank.get(b.status) ?? 99)),
      collapsed: false
    }))
}

// ------------------------------------------------------------------ card detail

export interface LinkedCard {
  id: string
  title: string
  status: string
}

export interface CardDetail extends CardSummary {
  body: string
  comments: number
  commentList: { id: number; author: string; body: string; at: number }[]
  parentCards: LinkedCard[]
  childCards: LinkedCard[]
  /** The last run's handoff (what the worker said it did), else the card's own latest summary. */
  lastRun: { summary: string; outcome: string; profile: string; endedAt: number } | null
  /** The latest block reason (worker's words), when blocked. */
  blockReason: string
  blockedAt: number
  /** Latest of blocked / gave_up / crashed if it is the card's most recent lifecycle event. */
  failedSince: number
}

// Decisive lifecycle events (Hermes kanban_db `_resume_status_from_events` plus the run events).
// reclaimed / stale / rate_limited / dependency_wait / status are bookkeeping and don't decide.
const FAILED = new Set(['blocked', 'block_loop_detected', 'gave_up', 'crashed', 'timed_out', 'spawn_failed'])
const LIFECYCLE = new Set([...FAILED, 'unblocked', 'completed', 'claimed', 'spawned', 'promoted', 'promoted_manual', 'review_reopened', 'changes_requested', 'archived'])

/** When the card's most recent lifecycle event says it failed (blocked, gave up, crashed): that time. */
export function failedSince(events: unknown): number {
  const list = arr(events)
  for (let i = list.length - 1; i >= 0; i--) {
    const e = obj(list[i])
    const kind = s(e.kind, 40)
    if (!LIFECYCLE.has(kind)) continue
    return FAILED.has(kind) ? n(e.created_at) : 0
  }
  return 0
}

function linked(rows: unknown, ids: unknown): LinkedCard[] {
  const known = new Map<string, LinkedCard>()
  for (const r of arr(rows)) {
    const o = obj(r)
    const id = s(o.id, 64)
    if (ID.test(id)) known.set(id, { id, title: s(o.title, 300) || id, status: s(o.status, 20) })
  }
  return arr(ids)
    .map((x) => s(x, 64))
    .filter((id) => ID.test(id))
    .slice(0, 100)
    .map((id) => known.get(id) ?? { id, title: id, status: '' })
}

/** GET /tasks/<id> → what the card detail screen shows (AC-48). */
export function parseTask(raw: unknown): CardDetail | null {
  const r = obj(raw)
  const base = card({ ...obj(r.task), link_counts: { parents: arr(obj(r.links).parents).length, children: arr(obj(r.links).children).length } })
  if (!base) return null
  const comments = arr(r.comments)
    .slice(-MAX_COMMENTS)
    .map((c) => {
      const o = obj(c)
      return { id: n(o.id), author: s(o.author, 64), body: s(o.body, MAX_BODY_CHARS), at: n(o.created_at) }
    })
    .filter((c) => c.body)
  let lastRun: CardDetail['lastRun'] = null
  const runs = arr(r.runs)
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = obj(runs[i])
    const summary = s(run.summary, MAX_BODY_CHARS)
    if (!summary) continue
    lastRun = { summary, outcome: s(run.outcome, 40), profile: s(run.profile, 64), endedAt: n(run.ended_at) }
    break
  }
  const latest = s(obj(r.task).latest_summary, MAX_BODY_CHARS)
  if (!lastRun && latest) lastRun = { summary: latest, outcome: '', profile: '', endedAt: 0 }
  const block = base.status === 'blocked' ? blockedReason(r) : { reason: '', at: 0 }
  return {
    ...base,
    body: s(obj(r.task).body, MAX_BODY_CHARS),
    comments: comments.length,
    commentList: comments,
    parentCards: linked(r.link_tasks, obj(r.links).parents),
    childCards: linked(r.link_tasks, obj(r.links).children),
    lastRun,
    blockReason: block.reason,
    blockedAt: block.at,
    failedSince: failedSince(r.events)
  }
}

// ------------------------------------------------------------------ Stuck (AC-47)

export interface StuckItem {
  card: CardSummary
  /** blocked: the card itself is blocked. parent: a todo card waiting on a stuck parent. */
  why: 'blocked' | 'parent'
  /** Block kind text for a blocked card; the parent's state for a waiting one. */
  label: string
  /** Epoch seconds the card (or its parent) got stuck; oldest first. */
  since: number
  parent?: LinkedCard
}

type ReadApi = Pick<DeviceClient, 'kanbanTask'>

/**
 * Stuck = blocked cards by age with their block kind, plus todo cards whose parent has been
 * blocked, crashed or given up for more than 24 h. The board row has no block time and no parent
 * ids, so this reads card details: at most STUCK_FETCH_BUDGET per refresh, each id once.
 */
export async function loadStuck(api: ReadApi, boardSlug: string, board: BoardData, budget = STUCK_FETCH_BUDGET): Promise<{ items: StuckItem[]; partial: boolean }> {
  const all = new Map<string, CardSummary>()
  for (const col of board.columns) for (const c of col.cards) all.set(c.id, c)
  const details = new Map<string, CardDetail | null>()
  let spent = 0
  let partial = false
  const detail = async (id: string): Promise<CardDetail | null> => {
    if (details.has(id)) return details.get(id) ?? null
    if (spent >= budget) {
      partial = true
      return null
    }
    spent += 1
    let d: CardDetail | null = null
    try {
      d = parseTask(await api.kanbanTask(boardSlug, id))
    } catch {
      d = null
    }
    details.set(id, d)
    return d
  }

  const items: StuckItem[] = []
  const blocked = board.columns.find((c) => c.name === 'blocked')?.cards ?? []
  for (const c of blocked) {
    const d = await detail(c.id)
    const since = d?.blockedAt || d?.failedSince || c.startedAt || c.createdAt
    items.push({ card: c, why: 'blocked', label: BLOCK_KIND_TEXT[c.blockKind] ?? 'Blocked', since })
  }

  const cutoff = board.now - STUCK_PARENT_SECONDS
  const todo = board.columns.find((c) => c.name === 'todo')?.cards.filter((c) => c.parents > 0) ?? []
  for (const c of todo) {
    const d = await detail(c.id)
    if (!d) continue
    let worst: { parent: LinkedCard; since: number; label: string } | null = null
    for (const p of d.parentCards) {
      const row = all.get(p.id)
      // A parent can only be stuck if it is blocked now, or has failed runs and isn't finished.
      const maybe = (row?.status ?? p.status) === 'blocked' || ((row?.failures ?? 0) > 0 && !['done', 'archived'].includes(row?.status ?? p.status))
      if (!maybe) continue
      const pd = await detail(p.id)
      const since = pd?.failedSince ?? 0
      if (!since || since > cutoff) continue
      const label = (row?.status ?? p.status) === 'blocked' ? 'Parent blocked' : 'Parent crashed'
      if (!worst || since < worst.since) worst = { parent: { ...p, title: row?.title ?? p.title }, since, label }
    }
    if (worst) items.push({ card: c, why: 'parent', label: worst.label, since: worst.since, parent: worst.parent })
  }
  return { items: items.sort((a, b) => a.since - b.since), partial }
}

// ------------------------------------------------------------------ writes (AC-49)

type WriteApi = Pick<DeviceClient, 'kanbanTask' | 'kanbanComment' | 'kanbanUnblock'>

/** Who wrote it, as Desktop's Kanban view shows it. */
export const COMMENT_AUTHOR = 'hq'

function label(ownerLabel: string): string {
  return ownerLabel.replace(/[\r\n()]/g, ' ').trim().slice(0, 80) || 'HQ phone'
}

/** A plain comment, signed with this phone's label so the thread says where it came from. */
export function commentBody(ownerLabel: string, text: string): string {
  return `${text}\n\n— via HQ (${label(ownerLabel)})`
}

/** The comment "Unblock with comment" posts. needs_input keeps AC-25's "Decision via HQ" form. */
export function unblockBody(ownerLabel: string, at: Date, text: string, blockKind: string): string {
  if (blockKind === 'needs_input') return decisionComment(ownerLabel, at, text)
  const utc = at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace('T', ' ')
  return `Unblocked via HQ (${label(ownerLabel)}, ${utc}): ${text}`
}

export type WriteResult = { status: 'done' } | { status: 'superseded'; now: string } | { status: 'failed'; step: 'check' | 'comment' | 'unblock'; error: string }

function msg(error: unknown): string {
  return (error instanceof Error ? error.message : 'failed').slice(0, 200)
}

function clean(text: string): string {
  return text.trim().slice(0, MAX_COMMENT_CHARS)
}

export async function postComment(api: Pick<DeviceClient, 'kanbanComment'>, boardSlug: string, taskId: string, text: string, ownerLabel: string): Promise<WriteResult> {
  const body = clean(text)
  if (!body) return { status: 'failed', step: 'comment', error: 'Write a comment first.' }
  try {
    await api.kanbanComment(boardSlug, taskId, commentBody(ownerLabel, body), COMMENT_AUTHOR)
    return { status: 'done' }
  } catch (error) {
    return { status: 'failed', step: 'comment', error: msg(error) }
  }
}

/**
 * Unblock with a comment (required, PRD 8.3). Re-read the card: if it is no longer blocked,
 * someone else got there first and nothing is posted (AC-27 parity). Then comment, then unblock.
 * `progress` makes Retry resume after a step that already worked: the comment is never posted twice.
 */
export async function unblockWithComment(
  api: WriteApi,
  boardSlug: string,
  taskId: string,
  text: string,
  ownerLabel: string,
  progress: { commented: boolean },
  now: () => Date = () => new Date()
): Promise<WriteResult> {
  const body = clean(text)
  if (!body) return { status: 'failed', step: 'check', error: 'A comment is required to unblock.' }
  if (!progress.commented) {
    let kind = ''
    try {
      const task = obj(obj(await api.kanbanTask(boardSlug, taskId)).task)
      const status = s(task.status, 40)
      if (status !== 'blocked') return { status: 'superseded', now: status || 'gone' }
      kind = s(task.block_kind, 20)
    } catch (error) {
      return { status: 'failed', step: 'check', error: msg(error) }
    }
    try {
      await api.kanbanComment(boardSlug, taskId, unblockBody(ownerLabel, now(), body, kind), COMMENT_AUTHOR)
      progress.commented = true
    } catch (error) {
      return { status: 'failed', step: 'comment', error: msg(error) }
    }
  }
  try {
    await api.kanbanUnblock(boardSlug, taskId)
  } catch (error) {
    return { status: 'failed', step: 'unblock', error: msg(error) }
  }
  return { status: 'done' }
}

export function parseLog(raw: unknown): { content: string; exists: boolean; truncated: boolean } {
  const r = obj(raw)
  return { content: s(r.content, 256 * 1024), exists: r.exists === true, truncated: r.truncated === true }
}

/** "1 card", "3 cards". */
export function cardCount(n: number): string {
  return `${n} ${n === 1 ? 'card' : 'cards'}`
}

/** "1 unit", "3 units": whole words, never abbreviated (D6b: translation-friendly). */
function units(n: number, unit: string): string {
  return `${n} ${n === 1 ? unit : `${unit}s`}`
}

/** "5 minutes", "3 hours", "2 days" since an epoch-seconds time. */
export function age(since: number, now: number): string {
  if (!since) return ''
  const d = Math.max(0, now - since)
  if (d < 60) return 'just now'
  if (d < 3600) return units(Math.floor(d / 60), 'minute')
  if (d < 86400) return units(Math.floor(d / 3600), 'hour')
  return units(Math.floor(d / 86400), 'day')
}
