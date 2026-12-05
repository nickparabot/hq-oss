/**
 * R-BG-1 "Stay connected after leaving HQ": how long the socket stays up after the app leaves the
 * screen. Per device (expo-secure-store with the other device settings), default 2 minutes.
 *
 * Only a plain JS timer uses this value (src/chat/lifecycle.ts): no foreground service, no wake
 * lock, no permission. If the OS freezes JS first, the foreground probe recovers on return.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'

import type { SettingStore } from './screenshots'

export const BACKGROUND_GRACE_KEY = 'hq.settings.backgroundGrace.v1'

export interface GraceChoice {
  ms: number
  label: string
}

/** The only values the setting takes (Settings shows them in this order). */
export const GRACE_CHOICES: readonly GraceChoice[] = [
  { ms: 0, label: 'Off' },
  { ms: 60_000, label: '1 minute' },
  { ms: 120_000, label: '2 minutes' },
  { ms: 300_000, label: '5 minutes' }
]

export const DEFAULT_GRACE_MS = 120_000

export function graceLabel(ms: number): string {
  return GRACE_CHOICES.find((c) => c.ms === ms)?.label ?? GRACE_CHOICES.find((c) => c.ms === DEFAULT_GRACE_MS)!.label
}

/** Anything stored that is not one of the choices (old build, tampering) means the default. */
function parse(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_GRACE_MS
  const n = Number(raw)
  return GRACE_CHOICES.some((c) => c.ms === n) ? n : DEFAULT_GRACE_MS
}

export interface BackgroundGraceSetting {
  /** Last known value in ms (the default until loaded). Read synchronously when the app leaves. */
  readonly value: number
  load(): Promise<number>
  set(ms: number): Promise<void>
  subscribe(fn: () => void): () => void
}

export function createBackgroundGraceSetting(store: SettingStore): BackgroundGraceSetting {
  let value = DEFAULT_GRACE_MS
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const fn of listeners) fn()
  }
  return {
    get value() {
      return value
    },
    async load() {
      try {
        value = parse(await store.getItemAsync(BACKGROUND_GRACE_KEY))
      } catch {
        value = DEFAULT_GRACE_MS
      }
      emit()
      return value
    },
    async set(ms: number) {
      if (!GRACE_CHOICES.some((c) => c.ms === ms)) throw new Error('not a grace choice')
      await store.setItemAsync(BACKGROUND_GRACE_KEY, String(ms))
      value = ms
      emit()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}

/** The current value, loaded once per mount. */
export function useBackgroundGrace(setting: BackgroundGraceSetting): number {
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (!loaded) void setting.load().then(() => setLoaded(true))
  }, [setting, loaded])
  return useSyncExternalStore(
    (fn) => setting.subscribe(fn),
    () => setting.value
  )
}
