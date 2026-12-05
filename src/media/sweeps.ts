/**
 * When the plaintext media copies go (SR-MC-5, SR-MC-7; Anton D3 N-7). Pure: the file work is
 * injected (src/media/storage.ts), so the policy is testable without a file system.
 *
 *  - Background: every hq-view copy goes (a player or PdfRenderer read it; the lock cover follows
 *    background, A8).
 *  - Foreground: hq-view is swept AGAIN (anything written while HQ was off screen, e.g. a render
 *    that was still running), the hq-share copies older than 15 minutes go, and then an open viewer
 *    page is told to decrypt again (a video re-opens from a fresh hq-view copy, a PDF page renders
 *    again). The sweep runs before the listeners, so a fresh copy is never swept.
 *  - Other states (inactive: a system sheet or the notification shade) change nothing: the
 *    share sheet and the biometric prompt must not lose the file under them.
 */

export interface SweepIO {
  sweepView(): void
  sweepShare(): void
}

type Listener = () => void

const resumed = new Set<Listener>()

/** An open viewer page re-decrypts when HQ comes back to the foreground. Returns unsubscribe. */
export function onMediaResumed(fn: Listener): () => void {
  resumed.add(fn)
  return () => {
    resumed.delete(fn)
  }
}

/** app/_layout.tsx calls this on every AppState change. */
export function mediaAppState(state: string, io: SweepIO): void {
  if (state === 'background') {
    io.sweepView()
    return
  }
  if (state !== 'active') return
  io.sweepView()
  io.sweepShare()
  for (const fn of [...resumed]) {
    try {
      fn()
    } catch {
      // A page that failed to re-open shows its own Failed state.
    }
  }
}
