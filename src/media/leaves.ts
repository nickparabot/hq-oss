/**
 * SR-MC-7 "This copy leaves HQ": the first Share or Save per backend shows a one-line sheet with
 * Continue and Cancel, plus "Don't show again", stored per device in expo-secure-store
 * (`hq.settings.mediaLeaves.v1`, declared in SECURE_KEYS so the first-launch wipe clears it).
 *
 * Stored value: `{"v":1,"never":bool,"seen":[backendId,...]}`. Only backend ids, never a file
 * name, path or media id (SR-MC-10).
 *
 * Pure: the store is injected (expo-secure-store in the app, a Map in tests).
 */
import type { SettingStore } from '../settings/screenshots'

export const MEDIA_LEAVES_KEY = 'hq.settings.mediaLeaves.v1'

/** The Security design's wording, verbatim (SR-MC-7). */
export const LEAVES_TITLE = 'This copy leaves HQ.'
export const LEAVES_BODY = "Other apps can read it, it isn't encrypted by HQ, and forgetting this backend or signing out won't delete it."

const MAX_SEEN = 64
const BACKEND = /^[A-Za-z0-9_-]{1,64}$/

interface Stored {
  never: boolean
  seen: string[]
}

export interface MediaLeavesSetting {
  /** True when Share or Save for this backend must show the sheet first. */
  needsNotice(backendId: string): Promise<boolean>
  /** Continue on the sheet: this backend is told; `dontShowAgain` turns the sheet off on this phone. */
  acknowledge(backendId: string, dontShowAgain: boolean): Promise<void>
  /** A forgotten backend is told again if it is paired again. */
  forget(backendId: string): Promise<void>
}

function parse(raw: string | null): Stored {
  try {
    const v = JSON.parse(raw ?? '') as { v?: unknown; never?: unknown; seen?: unknown }
    if (!v || v.v !== 1) return { never: false, seen: [] }
    const seen = Array.isArray(v.seen) ? v.seen.filter((s): s is string => typeof s === 'string' && BACKEND.test(s)).slice(-MAX_SEEN) : []
    return { never: v.never === true, seen }
  } catch {
    return { never: false, seen: [] }
  }
}

export function createMediaLeavesSetting(store: SettingStore): MediaLeavesSetting {
  let cache: Stored | null = null
  const load = async (): Promise<Stored> => {
    if (cache) return cache
    let raw: string | null = null
    try {
      raw = await store.getItemAsync(MEDIA_LEAVES_KEY)
    } catch {
      raw = null
    }
    cache = parse(raw)
    return cache
  }
  const save = async (next: Stored) => {
    cache = next
    await store.setItemAsync(MEDIA_LEAVES_KEY, JSON.stringify({ v: 1, never: next.never, seen: next.seen.slice(-MAX_SEEN) }))
  }
  return {
    async needsNotice(backendId) {
      const s = await load()
      return !s.never && !s.seen.includes(backendId)
    },
    async acknowledge(backendId, dontShowAgain) {
      if (!BACKEND.test(backendId)) throw new Error('bad backend id')
      const s = await load()
      const seen = s.seen.includes(backendId) ? s.seen : [...s.seen, backendId]
      await save({ never: s.never || dontShowAgain, seen })
    },
    async forget(backendId) {
      const s = await load()
      if (!s.seen.includes(backendId)) return
      await save({ never: s.never, seen: s.seen.filter((b) => b !== backendId) })
    }
  }
}
