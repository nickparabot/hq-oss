/**
 * Per-session drafts on the phone (AC-20e). Stored in expo-secure-store (Keystore-encrypted on
 * Android, SR-19), one key per backend + session, so they survive an app kill and a lost
 * session. Wiped with the backend: forgetBackend() and markRevoked() call wipeBackend, so every
 * removal path (Unpair, self-revoke from Devices, pairing cleanup, a confirmed 4403) gets it.
 *
 * Keys: hq.draft.v1.<backendId>.<sessionKey>, where sessionKey is the stored session id or
 * `new-<profile>` for a chat not created yet. An index key lists them so a wipe finds all.
 */
import type { KeyValueStore } from '../backends/store'

export const DRAFT_MAX_CHARS = 8000
const SAFE = /[^A-Za-z0-9._-]/g

export function draftKey(backendId: string, sessionKey: string): string {
  return `hq.draft.v1.${backendId.replace(SAFE, '_')}.${sessionKey.replace(SAFE, '_').slice(0, 96)}`
}

export function newChatKey(profile: string): string {
  return `new-${profile || 'default'}`
}

function indexKey(backendId: string): string {
  return `hq.draft.v1.${backendId.replace(SAFE, '_')}._index`
}

/**
 * Every write for a backend runs on one promise chain, so a debounced save can't race move() or
 * wipeBackend() and drop a key from the index (Security A3 N-6). Once a backend is wiped, later
 * saves for it are ignored (N-7: a save queued within the 400 ms debounce of a removal). Backend
 * ids are random per pairing, so a re-pair never hits the tombstone.
 */
export class DraftStore {
  private readonly kv: KeyValueStore
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly wiped = new Set<string>()
  constructor(kv: KeyValueStore) {
    this.kv = kv
  }

  async get(backendId: string, sessionKey: string): Promise<string> {
    if (this.wiped.has(backendId)) return ''
    try {
      return (await this.kv.getItemAsync(draftKey(backendId, sessionKey))) ?? ''
    } catch {
      return ''
    }
  }

  set(backendId: string, sessionKey: string, text: string): Promise<void> {
    return this.serial(backendId, () => this.write(backendId, sessionKey, text))
  }

  /** A new chat got its stored id: carry the draft over. */
  move(backendId: string, from: string, to: string): Promise<void> {
    return this.serial(backendId, async () => {
      const text = await this.get(backendId, from)
      if (!text) return
      await this.write(backendId, to, text)
      await this.write(backendId, from, '')
    })
  }

  wipeBackend(backendId: string): Promise<void> {
    // Tombstone first, synchronously: anything queued after this point is dropped.
    this.wiped.add(backendId)
    return this.serial(backendId, async () => {
      for (const key of await this.index(backendId)) {
        try {
          await this.kv.deleteItemAsync(key)
        } catch {
          // gone already
        }
      }
      await this.kv.deleteItemAsync(indexKey(backendId))
    })
  }

  private serial<T>(backendId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(backendId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const settled = next.then(
      () => undefined,
      () => undefined
    )
    this.chains.set(backendId, settled)
    void settled.then(() => {
      if (this.chains.get(backendId) === settled) this.chains.delete(backendId)
    })
    return next
  }

  private async write(backendId: string, sessionKey: string, text: string): Promise<void> {
    if (this.wiped.has(backendId)) return
    const key = draftKey(backendId, sessionKey)
    const value = text.slice(0, DRAFT_MAX_CHARS)
    if (!value.trim()) {
      await this.kv.deleteItemAsync(key)
      await this.updateIndex(backendId, (keys) => keys.filter((k) => k !== key))
      return
    }
    await this.kv.setItemAsync(key, value)
    await this.updateIndex(backendId, (keys) => (keys.includes(key) ? keys : [...keys, key]))
  }

  private async index(backendId: string): Promise<string[]> {
    try {
      const raw = await this.kv.getItemAsync(indexKey(backendId))
      const parsed = raw ? (JSON.parse(raw) as unknown) : []
      return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []
    } catch {
      return []
    }
  }

  private async updateIndex(backendId: string, fn: (keys: string[]) => string[]): Promise<void> {
    const before = await this.index(backendId)
    const after = fn(before)
    if (after.length === before.length && after.every((k, i) => k === before[i])) return
    if (after.length) await this.kv.setItemAsync(indexKey(backendId), JSON.stringify(after))
    else await this.kv.deleteItemAsync(indexKey(backendId))
  }
}
