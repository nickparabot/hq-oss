/**
 * AC-32 "Read replies aloud": per device, off by default, stored in expo-secure-store with the
 * other device settings. When on, each finished assistant reply in the open chat is spoken by
 * the backend (/api/audio/speak) and played on the phone.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'

import type { SettingStore } from './screenshots'

export const READ_ALOUD_KEY = 'hq.settings.readAloud.v1'
const ON = 'on'

export interface ReadAloudSetting {
  /** Last known value (false until loaded). */
  readonly value: boolean
  load(): Promise<boolean>
  set(on: boolean): Promise<void>
  subscribe(fn: () => void): () => void
}

export function createReadAloudSetting(store: SettingStore): ReadAloudSetting {
  let value = false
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
        value = (await store.getItemAsync(READ_ALOUD_KEY)) === ON
      } catch {
        value = false
      }
      emit()
      return value
    },
    async set(on: boolean) {
      if (on) await store.setItemAsync(READ_ALOUD_KEY, ON)
      else await store.deleteItemAsync(READ_ALOUD_KEY).catch(() => undefined)
      value = on
      emit()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}

/** The current value, loaded once per mount. */
export function useReadAloud(setting: ReadAloudSetting): boolean {
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (!loaded) void setting.load().then(() => setLoaded(true))
  }, [setting, loaded])
  return useSyncExternalStore(
    (fn) => setting.subscribe(fn),
    () => setting.value
  )
}
