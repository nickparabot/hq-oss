/**
 * Encrypted per-backend content cache (AC-54, AC-57, AC-65, SR-19): briefs, the last Inbox read,
 * recent transcripts. Only for content a backend sent, so the app can open offline.
 *
 *  - One 256-bit content key, random, held in expo-secure-store (Android: wrapped by an AES key in
 *    the Android Keystore; iOS: the Keychain, WHEN_UNLOCKED_THIS_DEVICE_ONLY, Anton A8 N-3). It never leaves secure storage
 *    except into memory for a read or write, and never reaches logs.
 *  - Each entry is AES-256-GCM with a fresh 96-bit nonce. The AAD binds the ciphertext to its
 *    backend and entry name, so a file copied to another name or backend fails to open.
 *  - Files live under the app's document directory (excluded from Auto Backup: allowBackup=false).
 *  - wipe(backendId) removes that backend's directory; every removal path calls it
 *    (src/backends/index.ts wipeLocalData). A wiped backend's late writes are dropped.
 *  - Anything that fails to decrypt or parse reads as "no cache" and is deleted.
 *
 * Pure: the file store and the secret store are injected (src/storage/content.ts wires them).
 */
import { gcm } from '@noble/ciphers/aes.js'

import { b64urlDecode, b64urlEncode, utf8 } from '../pairing/bytes'

export const CONTENT_KEY_NAME = 'hq.cache.key.v1'
const VERSION = 1
const NONCE_BYTES = 12
const KEY_BYTES = 32
/** Hard cap per entry (decrypted): the cache is small by design. */
export const MAX_ENTRY_BYTES = 2 * 1024 * 1024
/**
 * Mixed case on purpose: entry names carry connector ids straight (`prj_`, `brf_`, `dec_`,
 * `ask_`), and the connector mints them with `secrets.token_urlsafe` — base64url, so an id is
 * as often `prj_A1b2…` as `prj_a1b2…`. A lowercase-only guard here rejects a real project id and
 * takes the whole screen down with it (the app's half of the bug: `set` threw before its
 * `.catch` could attach). The guard is about path shape only — no leading dot, no separator.
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const BACKEND = /^[A-Za-z0-9_-]{1,64}$/

/** expo-secure-store options (only what the cache uses). */
export interface SecretOptions {
  keychainAccessible?: number
}

export interface SecretStore {
  getItemAsync(key: string, options?: SecretOptions): Promise<string | null>
  setItemAsync(key: string, value: string, options?: SecretOptions): Promise<void>
}

/** Raw bytes on disk, grouped by backend. Implementations must not follow paths outside it. */
export interface BlobStore {
  read(backendId: string, name: string): Promise<Uint8Array | null>
  write(backendId: string, name: string, bytes: Uint8Array): Promise<void>
  remove(backendId: string, name: string): Promise<void>
  removeBackend(backendId: string): Promise<void>
}

export interface ContentCacheDeps {
  secrets: SecretStore
  blobs: BlobStore
  /** Cryptographically secure random bytes. */
  random(length: number): Uint8Array
  /** Passed on every content-key read and write (Anton A8 N-3: WHEN_UNLOCKED_THIS_DEVICE_ONLY). */
  secretOptions?: SecretOptions
}

const decoder = new TextDecoder()

export class ContentCache {
  private readonly deps: ContentCacheDeps
  private keyPromise: Promise<Uint8Array> | null = null
  private readonly wiped = new Set<string>()
  private readonly chains = new Map<string, Promise<unknown>>()

  constructor(deps: ContentCacheDeps) {
    this.deps = deps
  }

  private key(): Promise<Uint8Array> {
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        const stored = await this.deps.secrets.getItemAsync(CONTENT_KEY_NAME, this.deps.secretOptions)
        if (stored) {
          const k = b64urlDecode(stored)
          if (k.length === KEY_BYTES) return k
        }
        const fresh = this.deps.random(KEY_BYTES)
        if (fresh.length !== KEY_BYTES) throw new Error('bad random')
        await this.deps.secrets.setItemAsync(CONTENT_KEY_NAME, b64urlEncode(fresh), this.deps.secretOptions)
        return fresh
      })()
      // A failed key read must not stick: the next call tries again.
      this.keyPromise.catch(() => {
        this.keyPromise = null
      })
    }
    return this.keyPromise
  }

  private static check(backendId: string, name: string): void {
    if (!BACKEND.test(backendId) || !NAME.test(name)) throw new Error('bad cache name')
  }

  private static aad(backendId: string, name: string): Uint8Array {
    return utf8(`hq-cache:v${VERSION}\n${backendId}\n${name}`)
  }

  /** Serialise writes per backend, so a wipe can't interleave with a write that started before it. */
  private chain<T>(backendId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(backendId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.chains.set(
      backendId,
      next.catch(() => undefined)
    )
    return next
  }

  async get<T>(backendId: string, name: string): Promise<T | null> {
    ContentCache.check(backendId, name)
    if (this.wiped.has(backendId)) return null
    const blob = await this.deps.blobs.read(backendId, name).catch(() => null)
    if (!blob) return null
    try {
      if (blob.length < 1 + NONCE_BYTES + 16 || blob[0] !== VERSION) throw new Error('bad blob')
      const nonce = blob.subarray(1, 1 + NONCE_BYTES)
      const plain = gcm(await this.key(), nonce, ContentCache.aad(backendId, name)).decrypt(blob.subarray(1 + NONCE_BYTES))
      return JSON.parse(decoder.decode(plain)) as T
    } catch {
      await this.deps.blobs.remove(backendId, name).catch(() => undefined)
      return null
    }
  }

  /**
   * Async even for the guard: a refused name has to be a rejection, so the `.catch` every caller
   * already hangs on this call actually runs. Thrown synchronously, it skips the `.catch` and the
   * failure surfaces as the screen's own load error (the "Couldn't load this project … bad cache
   * name" report). A cache that cannot write is a cache miss, never a failed screen.
   */
  async set(backendId: string, name: string, value: unknown): Promise<void> {
    ContentCache.check(backendId, name)
    await this.chain(backendId, async () => {
      if (this.wiped.has(backendId)) return
      const plain = utf8(JSON.stringify(value))
      if (plain.length > MAX_ENTRY_BYTES) throw new Error('cache entry too large')
      const nonce = this.deps.random(NONCE_BYTES)
      const ct = gcm(await this.key(), nonce, ContentCache.aad(backendId, name)).encrypt(plain)
      const out = new Uint8Array(1 + NONCE_BYTES + ct.length)
      out[0] = VERSION
      out.set(nonce, 1)
      out.set(ct, 1 + NONCE_BYTES)
      if (this.wiped.has(backendId)) return
      await this.deps.blobs.write(backendId, name, out)
    })
  }

  async remove(backendId: string, name: string): Promise<void> {
    ContentCache.check(backendId, name)
    await this.chain(backendId, () => this.deps.blobs.remove(backendId, name))
  }

  /** Every entry of a backend, now and for writes already queued (SR-19). */
  wipe(backendId: string): Promise<void> {
    if (!BACKEND.test(backendId)) return Promise.resolve()
    this.wiped.add(backendId)
    return this.chain(backendId, () => this.deps.blobs.removeBackend(backendId))
  }
}

/** In-memory BlobStore (tests, and the web QA build). */
export class MemoryBlobs implements BlobStore {
  readonly map = new Map<string, Uint8Array>()
  async read(b: string, n: string): Promise<Uint8Array | null> {
    return this.map.get(`${b}/${n}`) ?? null
  }
  async write(b: string, n: string, bytes: Uint8Array): Promise<void> {
    this.map.set(`${b}/${n}`, bytes)
  }
  async remove(b: string, n: string): Promise<void> {
    this.map.delete(`${b}/${n}`)
  }
  async removeBackend(b: string): Promise<void> {
    for (const k of [...this.map.keys()]) if (k.startsWith(`${b}/`)) this.map.delete(k)
  }
}
