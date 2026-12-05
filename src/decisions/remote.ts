/**
 * Inbox v1 (AC-21, all backends): the open items of every paired backend that is not in the
 * foreground, read over REST from its connector (`GET /api/plugins/hq/inbox`) on open and on
 * refresh. The foreground backend stays live over its socket (src/decisions/store.ts).
 *
 * Items carry ids, kinds, tiers, profiles and ages; session prompts carry no text (the prompt is
 * read from the backend's socket once it is opened). In memory only, per backend; every removal
 * path wipes that backend's entry (SR-19, SR-24).
 */
import { useSyncExternalStore } from 'react'

import { clientFor, onBackendWiped } from '../backends'
import { BackendHttpError } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { parseInbox, type RemoteItem } from '../push/wire'
import { contentCache } from '../storage/content'

export interface RemoteInbox {
  items: RemoteItem[]
  /** 'unsupported' = the backend has no inbox route (older connector, or not on its edge allowlist). */
  error: null | 'unsupported' | 'unreachable'
  at: number
  /** AC-57: unreachable, so `items` is the last read from this epoch ms (stale). */
  staleAt?: number
}

const CACHE = 'inbox.remote'

let state: Record<string, RemoteInbox> = {}
const listeners = new Set<() => void>()

function set(id: string, value: RemoteInbox | null): void {
  const next = { ...state }
  if (value) next[id] = value
  else delete next[id]
  state = next
  for (const fn of listeners) fn()
}

onBackendWiped((id) => set(id, null))

export function useRemoteInboxes(): Record<string, RemoteInbox> {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => state
  )
}

/** Refresh every active backend except `foreground`. Never throws. */
export async function refreshRemote(all: readonly BackendRecord[], foreground: string | null): Promise<Record<string, RemoteInbox>> {
  const targets = all.filter((b) => b.status === 'active' && b.id !== foreground)
  for (const id of Object.keys(state)) if (!targets.some((t) => t.id === id)) set(id, null)
  await Promise.all(
    targets.map(async (b) => {
      try {
        const parsed = parseInbox(await clientFor(b).inbox())
        set(b.id, parsed ? { items: parsed.items, error: null, at: Date.now() } : { items: [], error: 'unsupported', at: Date.now() })
        if (parsed) void contentCache.set(b.id, CACHE, { at: Date.now(), items: parsed.items }).catch(() => undefined)
      } catch (error) {
        const status = error instanceof BackendHttpError ? error.status : 0
        const unsupported = status === 404 || status === 403
        const cached = unsupported ? null : await contentCache.get<{ at?: unknown; items?: unknown }>(b.id, CACHE).catch(() => null)
        if (cached && typeof cached.at === 'number' && Array.isArray(cached.items)) set(b.id, { items: cached.items as RemoteItem[], error: 'unreachable', at: Date.now(), staleAt: cached.at })
        else set(b.id, { items: [], error: unsupported ? 'unsupported' : 'unreachable', at: Date.now() })
      }
    })
  )
  return state
}
