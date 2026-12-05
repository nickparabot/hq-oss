/**
 * App lifecycle → socket lifecycle (G6 / AC-80 as amended by R-BG-1).
 *
 *  - Leaving the app starts a grace timer (Settings > "Stay connected after leaving HQ", default
 *    2 minutes). Only when it runs out are the sockets closed: the foreground one is suspended
 *    and the draining second one is dropped. Off = close at once, as before R-BG-1.
 *  - Coming back within the grace cancels the timer and keeps the same connection (no pause).
 *    Our own camera, pickers, share sheet, permission dialogs and the biometric prompt all take
 *    the app out of `active` for a few seconds; the grace covers them.
 *  - Coming back always calls `resume()`: after a suspend it redials now, and on a socket that
 *    survived it probes, because the OS may have frozen JS (and the timer) in the meantime.
 *
 * A plain JS timer only: no foreground service, wake lock or permission (G6 guard rails stay).
 * Pure, with injected timers, so the AppState sequences are unit-tested.
 */
export type AppStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension'

export interface LifecycleDeps {
  /** Grace in ms, read when the app leaves (so a changed setting applies next time). */
  graceMs(): number
  /** The grace ran out: close every socket (foreground suspend + drop the second). */
  suspend(): void
  /** The app is in front again. */
  resume(): void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export class BackgroundGrace {
  private readonly deps: LifecycleDeps
  private active: boolean
  private timer: unknown = null

  constructor(deps: LifecycleDeps, initial: AppStatus | null | undefined) {
    this.deps = deps
    this.active = (initial ?? 'active') === 'active'
  }

  /** The app is on screen (sockets may open). */
  get foreground(): boolean {
    return this.active
  }

  /** Off screen but still inside the grace: the sockets are still up. */
  get inGrace(): boolean {
    return !this.active && this.timer !== null
  }

  change(next: AppStatus): void {
    const isActive = next === 'active'
    if (isActive === this.active) return
    this.active = isActive
    if (!isActive) {
      const ms = Math.max(0, this.deps.graceMs())
      if (ms === 0) {
        this.deps.suspend()
        return
      }
      this.timer = (this.deps.setTimer ?? setTimeout)(() => {
        this.timer = null
        if (!this.active) this.deps.suspend()
      }, ms)
      return
    }
    this.cancel()
    this.deps.resume()
  }

  private cancel(): void {
    if (this.timer === null) return
    ;(this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = null
  }

  dispose(): void {
    this.cancel()
  }
}
