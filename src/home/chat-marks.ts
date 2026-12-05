/**
 * Phone-local chat marks (HQ v2 chats spec A.3 C-10, A.7 C-4): per backend, two small id lists.
 *
 *  - pins: chats pinned on this phone, of either kind (at most PIN_MAX). The gateway contract has
 *    no pin method, so pins never leave the device.
 *  - continued: Automation chats the user replied to from this phone ("continued by you"). From
 *    then on they list as Conversations on this phone only (chat-kind.ts rule 2).
 *
 * Both live in expo-secure-store (Keystore-encrypted on Android, SR-19), one key per backend and
 * list, and are wiped with the backend on every removal path (backends/index.ts wipeLocalData:
 * unpair, revoke, Delete my data). Writes for a backend run on one promise chain so two quick
 * toggles can't drop each other, and a wiped backend ignores later writes (as drafts.ts does).
 *
 * Also here: an in-memory map of each listed session's `source`, filled by Home's loads, so the
 * chat screen can show its kind chip and decide whether a reply "continues" an Automation. It is
 * never written to storage and is wiped with the backend.
 */
import * as SecureStore from 'expo-secure-store'
import { useEffect, useSyncExternalStore } from 'react'

import type { KeyValueStore } from '../backends/store'
import { kindOfSource } from './chat-kind'

export const PIN_MAX = 20
/** Continued ids kept per backend (oldest dropped first). Ids are ~40 chars. */
export const CONTINUED_MAX = 200

export interface ChatMarks {
  pins: readonly string[]
  continued: readonly string[]
}

type List = keyof ChatMarks

const EMPTY: ChatMarks = { pins: [], continued: [] }
const SAFE = /[^A-Za-z0-9._-]/g

export function marksKey(backendId: string, list: List): string {
  return `hq.chatmarks.v1.${backendId.replace(SAFE, '_')}.${list}`
}

function parse(raw: string | null): string[] {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []
  } catch {
    return []
  }
}

export function createChatMarks(kv: KeyValueStore) {
  const cache = new Map<string, ChatMarks>()
  const loading = new Map<string, Promise<ChatMarks>>()
  const chains = new Map<string, Promise<unknown>>()
  const wiped = new Set<string>()
  const sources = new Map<string, Map<string, string | undefined>>()
  const listeners = new Set<() => void>()
  let version = 0
  const emit = () => {
    version++
    for (const fn of listeners) fn()
  }

  const serial = <T>(backendId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = chains.get(backendId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    chains.set(
      backendId,
      next.then(
        () => undefined,
        () => undefined
      )
    )
    return next
  }

  const load = (backendId: string): Promise<ChatMarks> => {
    const have = cache.get(backendId)
    if (have) return Promise.resolve(have)
    const inflight = loading.get(backendId)
    if (inflight) return inflight
    const p = (async () => {
      if (wiped.has(backendId)) return EMPTY
      let value: ChatMarks = EMPTY
      try {
        const [pins, continued] = await Promise.all([kv.getItemAsync(marksKey(backendId, 'pins')), kv.getItemAsync(marksKey(backendId, 'continued'))])
        value = { pins: parse(pins).slice(0, PIN_MAX), continued: parse(continued).slice(-CONTINUED_MAX) }
      } catch {
        value = EMPTY
      }
      // A write that landed while we read wins.
      if (!cache.has(backendId)) cache.set(backendId, value)
      loading.delete(backendId)
      emit()
      return cache.get(backendId) ?? value
    })()
    loading.set(backendId, p)
    return p
  }

  /** Apply `fn` to one list and persist it. Returns false when nothing changed. */
  const update = (backendId: string, list: List, fn: (ids: readonly string[]) => readonly string[]): Promise<boolean> =>
    serial(backendId, async () => {
      if (wiped.has(backendId)) return false
      const cur = await load(backendId)
      const before = cur[list]
      const after = fn(before)
      if (after.length === before.length && after.every((x, i) => x === before[i])) return false
      cache.set(backendId, { ...(cache.get(backendId) ?? cur), [list]: after })
      emit()
      try {
        if (after.length) await kv.setItemAsync(marksKey(backendId, list), JSON.stringify(after))
        else await kv.deleteItemAsync(marksKey(backendId, list))
      } catch {
        // Storage failed: the in-memory mark holds for this app run.
      }
      return true
    })

  const markContinued = (backendId: string, id: string): Promise<boolean> =>
    update(backendId, 'continued', (ids) => (ids.includes(id) ? ids : [...ids, id].slice(-CONTINUED_MAX)))

  return {
    /** undefined until loaded. */
    peek(backendId: string): ChatMarks | undefined {
      return cache.get(backendId)
    },
    load,

    /** Pin a chat. 'full' when PIN_MAX are pinned already ("Unpin one first"). */
    async pin(backendId: string, id: string): Promise<'ok' | 'full'> {
      const cur = await load(backendId)
      if (cur.pins.includes(id)) return 'ok'
      if (cur.pins.length >= PIN_MAX) return 'full'
      let full = false
      await update(backendId, 'pins', (ids) => {
        if (ids.includes(id)) return ids
        if (ids.length >= PIN_MAX) {
          full = true
          return ids
        }
        return [...ids, id]
      })
      return full ? 'full' : 'ok'
    },
    unpin(backendId: string, id: string): Promise<boolean> {
      return update(backendId, 'pins', (ids) => ids.filter((x) => x !== id))
    },
    /** C-10: the user sent something in this chat from this phone. */
    markContinued,
    /**
     * Archive: unpin and drop from the continued set (A.7). Returns what it removed, so Undo can
     * put it back exactly.
     */
    async forget(backendId: string, id: string): Promise<{ pinned: boolean; continued: boolean }> {
      const cur = await load(backendId)
      const was = { pinned: cur.pins.includes(id), continued: cur.continued.includes(id) }
      await update(backendId, 'pins', (ids) => ids.filter((x) => x !== id))
      await update(backendId, 'continued', (ids) => ids.filter((x) => x !== id))
      return was
    },
    async restore(backendId: string, id: string, was: { pinned: boolean; continued: boolean }): Promise<void> {
      if (was.pinned) await update(backendId, 'pins', (ids) => (ids.includes(id) || ids.length >= PIN_MAX ? ids : [...ids, id]))
      if (was.continued) await update(backendId, 'continued', (ids) => (ids.includes(id) ? ids : [...ids, id].slice(-CONTINUED_MAX)))
    },
    /** Pins whose session is gone from a full list load are dropped quietly (A.7). */
    prunePins(backendId: string, present: ReadonlySet<string>): Promise<boolean> {
      return update(backendId, 'pins', (ids) => ids.filter((x) => present.has(x)))
    },

    /** Home's loads remember each listed session's source (memory only). */
    rememberSources(backendId: string, rows: readonly { id: string; source?: string }[]): void {
      if (wiped.has(backendId)) return
      let m = sources.get(backendId)
      if (!m) sources.set(backendId, (m = new Map()))
      for (const r of rows) m.set(r.id, r.source)
    },
    /** `found: false` when no list this app run has carried the session. */
    sourceOf(backendId: string, id: string): { found: boolean; source?: string } {
      const m = sources.get(backendId)
      return m?.has(id) ? { found: true, source: m.get(id) } : { found: false }
    },
    /**
     * A prompt, steer or queued message left this phone in an existing chat (C-10). It marks the
     * chat continued unless its source is known to be a Conversation already. A chat whose
     * source this run hasn't seen (opened from a push before Home loaded) is marked too: the mark
     * only ever moves a row toward Conversations on this phone, for a chat the user wrote in.
     */
    async noteUserSent(backendId: string, id: string): Promise<void> {
      const known = sources.get(backendId)
      if (known?.has(id) && kindOfSource(known.get(id)) === 'conversation') return
      await markContinued(backendId, id)
    },

    wipeBackend(backendId: string): Promise<void> {
      wiped.add(backendId)
      cache.delete(backendId)
      sources.delete(backendId)
      emit()
      return serial(backendId, async () => {
        for (const list of ['pins', 'continued'] as const) {
          try {
            await kv.deleteItemAsync(marksKey(backendId, list))
          } catch {
            // gone already
          }
        }
      })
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

export type ChatMarksStore = ReturnType<typeof createChatMarks>

export const chatMarks: ChatMarksStore = createChatMarks(SecureStore)

/** This backend's marks, live. Empty lists until the store has loaded. */
export function useChatMarks(backendId: string, store: ChatMarksStore = chatMarks): ChatMarks & { loaded: boolean } {
  useSyncExternalStore(store.subscribe, store.version)
  const have = store.peek(backendId)
  useEffect(() => {
    if (!have) void store.load(backendId)
  }, [store, backendId, have])
  return { ...(have ?? EMPTY), loaded: !!have }
}
