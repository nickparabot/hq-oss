/**
 * Sockets per backend (AC-9, PRD 5.3, G6).
 *
 *  - The foreground backend holds the one socket.
 *  - Switching away from a backend whose turn is still streaming keeps that socket open until the
 *    turn ends, so the reply isn't cut off: at most 2 sockets. A third backend closes the older
 *    draining one first.
 *  - Switching back to the draining backend makes it the foreground again (no reconnect).
 *  - Closing one backend (forget, revoke) closes only that backend's socket.
 *  - Nothing keeps a socket in the background past the grace (R-BG-1): when it runs out, the app
 *    layer (src/chat/lifecycle.ts) suspends the foreground and drops the draining one.
 *
 * Pure: entries are opened by an injected factory.
 */
export interface PoolEntry {
  readonly backendId: string
  /** A turn is streaming on this backend right now. */
  streaming(): boolean
  /** Called on every change that may end streaming. Returns an unsubscribe. */
  watch(fn: () => void): () => void
  dispose(): void
}

export const MAX_SOCKETS = 2

export class SocketPool<E extends PoolEntry> {
  private fg: E | null = null
  private draining: E | null = null
  private unwatch: (() => void) | null = null
  private readonly listeners = new Set<() => void>()

  foreground(): E | null {
    return this.fg
  }

  second(): E | null {
    return this.draining
  }

  /** Every open entry (1 or 2). */
  all(): E[] {
    return [this.fg, this.draining].filter((e): e is E => !!e)
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(): void {
    for (const fn of this.listeners) fn()
  }

  /** The foreground entry for this backend, opening it (via `open`) if needed. */
  acquire(backendId: string, open: () => E): E {
    if (this.fg?.backendId === backendId) return this.fg
    const old = this.fg
    if (this.draining?.backendId === backendId) {
      // Back to the backend that was finishing a turn: promote it, no new socket.
      this.fg = this.dropDraining(false)
    } else {
      this.fg = open()
    }
    if (old) this.demote(old)
    this.emit()
    return this.fg as E
  }

  private demote(old: E): void {
    if (!old.streaming()) {
      old.dispose()
      return
    }
    // Cap 2: an older draining socket goes first.
    this.dropDraining(true)
    this.draining = old
    this.unwatch = old.watch(() => {
      if (this.draining === old && !old.streaming()) {
        this.dropDraining(true)
        this.emit()
      }
    })
  }

  private dropDraining(dispose: boolean): E | null {
    const d = this.draining
    this.unwatch?.()
    this.unwatch = null
    this.draining = null
    if (d && dispose) d.dispose()
    return d
  }

  /** Drop the draining socket (the background grace ran out, R-BG-1). */
  dropSecond(): void {
    if (!this.draining) return
    this.dropDraining(true)
    this.emit()
  }

  /** Close this backend's socket only (or every socket with no id). */
  close(backendId?: string): void {
    let changed = false
    if (this.draining && (!backendId || this.draining.backendId === backendId)) {
      this.dropDraining(true)
      changed = true
    }
    if (this.fg && (!backendId || this.fg.backendId === backendId)) {
      const f = this.fg
      this.fg = null
      f.dispose()
      changed = true
    }
    if (changed) this.emit()
  }
}
