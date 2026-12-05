/**
 * Where each chat row is listed (HQ v2 chats spec A.4, A.5, A.7, A.9). Pure: Home and the
 * Automations screen render what these return. Unit-tested in automations.test.ts.
 *
 * The kind itself comes from chat-kind.ts only. Nothing here touches Needs you, the agent faces or
 * push (C-3): those count every session whatever its kind.
 */
import { matchesQuery } from '../chat/api'
import { kindOf, segmentOf, sourceLabel, type AutomationSegment, type ChatKind, type KindContext } from './chat-kind'
import type { HomeSession } from './model'

/** C-7: the Automations list shows the last 7 days on this phone. Exactly 7 × 24 h ago is out. */
export const WINDOW_S = 7 * 24 * 3600

export function inWindow(lastActive: number, nowMs: number): boolean {
  return nowMs / 1000 - lastActive < WINDOW_S
}

export interface ListedSession extends HomeSession {
  kind: ChatKind
  /**
   * "Webhook", "Cron", "Other · foo"… ('' for a Conversation). The raw part after "Other · " is
   * for TalkBack and reports only; anything drawn on screen goes through `shownLabel` (D8.1).
   */
  label: string
  segment: AutomationSegment
  pinned: boolean
}

export function classify(sessions: readonly HomeSession[], ctx: KindContext, pins: readonly string[]): ListedSession[] {
  const pinned = new Set(pins)
  return sessions.map((s) => {
    const kind = kindOf(s, ctx)
    return { ...s, kind, label: kind === 'automation' ? sourceLabel(s.source) : '', segment: segmentOf(s.source), pinned: pinned.has(s.id) }
  })
}

const newestFirst = (a: ListedSession, b: ListedSession) => b.lastActive - a.lastActive || a.id.localeCompare(b.id)

export interface AutomationsSummary {
  /** Automation rows with last activity in the window (C-7), for the current agent filter. */
  count: number
  /** Every loaded Automation row for the filter, any age. */
  total: number
  /** The newest Automation in the window, or null ("Nothing this week"). */
  latest: ListedSession | null
  /** Listed Automation sessions whose live status is `waiting`. */
  waiting: number
}

export interface HomeLayout {
  /** Pinned rows of either kind, newest activity first (C-4). */
  pinned: ListedSession[]
  /** The Automations group row; null when the filter has no Automation rows at all (AC-C5). */
  automations: AutomationsSummary | null
  /** Conversations, newest first, minus the pinned ones. */
  conversations: ListedSession[]
  /** While a query is active: both kinds, labelled, ignoring the window (C-5, AC-C15). */
  search: { conversations: ListedSession[]; automations: ListedSession[] } | null
}

export function summarise(rows: readonly ListedSession[], status: ReadonlyMap<string, string>, nowMs: number): AutomationsSummary | null {
  const all = rows.filter((r) => r.kind === 'automation')
  if (!all.length) return null
  const week = all.filter((r) => inWindow(r.lastActive, nowMs)).sort(newestFirst)
  return { count: week.length, total: all.length, latest: week[0] ?? null, waiting: all.filter((r) => status.get(r.id) === 'waiting').length }
}

export function homeLayout(input: { rows: readonly ListedSession[]; status: ReadonlyMap<string, string>; query: string; nowMs: number }): HomeLayout {
  const { rows, status, query, nowMs } = input
  const automations = summarise(rows, status, nowMs)
  if (query.trim()) {
    const hits = rows.filter((r) => matchesQuery(r, query)).sort(newestFirst)
    return {
      pinned: [],
      automations,
      conversations: [],
      search: { conversations: hits.filter((r) => r.kind === 'conversation'), automations: hits.filter((r) => r.kind === 'automation') }
    }
  }
  return {
    pinned: rows.filter((r) => r.pinned).sort(newestFirst),
    automations,
    conversations: rows.filter((r) => r.kind === 'conversation' && !r.pinned).sort(newestFirst),
    search: null
  }
}

export type SegmentKey = 'all' | AutomationSegment

export const SEGMENTS: readonly { key: SegmentKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'webhook', label: 'Webhook' },
  { key: 'cron', label: 'Cron' },
  { key: 'kanban', label: 'Kanban' },
  { key: 'other', label: 'Other' }
]

export interface AutomationsView {
  rows: ListedSession[]
  /** Loaded Automation rows older than the window in the current segment ("Show older (n)"). */
  older: number
  /** Count per segment over what is shown (the window, or everything once older is shown). */
  counts: Record<SegmentKey, number>
  /** Segments to offer: All, plus every other one with a count above 0 (AC-C8). */
  segments: { key: SegmentKey; label: string; count: number }[]
  /** The segment actually applied (a chosen segment whose count fell to 0 falls back to All). */
  segment: SegmentKey
}

/** The Automations screen (A.5): pinned first, then newest; 7-day window unless older is shown. */
export function automationsView(input: { rows: readonly ListedSession[]; segment: SegmentKey; showOlder: boolean; nowMs: number }): AutomationsView {
  const autos = input.rows.filter((r) => r.kind === 'automation')
  const visible = input.showOlder ? autos : autos.filter((r) => inWindow(r.lastActive, input.nowMs))
  const counts: Record<SegmentKey, number> = { all: visible.length, webhook: 0, cron: 0, kanban: 0, other: 0 }
  for (const r of visible) counts[r.segment] += 1
  const segments = SEGMENTS.filter((x) => x.key === 'all' || counts[x.key] > 0).map((x) => ({ ...x, count: counts[x.key] }))
  const segment = segments.some((x) => x.key === input.segment) ? input.segment : 'all'
  const inSeg = (r: ListedSession) => segment === 'all' || r.segment === segment
  const rows = visible.filter(inSeg).sort((a, b) => Number(b.pinned) - Number(a.pinned) || newestFirst(a, b))
  const older = input.showOlder ? 0 : autos.filter((r) => inSeg(r) && !inWindow(r.lastActive, input.nowMs)).length
  return { rows, older, counts, segments, segment }
}

/**
 * D8.1: the label as drawn on screen. An unknown source reads "Other" only; the raw `source`
 * value is never shown (it stays in the row's accessibility label).
 */
export function shownLabel(label: string): string {
  return label.split(' · ')[0] ?? ''
}

/** "27 this week · Webhook: A6 push notifications progress", or "Nothing this week". */
export function automationsMeta(s: AutomationsSummary): string {
  if (!s.latest) return 'Nothing this week'
  return `${s.count} this week · ${shownLabel(s.latest.label)}: ${s.latest.title || untitled(s.latest.label)}`
}

/** A row's title, or "Untitled <label> run" when the session has none (A.5). */
export function untitled(label: string): string {
  return `Untitled ${(label.split(' · ')[0] || 'Other').toLowerCase()} run`
}

/** AC-C18: "Automations, 27 this week, latest Webhook A6 push…, 3 h, 1 waiting on you". */
export function automationsA11y(s: AutomationsSummary, age: string): string {
  const parts = ['Automations']
  if (s.latest) parts.push(`${s.count} this week`, `latest ${s.latest.label} ${s.latest.title || untitled(s.latest.label)}`)
  else parts.push('Nothing this week')
  if (age) parts.push(age)
  if (s.waiting > 0) parts.push(`${s.waiting} waiting on you`)
  return parts.join(', ')
}

/** Every loaded Automation row per profile, any age (the face sheet's "<Agent>'s automations (n)"). */
export function automationsByProfile(rows: readonly ListedSession[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of rows) if (r.kind === 'automation') out.set(r.profile, (out.get(r.profile) ?? 0) + 1)
  return out
}
