/**
 * Briefs (A8, PRD S9, AC-53 to AC-55, SR-19, SR-25): the backend's feed of daily and weekly
 * briefs, read over `GET briefs` (summaries) and `GET briefs/<id>` (one body).
 *
 *  - Bodies are Markdown and render natively (src/ui/markdown.tsx): no HTML, no JS, and remote
 *    images are never fetched (SR-25); an image shows as a link with its domain.
 *  - The last 30 bodies per backend are kept offline in the encrypted content cache (vault.ts),
 *    together with the summary list and this phone's read marks. Every cached body is named in
 *    `briefs.bodies`; each live refresh deletes any body that is not in the live kept-30 index
 *    (Anton A8 N-4), and between refreshes at most KEEP_BODIES + BODY_SLACK bodies exist.
 *  - `hq-decision:<item_ref>` marks a decision. It renders as a chip that is resolved against the
 *    backend's live `GET inbox`: open → the normal decision flow; gone → "Already decided".
 *
 * Pure: the cache and the client are injected.
 */
import { remoteLabel } from '../decisions/inbox'
import type { EventKind } from '../push/wire'

export const KEEP_BODIES = 30
/** Bodies opened between refreshes (a push tap on a brief newer than the index) may exceed 30 by this. */
export const BODY_SLACK = 10
export const MAX_TITLE = 120
const BRIEF_ID = /^brf_[A-Za-z0-9_-]{16,32}$/
const PROFILE = /^[A-Za-z0-9_-]{0,64}$/
/** The connector's own pattern (briefs.py DECISION_REF_RE). */
export const DECISION_REF = /hq-decision:([A-Za-z0-9_:.-]{3,200})/g
const ONE_REF = /^[A-Za-z0-9_:.-]{3,200}$/

export interface BriefSummary {
  id: string
  kind: 'daily' | 'weekly'
  title: string
  profile: string
  /** Epoch seconds. */
  createdAt: number
  decisions: number
}

export interface Brief extends BriefSummary {
  body: string
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

// Control characters other than tab and newline never reach the screen.
 
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g

function cleanTitle(v: unknown): string {
  return typeof v === 'string' ? v.replace(CONTROL, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : ''
}

export function parseSummary(raw: unknown): BriefSummary | null {
  const r = obj(raw)
  if (!r || typeof r.id !== 'string' || !BRIEF_ID.test(r.id)) return null
  const created = typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? Math.floor(r.created_at) : 0
  const d = r.decisions
  return {
    id: r.id,
    kind: r.kind === 'weekly' ? 'weekly' : 'daily',
    title: cleanTitle(r.title) || 'Brief',
    profile: typeof r.profile === 'string' && PROFILE.test(r.profile) ? r.profile : '',
    createdAt: created,
    decisions: typeof d === 'number' && Number.isInteger(d) && d >= 0 ? Math.min(d, 999) : 0
  }
}

/** `GET briefs` → newest first, de-duplicated, at most 30 (what the connector sends). */
export function parseBriefList(raw: unknown): { briefs: BriefSummary[]; count: number } | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.briefs)) return null
  const seen = new Set<string>()
  const briefs: BriefSummary[] = []
  for (const item of r.briefs.slice(0, KEEP_BODIES)) {
    const s = parseSummary(item)
    if (!s || seen.has(s.id)) continue
    seen.add(s.id)
    briefs.push(s)
  }
  briefs.sort((a, b) => b.createdAt - a.createdAt)
  const count = typeof r.count === 'number' && Number.isInteger(r.count) && r.count >= 0 ? r.count : briefs.length
  return { briefs, count }
}

export function parseBrief(raw: unknown, id: string): Brief | null {
  const s = parseSummary(raw)
  const r = obj(raw)
  if (!s || !r || s.id !== id || typeof r.body !== 'string') return null
  return { ...s, body: r.body.replace(CONTROL, '') }
}

/** The decision refs in a body, in order, without repeats (at most 50). */
export function decisionRefs(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(DECISION_REF)) {
    if (!out.includes(m[1])) out.push(m[1])
    if (out.length >= 50) break
  }
  return out
}

/**
 * Bare `hq-decision:<ref>` text becomes a Markdown link so the renderer hands it to onLink;
 * refs already inside a link target `](hq-decision:…)` are left alone.
 */
export function linkDecisions(body: string): string {
  return body.replace(/(\]\()?hq-decision:([A-Za-z0-9_:.-]{3,200})/g, (all, inLink: string | undefined, ref: string) =>
    inLink ? all : `[Decision ${ref.length > 40 ? `${ref.slice(0, 40)}…` : ref}](hq-decision:${ref})`
  )
}

/**
 * The brief's own words for each chip: the text of the first `[text](hq-decision:<ref>)` link per
 * ref, plain text only, max 80 chars. Refs with no link text are absent (the chip says "Decision").
 */
export function decisionLabels(body: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of body.matchAll(/\[([^\]\n]{1,200})\]\(hq-decision:([A-Za-z0-9_:.-]{3,200})\)/g)) {
    const text = m[1].replace(/[*_`~\\]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
    if (text && !out.has(m[2])) out.set(m[2], text.length > 80 ? `${text.slice(0, 79)}…` : text)
  }
  return out
}

/** The ref of an `hq-decision:` link, or null for any other URL. */
export function decisionRefOf(url: string): string | null {
  if (!url.startsWith('hq-decision:')) return null
  const ref = url.slice('hq-decision:'.length)
  return ONE_REF.test(ref) ? ref : null
}

// ------------------------------------------------------------------ decision chips (AC-55)

export interface OpenItem {
  itemRef: string
  eventId: string | null
  target: { type: string; board?: string; taskId?: string; sessionId?: string }
  /** The item's real kind and tier from `GET inbox` (N-6: shown beside the brief's own words). */
  kind?: EventKind
  /** `O` is an offer card (spec 2026-11-12-hq-offer-card-spec §2.4): never a decision chip target. */
  tier?: 'T1' | 'T0' | 'O'
  /** Kanban card title (needs_input only), from the board, not from the brief. */
  title?: string
}

/**
 * Anton A8 N-6: what the item really is, in the Inbox's own words ("Approval", "Sudo",
 * "Question", "Kanban"), plus "High risk" for T1. The brief's link text is the author's claim;
 * this is the backend's, so a brief can't dress a sudo prompt up as a harmless question.
 */
export function chipKind(item: Pick<OpenItem, 'kind' | 'tier'>): string {
  const base = remoteLabel({ kind: item.kind ?? 'unknown' })
  return item.tier === 'T1' ? `${base} · High risk` : base
}

export type ChipState =
  | { state: 'open'; route: string; kind: string; highRisk: boolean; itemTitle: string }
  | { state: 'decided'; text: 'Already decided' }
  | { state: 'unknown'; text: "Can't check while offline" }

const SEG = /^[A-Za-z0-9_-]{1,64}$/

/** `task:<board>:<task>` and `kanban:<board>:<task>` name the same card. */
function cardOf(ref: string): { board: string; task: string } | null {
  const m = /^(?:task|kanban):([A-Za-z0-9_-]{1,64}):([A-Za-z0-9_-]{1,64})$/.exec(ref)
  return m ? { board: m[1], task: m[2] } : null
}

/**
 * Where a chip goes. `open` is the backend's live open items (`GET inbox`), or null when that read
 * failed (offline): then nothing is claimed either way.
 */
export function resolveChip(backendId: string, ref: string, open: readonly OpenItem[] | null): ChipState {
  if (!open) return { state: 'unknown', text: "Can't check while offline" }
  const card = cardOf(ref)
  for (const item of open) {
    const t = item.target
    const sameCard = card && t.type === 'task' && t.taskId === card.task && (t.board || 'default') === card.board
    if (item.itemRef !== ref && !sameCard) continue
    const real = { kind: chipKind(item), highRisk: item.tier === 'T1', itemTitle: cleanTitle(item.title).slice(0, 80) }
    if (t.type === 'task' && t.taskId && SEG.test(t.taskId)) {
      const board = t.board && SEG.test(t.board) ? t.board : 'default'
      return { state: 'open', route: `/decision/${backendId}/kanban:${board}:${t.taskId}`, ...real }
    }
    if (item.eventId) return { state: 'open', route: `/e/${backendId}/${item.eventId}`, ...real }
  }
  return { state: 'decided', text: 'Already decided' }
}

// ------------------------------------------------------------------ offline book (AC-54)

export interface CacheApi {
  get<T>(backendId: string, name: string): Promise<T | null>
  set(backendId: string, name: string, value: unknown): Promise<void>
  remove(backendId: string, name: string): Promise<void>
}

export interface BriefsApi {
  briefs(): Promise<unknown>
  brief(id: string): Promise<unknown>
}

interface IndexEntry {
  at: number
  briefs: BriefSummary[]
  count: number
}

const INDEX = 'briefs.index'
const READ = 'briefs.read'
const KEPT = 'briefs.kept'
const BODIES = 'briefs.bodies'
const bodyName = (id: string) => `brief.${id.toLowerCase()}`

export interface BriefFeed {
  briefs: BriefSummary[]
  count: number
  unread: string[]
  /** Epoch ms of the list shown; `stale` = the backend could not be reached and this is the cache. */
  at: number | null
  stale: boolean
}

/** Per-backend briefs, cached encrypted. Never throws for the cache; network errors fall back to it. */
export class BriefBook {
  private readonly cache: CacheApi
  constructor(cache: CacheApi) {
    this.cache = cache
  }

  private async readIds(backendId: string): Promise<string[]> {
    const ids = await this.cache.get<unknown>(backendId, READ).catch(() => null)
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && BRIEF_ID.test(x)).slice(0, 200) : []
  }

  private async feed(backendId: string, entry: IndexEntry, stale: boolean): Promise<BriefFeed> {
    const read = new Set(await this.readIds(backendId))
    return { briefs: entry.briefs, count: entry.count, unread: entry.briefs.filter((b) => !read.has(b.id)).map((b) => b.id), at: entry.at, stale }
  }

  async cached(backendId: string): Promise<BriefFeed | null> {
    const entry = await this.cache.get<IndexEntry>(backendId, INDEX).catch(() => null)
    const list = entry && parseBriefList({ briefs: (entry.briefs ?? []).map(toWire), count: entry.count })
    return entry && list ? this.feed(backendId, { at: typeof entry.at === 'number' ? entry.at : 0, ...list }, true) : null
  }

  /** Live list; on failure the cached one marked stale (or the error when there is none). */
  async refresh(backendId: string, api: BriefsApi, now = Date.now()): Promise<BriefFeed> {
    let list: { briefs: BriefSummary[]; count: number } | null
    try {
      list = parseBriefList(await api.briefs())
    } catch (error) {
      const old = await this.cached(backendId)
      if (old) return old
      throw error
    }
    if (!list) throw new Error('not a briefs reply')
    const entry: IndexEntry = { at: now, ...list }
    await this.cache.set(backendId, INDEX, { at: now, count: list.count, briefs: list.briefs }).catch(() => undefined)
    await this.prune(backendId, entry.briefs)
    return this.feed(backendId, entry, false)
  }

  /** One body: live when reachable (and cached), else the cached copy. */
  async open(backendId: string, id: string, api: BriefsApi): Promise<{ brief: Brief; stale: boolean } | null> {
    try {
      const brief = parseBrief(await api.brief(id), id)
      if (brief) {
        await this.cache.set(backendId, bodyName(id), { ...toWire(brief), body: brief.body }).catch(() => undefined)
        await this.noteBody(backendId, id)
        return { brief, stale: false }
      }
    } catch {
      // fall through to the cache
    }
    const raw = await this.cache.get<unknown>(backendId, bodyName(id)).catch(() => null)
    const brief = parseBrief(raw, id)
    return brief ? { brief, stale: true } : null
  }

  async markRead(backendId: string, id: string): Promise<void> {
    if (!BRIEF_ID.test(id)) return
    const ids = await this.readIds(backendId)
    if (ids.includes(id)) return
    await this.cache.set(backendId, READ, [id, ...ids].slice(0, 200))
  }

  private async ids(backendId: string, name: string): Promise<string[]> {
    const v = await this.cache.get<unknown>(backendId, name).catch(() => null)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && BRIEF_ID.test(x)) : []
  }

  /**
   * Record a cached body (newest first). Past KEEP_BODIES + BODY_SLACK, the oldest bodies that the
   * kept index doesn't name are deleted at once, so opening many briefs offline can't grow the cache.
   */
  private async noteBody(backendId: string, id: string): Promise<void> {
    const bodies = [id, ...(await this.ids(backendId, BODIES)).filter((x) => x !== id)]
    if (bodies.length > KEEP_BODIES + BODY_SLACK) {
      const kept = new Set(await this.ids(backendId, KEPT))
      while (bodies.length > KEEP_BODIES + BODY_SLACK) {
        let i = bodies.length - 1
        while (i > 0 && kept.has(bodies[i])) i -= 1
        const [gone] = bodies.splice(i, 1)
        await this.cache.remove(backendId, bodyName(gone)).catch(() => undefined)
      }
    }
    await this.cache.set(backendId, BODIES, bodies).catch(() => undefined)
  }

  /**
   * Prune against the live kept-30 index (N-4): every body not in it goes, whether it was in the
   * previous index or only ever opened from a push. Read marks for briefs that left the feed go too.
   */
  private async prune(backendId: string, keep: readonly BriefSummary[]): Promise<void> {
    const keepIds = new Set(keep.map((b) => b.id))
    const known = new Set([...(await this.ids(backendId, KEPT)), ...(await this.ids(backendId, BODIES))])
    const still: string[] = []
    for (const id of known) {
      if (keepIds.has(id)) still.push(id)
      else await this.cache.remove(backendId, bodyName(id)).catch(() => undefined)
    }
    await this.cache.set(backendId, KEPT, [...keepIds]).catch(() => undefined)
    await this.cache.set(backendId, BODIES, still).catch(() => undefined)
    const read = await this.readIds(backendId)
    const trimmed = read.filter((id) => keepIds.has(id))
    if (trimmed.length !== read.length) await this.cache.set(backendId, READ, trimmed).catch(() => undefined)
  }
}

function toWire(b: BriefSummary): Record<string, unknown> {
  return { id: b.id, kind: b.kind, title: b.title, profile: b.profile, created_at: b.createdAt, decisions: b.decisions }
}

export function briefDate(createdAt: number, now: number): string {
  const d = new Date(createdAt * 1000)
  const days = Math.floor((now - d.getTime()) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${days} days ago`
  return d.toISOString().slice(0, 10)
}
