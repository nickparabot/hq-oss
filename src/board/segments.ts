/**
 * Board segments and card status lines (redesign README §5.6, slice D5; mockup 04). Pure, no React.
 *
 * The By status view (AC-46, the default) is a SegmentedControl: Blocked · Running · Ready · Done.
 * Every Kanban column lands in exactly one segment, so the three open segments add up to the
 * "N open cards" subline and Done carries its own count (the mockup's 41-vs-21 defect, README §6):
 *
 *   Blocked  blocked
 *   Running  running, review            (someone is on it)
 *   Ready    ready, todo, triage, scheduled and any unknown column (not started yet)
 *   Done     done                       (hidden until chosen: PRD 8.3 "Done collapsed")
 *
 * A card's status line says who is waiting on whom, in words: "Needs your input · 2 d",
 * "Linus is working · 1 h", "Waiting on 2 cards · 3 d".
 */
import { age, BLOCK_KIND_TEXT, COLUMN_ORDER, COLUMN_TITLE, type BoardData, type CardSummary } from './board'

export const SEGMENT_KEYS = ['blocked', 'running', 'ready', 'done'] as const
export type SegmentKey = (typeof SEGMENT_KEYS)[number]

export const SEGMENT_TITLE: Record<SegmentKey, string> = {
  blocked: 'Blocked',
  running: 'Running',
  ready: 'Ready',
  done: 'Done'
}

const RUNNING = new Set(['running', 'review'])

export function segmentOf(status: string): SegmentKey {
  if (status === 'blocked') return 'blocked'
  if (status === 'done') return 'done'
  if (RUNNING.has(status)) return 'running'
  return 'ready'
}

/** Cards per segment, in workflow column order (the board's own order inside a column). */
export function bySegment(board: BoardData): Record<SegmentKey, CardSummary[]> {
  const out: Record<SegmentKey, CardSummary[]> = {
    blocked: [],
    running: [],
    ready: [],
    done: []
  }
  // Inside Ready, cards about to start (ready) come before todo, triage and scheduled.
  const rank = new Map<string, number>(COLUMN_ORDER.map((c, i) => [c, c === 'ready' ? -1 : i]))
  const cols = [...board.columns].sort((a, b) => (rank.get(a.name) ?? 99) - (rank.get(b.name) ?? 99))
  for (const col of cols) for (const c of col.cards) out[segmentOf(c.status || col.name)].push(c)
  return out
}

export function openCount(seg: Record<SegmentKey, CardSummary[]>): number {
  return seg.blocked.length + seg.running.length + seg.ready.length
}

/** The first open segment with cards (Blocked first); Blocked when nothing is open. */
export function defaultSegment(seg: Record<SegmentKey, CardSummary[]>): SegmentKey {
  return (['blocked', 'running', 'ready'] as const).find((k) => seg[k].length > 0) ?? 'blocked'
}

export type LineTone = 'waiting' | 'risk' | 'quiet' | 'ok'

export interface StatusLine {
  /** "Needs your input", "Linus is working". */
  text: string
  /** "2 d"; empty when the backend sent no time. */
  age: string
  /** Progress and comments ("2/5 done", "3 comments"); empty parts dropped. */
  extra: string[]
  tone: LineTone
}

/** The time a card has been in its current state, as far as the summary tells. */
export function sinceOf(card: CardSummary): number {
  return card.status === 'done' ? card.completedAt : card.startedAt || card.createdAt
}

/**
 * The words for a card's state. `nameOf` turns a profile into its display name ("linus" -> "Linus").
 * Needs input is the only amber line: it is the one state that waits on the operator.
 */
export function statusLine(card: CardSummary, now: number, nameOf: (profile: string) => string): StatusLine {
  const who = card.assignee ? nameOf(card.assignee) : ''
  const extra = [card.progress ? `${card.progress.done}/${card.progress.total} done` : '', card.comments ? `${card.comments} comment${card.comments === 1 ? '' : 's'}` : ''].filter(Boolean)
  const line = (text: string, tone: LineTone): StatusLine => ({
    text,
    age: age(sinceOf(card), now),
    extra,
    tone
  })
  switch (card.status) {
    case 'blocked':
      if (card.blockKind === 'needs_input') return line('Needs your input', 'waiting')
      if (card.blockKind === 'capability' || card.blockKind === 'transient') return line(BLOCK_KIND_TEXT[card.blockKind], 'risk')
      return line(BLOCK_KIND_TEXT[card.blockKind] ?? 'Blocked', 'quiet')
    case 'running':
      return line(who ? `${who} is working` : 'Running', 'quiet')
    case 'review':
      return line('In review', 'quiet')
    case 'ready':
      return line(who ? `Ready for ${who}` : 'Ready, unassigned', 'quiet')
    case 'todo':
      return line(card.parents ? `Waiting on ${card.parents} card${card.parents === 1 ? '' : 's'}` : 'To do', 'quiet')
    case 'triage':
      return line('In triage', 'quiet')
    case 'scheduled':
      return line('Scheduled', 'quiet')
    case 'done':
      return line('Done', 'ok')
    default:
      return line(COLUMN_TITLE[card.status] ?? card.status, 'quiet')
  }
}

/** "Needs your input · 2 d · 1/3 done" */
export function statusText(l: StatusLine): string {
  return [l.text, l.age, ...l.extra].filter(Boolean).join(' · ')
}
