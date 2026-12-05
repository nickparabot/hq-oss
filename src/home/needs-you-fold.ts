/**
 * D7c item 3 (Kuda 2026-11-02: "I have a lot of cards that need me but I don't want to address
 * this moment and don't want to snooze"): Home's Needs you folds. A view preference on this phone
 * only. It never snoozes, answers or hides anything on a backend, and it never changes a count or
 * a badge: the header, the greeting, the launcher badge and every push still count every item.
 *
 * Rules:
 *  - Remembered per backend on this phone. With no choice stored, it starts open while 3 or fewer
 *    cards wait, folded above that.
 *  - Open shows the first 3 cards (high risk first: the AC-21 order) and "Show all N".
 *  - Folded shows one summary row ("12 waiting · 3 high risk", the faces of who is waiting).
 *  - Safety (the rule we chose): a high-risk item that was not there when the section was folded
 *    re-opens it, once. Folding again records it as seen, so the same item doesn't re-open it
 *    again. The summary also names the high-risk count in the risk colour whenever there is one.
 *    The seen list is stored with the fold, so this also holds across app restarts.
 */
import * as SecureStore from 'expo-secure-store'
import { useEffect, useState, useSyncExternalStore } from 'react'

import type { SettingStore } from '../settings/screenshots'

/** Cards shown while open, before "Show all". Also the default-open threshold. */
export const NEEDS_YOU_CAP = 3
const PREFIX = 'hq.home.needsYouFold.v1.'
/** Bound what we store: the newest high-risk keys only (a key is ~40 chars). */
const MAX_SEEN = 50

export interface FoldState {
  folded: boolean
  /** High-risk keys present when the user last folded the section. */
  seenHigh: string[]
}

/** SecureStore keys allow [A-Za-z0-9._-] only. */
export function foldKey(backendId: string): string {
  return PREFIX + backendId.replace(/[^A-Za-z0-9._-]/g, '_')
}

export function createFoldStore(store: SettingStore) {
  const cache = new Map<string, FoldState | null>()
  // With no stored choice the section folds by count; the high-risk keys present when that
  // default fold was first drawn are its "seen" list (this run only).
  const baseline = new Map<string, string[]>()
  const listeners = new Set<() => void>()
  let version = 0
  const emit = () => {
    version++
    for (const fn of listeners) fn()
  }
  return {
    /** undefined: not loaded yet; null: no choice stored. */
    peek(backendId: string): FoldState | null | undefined {
      return cache.get(backendId)
    },
    async load(backendId: string): Promise<FoldState | null> {
      if (cache.has(backendId)) return cache.get(backendId) ?? null
      let value: FoldState | null = null
      try {
        const raw = await store.getItemAsync(foldKey(backendId))
        const parsed = raw ? (JSON.parse(raw) as Partial<FoldState>) : null
        if (parsed && typeof parsed.folded === 'boolean') value = { folded: parsed.folded, seenHigh: Array.isArray(parsed.seenHigh) ? parsed.seenHigh.filter((k): k is string => typeof k === 'string') : [] }
      } catch {
        value = null
      }
      // A set() that landed while we read wins.
      if (!cache.has(backendId)) cache.set(backendId, value)
      emit()
      return cache.get(backendId) ?? null
    },
    async set(backendId: string, value: FoldState): Promise<void> {
      const v = { folded: value.folded, seenHigh: value.seenHigh.slice(-MAX_SEEN) }
      cache.set(backendId, v)
      emit()
      await store.setItemAsync(foldKey(backendId), JSON.stringify(v)).catch(() => undefined)
    },
    baseline(backendId: string): string[] | undefined {
      return baseline.get(backendId)
    },
    setBaseline(backendId: string, keys: readonly string[]) {
      baseline.set(backendId, [...keys])
      emit()
    },
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    version: () => version
  }
}

export type FoldStore = ReturnType<typeof createFoldStore>

export const needsYouFold = createFoldStore(SecureStore)

/** Folded before the safety rule: the stored choice, else folded above NEEDS_YOU_CAP cards. */
export function defaultFolded(stored: FoldState | null | undefined, cards: number): boolean {
  return stored ? stored.folded : cards > NEEDS_YOU_CAP
}

/** High-risk keys not in `seen`: any one re-opens a folded section. */
export function unseenHigh(seen: readonly string[] | undefined, highKeys: readonly string[]): string[] {
  if (!seen) return []
  const set = new Set(seen)
  return highKeys.filter((k) => !set.has(k))
}

/**
 * The section's fold for one backend. `highKeys` are the high-risk entries shown now, `cards` all
 * cards shown now. Returns whether it is folded, how many cards to draw, and the toggles.
 */
export function useNeedsYouFold(backendId: string, highKeys: readonly string[], cards: number, store: FoldStore = needsYouFold) {
  useSyncExternalStore(store.subscribe, store.version)
  const stored = store.peek(backendId)
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    if (stored === undefined) void store.load(backendId)
  }, [store, backendId, stored])
  const loaded = stored !== undefined
  const byDefault = loaded && !stored && cards > NEEDS_YOU_CAP
  const base = store.baseline(backendId)
  const seen = stored?.folded ? stored.seenHigh : byDefault ? base : undefined
  const fresh = unseenHigh(seen, highKeys).length > 0
  const highSig = highKeys.join('\n')
  useEffect(() => {
    // The default fold's first draw: what is there now counts as seen.
    if (byDefault && !base) store.setBaseline(backendId, highSig ? highSig.split('\n') : [])
  }, [byDefault, base, store, backendId, highSig])
  useEffect(() => {
    // Safety: a new high-risk item while folded re-opens the section, once (and it stays open).
    if (fresh) void store.set(backendId, { folded: false, seenHigh: seen ?? [] })
    // `seen` is derived from stored / base, both of which change identity only on a store emit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, store, backendId])
  // Until the stored choice is read, show the count default (no flash of a long list).
  const folded = !fresh && (loaded ? defaultFolded(stored, cards) : cards > NEEDS_YOU_CAP)
  const toggle = () => {
    setShowAll(false)
    void store.set(backendId, { folded: !folded, seenHigh: folded ? (seen ?? []) : [...highKeys] })
  }
  const limit = folded ? 0 : showAll ? cards : Math.min(cards, NEEDS_YOU_CAP)
  return { loaded, folded, limit, showAll, setShowAll, toggle }
}
