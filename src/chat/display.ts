/**
 * What the chat list renders, built from the transcript (slice D3, README §5.6, PRD F11).
 *
 *  - Consecutive tool calls collapse into one ActivityGroup row per run of the turn (answer first,
 *    PRD 3.6): one-line rows with a duration, and "Show details" for today's per-tool detail.
 *  - A typed block from the connector (v1: a chart) is its own row, never folded into an activity
 *    group: it is the answer, not a step.
 *  - Agent-delivered files from the M1 media manifest are placed on the message that delivered
 *    them (AC-M1), never at the end or in a separate list.
 *
 * Pure: no React, no I/O.
 */
import type { MediaItem } from '../media/wire'
import { countMediaTags } from '../media/tags'
import type { ArtifactItem, AssistantItem, NoticeItem, ToolItem, TranscriptItem, UserItem } from './transcript'
import { toolLabel } from './tool-summary'

export type DisplayRow =
  | { kind: 'user'; id: string; item: UserItem }
  | { kind: 'assistant'; id: string; item: AssistantItem; media: MediaItem[] }
  | { kind: 'notice'; id: string; item: NoticeItem }
  | { kind: 'activity'; id: string; tools: ToolItem[] }
  /** A typed block from the connector (v1: a chart), drawn in place of the tool row it came from. */
  | { kind: 'artifact'; id: string; item: ArtifactItem }
  /** Files a tool delivered (TTS, image generation) with no reply after it yet. */
  | { kind: 'media'; id: string; media: MediaItem[] }

const ROW_KEY = /^r(\d+)$/

/** The state.db row id behind a transcript item, when it came from history (`r<row_id>`). */
export function rowIdOf(item: TranscriptItem): number | null {
  const m = ROW_KEY.exec(item.id)
  return m ? Number(m[1]) : null
}

function byMessageOrder(a: MediaItem, b: MediaItem): number {
  return a.message.index - b.message.index || a.ordinal - b.ordinal
}

/**
 * Anchor every manifest item to a transcript item id.
 *
 * 1. History items carry their row id, so an item whose `message.rowId` is in the transcript goes
 *    on that message. A tool message's files go on the next reply of the same turn (the answer
 *    that hands them over), or on the tool itself when no reply came yet.
 * 2. Messages of the live turn have no row id until the chat is reopened. Their files go on the
 *    live replies that carry `MEDIA:` tags, matched newest to newest; anything left goes on the
 *    newest reply. Reopening the chat puts every file on its exact message (AC-M24).
 *
 * Items whose message is outside the loaded window are left out (they appear with "Show earlier").
 */
export function placeMedia(items: readonly TranscriptItem[], media: readonly MediaItem[]): Map<string, MediaItem[]> {
  const out = new Map<string, MediaItem[]>()
  if (!media.length || !items.length) return out
  const add = (id: string, m: MediaItem) => {
    const list = out.get(id)
    if (list) list.push(m)
    else out.set(id, [m])
  }
  const byRow = new Map<number, number>()
  items.forEach((it, i) => {
    const r = rowIdOf(it)
    if (r !== null) byRow.set(r, i)
  })
  const minRow = Math.min(...[...byRow.keys()])
  const unplaced = new Map<number, MediaItem[]>()
  for (const m of [...media].sort(byMessageOrder)) {
    const at = byRow.get(m.message.rowId)
    if (at !== undefined) {
      add(anchorFrom(items, at), m)
      continue
    }
    // Older than the loaded window: shown once the user loads earlier messages.
    if (byRow.size && m.message.rowId < minRow) continue
    const list = unplaced.get(m.message.rowId)
    if (list) list.push(m)
    else unplaced.set(m.message.rowId, [m])
  }
  if (!unplaced.size) return out
  const live = items.filter((it): it is AssistantItem => it.kind === 'assistant' && rowIdOf(it) === null)
  const anyAssistant = [...items].reverse().find((it) => it.kind === 'assistant')
  const tagged = live.filter((it) => countMediaTags(it.text) > 0)
  const groups = [...unplaced.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list)
  // Newest group to newest tagged reply.
  for (let g = groups.length - 1, t = tagged.length - 1; g >= 0; g--, t--) {
    const target = t >= 0 ? tagged[t] : (live[live.length - 1] ?? anyAssistant)
    if (!target) break
    for (const m of groups[g]) add(target.id, m)
  }
  return out
}

/** A delivering message's own id, or for a tool: the reply after it in the same turn. */
function anchorFrom(items: readonly TranscriptItem[], at: number): string {
  const it = items[at]
  if (it.kind !== 'tool') return it.id
  for (let i = at + 1; i < items.length; i++) {
    const next = items[i]
    if (next.kind === 'user') break
    if (next.kind === 'assistant') return next.id
  }
  return it.id
}

/** Transcript items (oldest first) plus placed media → the rows the list renders (oldest first). */
export function displayRows(items: readonly TranscriptItem[], placed: ReadonlyMap<string, MediaItem[]> = new Map()): DisplayRow[] {
  const rows: DisplayRow[] = []
  let run: ToolItem[] = []
  const toolMedia: MediaItem[] = []
  const flush = () => {
    if (!run.length) return
    rows.push({ kind: 'activity', id: `g:${run[0].id}`, tools: run })
    if (toolMedia.length) rows.push({ kind: 'media', id: `m:${run[0].id}`, media: toolMedia.splice(0) })
    run = []
  }
  for (const it of items) {
    if (it.kind === 'tool') {
      run.push(it)
      const own = placed.get(it.id)
      if (own) toolMedia.push(...own)
      continue
    }
    flush()
    if (it.kind === 'user') rows.push({ kind: 'user', id: it.id, item: it })
    else if (it.kind === 'assistant') rows.push({ kind: 'assistant', id: it.id, item: it, media: placed.get(it.id) ?? [] })
    else if (it.kind === 'artifact') rows.push({ kind: 'artifact', id: it.id, item: it })
    else rows.push({ kind: 'notice', id: it.id, item: it })
  }
  flush()
  return rows
}

/** "2s", "1m 40s", "1h 3m" for a tool's duration in seconds. */
export function durationText(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return ''
  if (seconds < 1) return '<1s'
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

/** One line for a collapsed group: "3 steps · 1 failed · running". */
export function activitySummary(tools: readonly ToolItem[]): string {
  const failed = tools.filter((t) => t.status === 'error').length
  const running = tools.some((t) => t.status === 'running')
  const parts = [`${tools.length} step${tools.length === 1 ? '' : 's'}`]
  if (failed) parts.push(`${failed} failed`)
  if (running) parts.push('running')
  return parts.join(' · ')
}

/** Wall-clock seconds a run of steps has taken: the finished ones plus the one in flight. */
export function activitySeconds(tools: readonly ToolItem[], now: number): number {
  let total = 0
  for (const t of tools) {
    if (t.status === 'running') {
      if (t.startedAt !== undefined) total += Math.max(0, (now - t.startedAt) / 1000)
    } else if (t.durationS !== undefined) total += t.durationS
  }
  return total
}

export interface ActivityHead {
  running: boolean
  /** "Thinking" while a step runs, "Thought for 1m 40s" once the run is over. */
  title: string
  /** The step in flight while running, else how many steps there were. */
  detail: string
  /** The live clock while running; empty once the run is over (the title carries the total). */
  elapsed: string
  failed: number
}

/**
 * The single line a run of steps collapses to. While it runs the line names the step in flight, so
 * the header itself is the loading state; once the run is over the line is the time it took and the
 * steps stay behind a tap.
 */
export function activityHead(tools: readonly ToolItem[], now: number): ActivityHead {
  const failed = tools.filter((t) => t.status === 'error').length
  const running = tools.some((t) => t.status === 'running')
  const seconds = activitySeconds(tools, now)
  const blame = failed ? `${failed} failed` : ''
  if (running) {
    const live = [...tools].reverse().find((t) => t.status === 'running')
    const step = live ? (live.summary ? `${toolLabel(live.name)} · ${live.summary}` : toolLabel(live.name)) : ''
    return { running, title: 'Thinking', detail: [step, blame].filter(Boolean).join(' · '), elapsed: seconds > 0 ? durationText(seconds) : '', failed }
  }
  const steps = `${tools.length} step${tools.length === 1 ? '' : 's'}`
  return { running, title: `Thought for ${durationText(seconds)}`, detail: [steps, blame].filter(Boolean).join(' · '), elapsed: '', failed }
}
