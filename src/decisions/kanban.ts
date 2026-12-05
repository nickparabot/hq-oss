/**
 * Kanban `needs_input` items for Inbox v0 (PRD D-8, AC-24, AC-25, AC-27), read straight from the
 * stock Kanban plugin API of the foreground backend. No connector change: every route is already
 * on the hq.ourhost.example allowlist (GET boards / board / tasks/<id>, POST tasks/<id>/comments,
 * PATCH tasks/<id>).
 *
 *  - list(): every board's `blocked` column, cards whose block_kind is `needs_input`. The reason
 *    is the latest `blocked` event's payload (the task row has no reason column); fetched per card,
 *    capped.
 *  - answer(): AC-25. Re-read the card first: if it is no longer blocked it was answered elsewhere
 *    (AC-27, nothing posted). Then comment `Decision via HQ (<owner label>, <UTC time>): <answer>`,
 *    then unblock. A failed step leaves the item with Retry; a retry never posts the comment twice.
 */
import type { DeviceClient } from '../backends/client'

export const MAX_BOARDS = 20
export const MAX_ITEMS = 40
const MAX_REASON = 8000
const MAX_ANSWER = 4000

export interface NeedsInputItem {
  board: string
  taskId: string
  title: string
  assignee: string
  /** The worker's block reason (agent's words). */
  reason: string
  /** Epoch seconds the card was blocked (or created), for age and ordering. */
  blockedAt: number
  options: ParsedOptions | null
}

export interface ParsedOptions {
  options: { key: string; text: string }[]
  recommended: string | null
  /** The reason minus the Options block, for display. */
  prompt: string
}

/**
 * AC-24: a block of exactly this shape anywhere in the reason renders as buttons.
 *   Options:
 *   - A: <text>
 *   - B: <text>
 *   Recommended: A
 * Anything else (one option, a Recommended that names no option, junk lines inside) → null.
 */
export function parseOptions(reason: string): ParsedOptions | null {
  const lines = reason.replace(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((l) => l.trim() === 'Options:')
  if (start < 0) return null
  const options: { key: string; text: string }[] = []
  let i = start + 1
  for (; i < lines.length; i++) {
    const m = /^\s*-\s+([A-Z]):\s+(.+?)\s*$/.exec(lines[i])
    if (!m) break
    if (options.some((o) => o.key === m[1])) return null
    options.push({ key: m[1], text: m[2].slice(0, 500) })
  }
  if (options.length < 2) return null
  const rec = /^\s*Recommended:\s+([A-Z])\s*$/.exec(lines[i] ?? '')
  if (!rec || !options.some((o) => o.key === rec[1])) return null
  const prompt = [...lines.slice(0, start), ...lines.slice(i + 1)].join('\n').trim()
  return { options, recommended: rec[1], prompt }
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function s(v: unknown, max = 500): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}
function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

const ID = /^[A-Za-z0-9_-]{1,64}$/

/** The latest `blocked` event's reason and time, from GET /tasks/<id>. */
export function blockedReason(task: unknown): { reason: string; at: number } {
  const events = Array.isArray(obj(task).events) ? (obj(task).events as unknown[]) : []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = obj(events[i])
    if (e.kind !== 'blocked') continue
    let payload = e.payload
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload) as unknown
      } catch {
        payload = {}
      }
    }
    return { reason: s(obj(payload).reason, MAX_REASON), at: n(e.created_at) }
  }
  return { reason: '', at: 0 }
}

type KanbanApi = Pick<DeviceClient, 'kanbanBoards' | 'kanbanBoard' | 'kanbanTask' | 'kanbanComment' | 'kanbanUnblock'>

/** needs_input cards across the backend's boards, oldest first. */
export async function listNeedsInput(api: KanbanApi): Promise<NeedsInputItem[]> {
  const raw = obj(await api.kanbanBoards())
  const boards = (Array.isArray(raw.boards) ? raw.boards : [])
    .map((b) => s(obj(b).slug, 64))
    .filter((slug) => ID.test(slug))
    .slice(0, MAX_BOARDS)
  const cards: { board: string; task: Record<string, unknown> }[] = []
  for (const board of boards) {
    const cols = obj(await api.kanbanBoard(board)).columns
    for (const col of Array.isArray(cols) ? cols : []) {
      if (obj(col).name !== 'blocked') continue
      for (const t of Array.isArray(obj(col).tasks) ? (obj(col).tasks as unknown[]) : []) {
        const task = obj(t)
        if (task.block_kind === 'needs_input' && ID.test(s(task.id, 64))) cards.push({ board, task })
      }
    }
  }
  const out: NeedsInputItem[] = []
  for (const { board, task } of cards.slice(0, MAX_ITEMS)) {
    const taskId = s(task.id, 64)
    let reason = { reason: '', at: 0 }
    try {
      reason = blockedReason(await api.kanbanTask(board, taskId))
    } catch {
      // Still listed: the title alone is enough to answer in free text.
    }
    out.push({
      board,
      taskId,
      title: s(task.title, 300) || taskId,
      assignee: s(task.assignee, 100),
      reason: reason.reason,
      blockedAt: reason.at || n(task.created_at),
      options: reason.reason ? parseOptions(reason.reason) : null
    })
  }
  return out.sort((a, b) => a.blockedAt - b.blockedAt)
}

/** The comment AC-25 posts. `at` is formatted in UTC. */
export function decisionComment(ownerLabel: string, at: Date, answer: string): string {
  const label = ownerLabel.replace(/[\r\n()]/g, ' ').trim().slice(0, 80) || 'HQ phone'
  const utc = at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace('T', ' ')
  return `Decision via HQ (${label}, ${utc}): ${answer}`
}

export type KanbanAnswerResult = { status: 'delivered' } | { status: 'superseded'; now: string } | { status: 'failed'; step: 'check' | 'comment' | 'unblock'; error: string }

/** Per-item delivery progress, so Retry resumes after the step that already succeeded. */
export interface KanbanAnswerProgress {
  commented: boolean
}

export async function answerNeedsInput(
  api: KanbanApi,
  item: Pick<NeedsInputItem, 'board' | 'taskId'>,
  answer: string,
  ownerLabel: string,
  progress: KanbanAnswerProgress,
  now: () => Date = () => new Date()
): Promise<KanbanAnswerResult> {
  const text = answer.trim().slice(0, MAX_ANSWER)
  if (!text) return { status: 'failed', step: 'check', error: 'An answer is required.' }
  if (!progress.commented) {
    try {
      const status = s(obj(obj(await api.kanbanTask(item.board, item.taskId)).task).status, 40)
      if (status !== 'blocked') return { status: 'superseded', now: status || 'gone' }
    } catch (error) {
      return { status: 'failed', step: 'check', error: msg(error) }
    }
    try {
      await api.kanbanComment(item.board, item.taskId, decisionComment(ownerLabel, now(), text), 'hq')
      progress.commented = true
    } catch (error) {
      return { status: 'failed', step: 'comment', error: msg(error) }
    }
  }
  try {
    await api.kanbanUnblock(item.board, item.taskId)
  } catch (error) {
    return { status: 'failed', step: 'unblock', error: msg(error) }
  }
  return { status: 'delivered' }
}

function msg(error: unknown): string {
  return (error instanceof Error ? error.message : 'failed').slice(0, 200)
}
