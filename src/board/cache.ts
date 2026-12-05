/**
 * The Board's per-backend cache (in memory only): the board list, the chosen board, the last
 * read of each board and of its Stuck view. Shown marked stale when a refresh fails (AC-57,
 * PRD 19.3: offline shows cached data, never an empty board). Wiped with the backend.
 *
 * Pure: no React Native imports.
 */
import type { BoardData, BoardRef, StuckItem } from './board'

export interface Read<T> {
  value: T
  /** Epoch ms of the read. */
  at: number
}

export interface BackendBoards {
  boards: Read<BoardRef[]> | null
  selected: string
  data: Record<string, Read<BoardData>>
  stuck: Record<string, Read<{ items: StuckItem[]; partial: boolean }>>
}

const EMPTY: BackendBoards = { boards: null, selected: '', data: {}, stuck: {} }

export class BoardCache {
  private map: ReadonlyMap<string, BackendBoards> = new Map()
  private readonly listeners = new Set<() => void>()
  private readonly epochs = new Map<string, number>()

  get(backendId: string): BackendBoards {
    return this.map.get(backendId) ?? EMPTY
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** A token to pass back to update(): a write that started before a wipe is dropped. */
  epoch(backendId: string): number {
    return this.epochs.get(backendId) ?? 0
  }

  update(backendId: string, epoch: number, fn: (cur: BackendBoards) => BackendBoards): void {
    if (this.epoch(backendId) !== epoch) return
    const next = new Map(this.map)
    next.set(backendId, fn(this.get(backendId)))
    this.map = next
    for (const l of this.listeners) l()
  }

  wipe(backendId: string): void {
    this.epochs.set(backendId, this.epoch(backendId) + 1)
    if (!this.map.has(backendId)) return
    const next = new Map(this.map)
    next.delete(backendId)
    this.map = next
    for (const l of this.listeners) l()
  }

  has(backendId: string): boolean {
    return this.map.has(backendId)
  }
}
