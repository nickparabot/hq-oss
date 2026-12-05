/**
 * App lock (AC-56): optional fingerprint on open. Off by default for BYO backends (managed
 * defaults arrive with invites in phase (b)). Per device, in expo-secure-store.
 *
 *  - Turning it on or off needs a Class 3 fingerprint (the same prompt as the approve gate), so a
 *    borrowed unlocked phone can't quietly turn it off.
 *  - Locked on a cold start, and on coming back after LOCK_AFTER_MS in the background.
 *  - The lock hides the app; it does not replace the per-approval gate (AC-23), which stays.
 *  - Anton A8 N-1: while the lock is on, leaving the app (AppState background / inactive) puts up
 *    a blank cover at once (`hidden`), so the recents thumbnail shows nothing, and the window is
 *    held FLAG_SECURE (a screen-security hold, even with "Allow screenshots" on) while the app is
 *    locked, hidden or not yet loaded. The hold is released once the user is back and unlocked.
 *
 * Pure: storage, the prompt and the clock are injected; src/settings/index.ts wires them.
 */
import type { BiometricPromptText } from '../pairing/key-api'
import type { ScreenSecurity } from '../platform/screen-security'
import type { SettingStore } from './screenshots'

export const APP_LOCK_KEY = 'hq.settings.appLock.v1'
export const LOCK_AFTER_MS = 60_000

export interface AppLockState {
  loaded: boolean
  enabled: boolean
  locked: boolean
  /** N-1: the app is in the background with the lock on; the cover is up, blank. */
  hidden: boolean
}

export interface AppLock {
  state(): AppLockState
  subscribe(fn: () => void): () => void
  /** Read the setting; when on, the app starts locked (cold start). */
  load(): Promise<void>
  setEnabled(on: boolean): Promise<void>
  unlock(): Promise<void>
  /** AppState changes. */
  onAppState(state: string): void
}

export const LOCK_PROMPT: BiometricPromptText = { title: 'Unlock HQ', subtitle: 'Use your fingerprint', cancel: 'Cancel' }

export function createAppLock(deps: {
  store: SettingStore
  confirm: (p: BiometricPromptText) => Promise<void>
  now?: () => number
  /** N-1: held FLAG_SECURE while covered. Optional so pure tests can skip it. */
  screen?: Pick<ScreenSecurity, 'acquire'>
}): AppLock {
  const now = deps.now ?? (() => Date.now())
  let s: AppLockState = { loaded: false, enabled: false, locked: false, hidden: false }
  let leftAt: number | null = null
  let hold: { release: () => void } | null = null
  const listeners = new Set<() => void>()
  const syncHold = () => {
    const want = s.enabled && (s.locked || s.hidden)
    if (want && !hold && deps.screen) {
      const h = deps.screen.acquire()
      // A failed set leaves the cover up anyway; nothing to do but keep the hold.
      h.ready.catch(() => undefined)
      hold = h
    } else if (!want && hold) {
      hold.release()
      hold = null
    }
  }
  const set = (patch: Partial<AppLockState>) => {
    s = { ...s, ...patch }
    syncHold()
    for (const fn of listeners) fn()
  }
  return {
    state: () => s,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async load() {
      const raw = await deps.store.getItemAsync(APP_LOCK_KEY).catch(() => null)
      const enabled = raw === '1'
      set({ loaded: true, enabled, locked: enabled })
    },
    async setEnabled(on) {
      if (on === s.enabled) return
      await deps.confirm({ title: on ? 'Turn on app lock' : 'Turn off app lock', subtitle: 'Confirm with your fingerprint', cancel: 'Cancel' })
      await deps.store.setItemAsync(APP_LOCK_KEY, on ? '1' : '0')
      set({ enabled: on, locked: false, hidden: false })
    },
    async unlock() {
      if (!s.locked) return
      await deps.confirm(LOCK_PROMPT)
      leftAt = null
      set({ locked: false })
    },
    onAppState(state) {
      if (state === 'background' || state === 'inactive') {
        if (state === 'background' && leftAt === null) leftAt = now()
        // N-1: cover at once, before the recents thumbnail is taken.
        if (s.enabled && !s.hidden) set({ hidden: true })
        return
      }
      if (state !== 'active') return
      const away = leftAt === null ? 0 : now() - leftAt
      leftAt = null
      const lock = s.enabled && !s.locked && away >= LOCK_AFTER_MS
      if (lock || s.hidden) set({ hidden: false, ...(lock ? { locked: true } : {}) })
    }
  }
}
