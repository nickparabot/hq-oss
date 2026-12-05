/**
 * App wiring for the Board (React Native only; the rules live in board.ts and cache.ts):
 * the per-backend cache, loads with stale-on-error, and the two writes (Comment, Unblock with
 * comment). The cache is wiped with its backend on every removal path (onBackendWiped).
 */
import { useSyncExternalStore } from 'react'

import { clientFor, onBackendWiped, registry } from '../backends'
import { BackendHttpError } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { decisionsState, refreshKanban } from '../decisions/store'
import { loadStuck, parseBoard, parseBoards, postComment, unblockWithComment, type WriteResult } from './board'
import { BoardCache, type BackendBoards } from './cache'

export const boardCache = new BoardCache()
/** Per-card Retry state for Unblock with comment: the comment is never posted twice. */
const progress = new Map<string, { commented: boolean }>()
onBackendWiped((id) => {
  boardCache.wipe(id)
  for (const k of [...progress.keys()]) if (k.startsWith(`${id}:`)) progress.delete(k)
})

export function useBoards(backendId: string): BackendBoards {
  return useSyncExternalStore(
    (fn) => boardCache.subscribe(fn),
    () => boardCache.get(backendId)
  )
}

/** The backend answered but has no Kanban (404): an empty state, not an error (README A9). */
export function isKanbanOff(error: unknown): boolean {
  return error instanceof BackendHttpError && error.status === 404
}

export function loadErrorText(error: unknown, host: string): string {
  if (error instanceof BackendHttpError && error.status === 404) return `Kanban isn't enabled on ${host}.`
  if (error instanceof BackendHttpError && error.status === 401) return `${host} refused this phone.`
  return `Couldn't reach ${host}.`
}

/** The board list, then the chosen board (the backend's current one by default). */
export async function loadBoardList(record: BackendRecord): Promise<string> {
  const epoch = boardCache.epoch(record.id)
  const boards = parseBoards(await clientFor(record).kanbanBoards())
  registry.patch(record.id, { kanban: true })
  let chosen = ''
  boardCache.update(record.id, epoch, (cur) => {
    const keep = boards.some((b) => b.slug === cur.selected)
    chosen = keep ? cur.selected : (boards.find((b) => b.current)?.slug ?? boards[0]?.slug ?? '')
    return { ...cur, boards: { value: boards, at: Date.now() }, selected: chosen }
  })
  return chosen
}

export async function loadBoard(record: BackendRecord, slug: string): Promise<void> {
  const epoch = boardCache.epoch(record.id)
  const data = parseBoard(await clientFor(record).kanbanBoard(slug))
  boardCache.update(record.id, epoch, (cur) => ({ ...cur, data: { ...cur.data, [slug]: { value: data, at: Date.now() } } }))
}

export async function loadStuckView(record: BackendRecord, slug: string): Promise<void> {
  const epoch = boardCache.epoch(record.id)
  const board = boardCache.get(record.id).data[slug]?.value
  if (!board) return
  const stuck = await loadStuck(clientFor(record), slug, board)
  boardCache.update(record.id, epoch, (cur) => ({ ...cur, stuck: { ...cur.stuck, [slug]: { value: stuck, at: Date.now() } } }))
}

export function selectBoard(record: BackendRecord, slug: string): void {
  boardCache.update(record.id, boardCache.epoch(record.id), (cur) => ({ ...cur, selected: slug }))
}

function owner(record: BackendRecord): string {
  return record.label || record.name || 'HQ phone'
}

export function comment(record: BackendRecord, slug: string, taskId: string, text: string): Promise<WriteResult> {
  return postComment(clientFor(record), slug, taskId, text, owner(record))
}

export async function unblock(record: BackendRecord, slug: string, taskId: string, text: string): Promise<WriteResult> {
  const key = `${record.id}:${slug}:${taskId}`
  const p = progress.get(key) ?? { commented: false }
  progress.set(key, p)
  const r = await unblockWithComment(clientFor(record), slug, taskId, text, owner(record), p)
  if (r.status !== 'failed') {
    progress.delete(key)
    // The card may have been in the Inbox (needs_input): let it drop out there too.
    if (decisionsState().backendId === record.id) void refreshKanban(record).catch(() => undefined)
  }
  return r
}

/** Retry after a failed unblock only re-sends what didn't go through. */
export function unblockCommented(record: BackendRecord, slug: string, taskId: string): boolean {
  return progress.get(`${record.id}:${slug}:${taskId}`)?.commented === true
}
