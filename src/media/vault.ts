/**
 * Encrypted media cache (SR-MC-5, extends SR-19 and the A8 ContentCache; PRD AC-M13, AC-M14).
 *
 *  - Stored only encrypted: AES-256-GCM in 1 MiB chunks, each with a fresh 96-bit nonce. The AAD
 *    binds backend, etag, chunk index and the final-chunk flag, so truncating, re-ordering or moving
 *    chunks to another entry fails to open. Partial downloads are encrypted too (no plaintext .part).
 *  - Its own 256-bit key, `hq.media.key.v1`, in expo-secure-store with the content key's options
 *    (WHEN_UNLOCKED_THIS_DEVICE_ONLY).
 *  - Keyed by backend + etag, never by the media id (ids expire after 24 h).
 *  - Caps: 500 MiB per backend, 1 GiB in total, least recently used out first; 30-day TTL.
 *  - wipe(backendId) removes a backend's entries now and drops its late writes; wipeAll() removes
 *    everything (first launch after install).
 *  - Anything that fails to open is deleted and reads as "not cached".
 *
 * Layout (relative to the store's root): <backendId>/<entry>/{meta.bin, index.bin, <n>.bin}. `entry`
 * is a hash of the etag, so no file name, path or id reaches the disk (SR-MC-10).
 *
 * Pure: the file store and the secret store are injected (src/media/storage.ts wires them).
 */
import { gcm } from '@noble/ciphers/aes.js'

import { b64urlDecode, b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import type { SecretOptions, SecretStore } from '../storage/vault'
import type { MediaKind } from './wire'

export const MEDIA_KEY_NAME = 'hq.media.key.v1'
export const MEDIA_CHUNK_PLAIN = 1024 * 1024
export const MEDIA_CAP_PER_BACKEND = 500 * 1024 * 1024
export const MEDIA_CAP_TOTAL = 1024 * 1024 * 1024
export const MEDIA_TTL_MS = 30 * 24 * 60 * 60 * 1000
const VERSION = 1
const NONCE = 12
const KEY_BYTES = 32
const BACKEND = /^[A-Za-z0-9_-]{1,64}$/

/** Files under one root. Names are the vault's own: `<backend>/<entry>/<name>`. */
export interface MediaFiles {
  read(backendId: string, entry: string, name: string): Promise<Uint8Array | null>
  write(backendId: string, entry: string, name: string, bytes: Uint8Array): Promise<void>
  removeEntry(backendId: string, entry: string): Promise<void>
  removeBackend(backendId: string): Promise<void>
  removeAll(): Promise<void>
  /** Entries of a backend, or of every backend when omitted. */
  entries(backendId?: string): Promise<{ backendId: string; entry: string }[]>
}

export interface MediaVaultDeps {
  secrets: SecretStore & { deleteItemAsync?(key: string, options?: SecretOptions): Promise<void> }
  files: MediaFiles
  random(length: number): Uint8Array
  now?(): number
  secretOptions?: SecretOptions
}

/** What the vault keeps next to the bytes. Encrypted like the chunks. */
export interface MediaMeta {
  kind: MediaKind
  /** The sniffed type of the stored bytes (SR-MC-2). */
  mime: string
  size: number
  chunks: number
  createdAt: number
  lastUsed: number
  /** Image pixels, when known (the tile reserves the aspect ratio). */
  width?: number
  height?: number
  /**
   * Images: animation frames counted over the WHOLE file at download (SR-MC-3). Absent on entries
   * stored before D3.1, which the controller re-checks from the bytes on the next read.
   */
  frames?: number
}

export class VaultError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultError'
  }
}

/** One download in progress. Chunks are sealed as they fill; abort deletes everything written. */
export interface VaultWriter {
  append(bytes: Uint8Array): Promise<void>
  /** Seal the last chunk and the meta. `size` must equal the bytes appended. */
  finish(meta: Omit<MediaMeta, 'chunks' | 'createdAt' | 'lastUsed' | 'size'>): Promise<MediaMeta>
  abort(): Promise<void>
}

export class MediaVault {
  private readonly deps: MediaVaultDeps
  private keyPromise: Promise<Uint8Array> | null = null
  /**
   * Backends wiped in this run: their late writes are dropped. Never cleared (Anton D3 N-8): pairing
   * mints a fresh random backend id every time (src/pairing/flow.ts preparePairing), so a wiped id
   * never comes back, and a re-pair caches under its new id.
   */
  private readonly wiped = new Set<string>()
  /** Entries being written: eviction never takes a download that hasn't finished. */
  private readonly writing = new Set<string>()

  constructor(deps: MediaVaultDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private key(): Promise<Uint8Array> {
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        const stored = await this.deps.secrets.getItemAsync(MEDIA_KEY_NAME, this.deps.secretOptions)
        if (stored) {
          const k = b64urlDecode(stored)
          if (k.length === KEY_BYTES) return k
        }
        const fresh = this.deps.random(KEY_BYTES)
        if (fresh.length !== KEY_BYTES) throw new VaultError('bad random')
        await this.deps.secrets.setItemAsync(MEDIA_KEY_NAME, b64urlEncode(fresh), this.deps.secretOptions)
        return fresh
      })()
      this.keyPromise.catch(() => {
        this.keyPromise = null
      })
    }
    return this.keyPromise
  }

  /** The on-disk entry name: a hash of backend + etag. */
  static entryName(backendId: string, etag: string): string {
    return b64urlEncode(sha256(utf8(`hq-media-entry:v1\n${backendId}\n${etag}`))).slice(0, 32)
  }

  private static aad(backendId: string, etag: string, part: string, final: boolean): Uint8Array {
    return utf8(`hq-media:v${VERSION}\n${backendId}\n${etag}\n${part}\n${final ? 1 : 0}`)
  }

  private async seal(backendId: string, etag: string, part: string, final: boolean, plain: Uint8Array): Promise<Uint8Array> {
    const nonce = this.deps.random(NONCE)
    if (nonce.length !== NONCE) throw new VaultError('bad random')
    const ct = gcm(await this.key(), nonce, MediaVault.aad(backendId, etag, part, final)).encrypt(plain)
    const out = new Uint8Array(1 + NONCE + ct.length)
    out[0] = VERSION
    out.set(nonce, 1)
    out.set(ct, 1 + NONCE)
    return out
  }

  private async open(backendId: string, etag: string, part: string, final: boolean, blob: Uint8Array): Promise<Uint8Array> {
    if (blob.length < 1 + NONCE + 16 || blob[0] !== VERSION) throw new VaultError('bad blob')
    return gcm(await this.key(), blob.subarray(1, 1 + NONCE), MediaVault.aad(backendId, etag, part, final)).decrypt(blob.subarray(1 + NONCE))
  }

  private static check(backendId: string, etag: string): void {
    if (!BACKEND.test(backendId) || !etag || etag.length > 128) throw new VaultError('bad media key')
  }

  /** The meta of a complete entry, or null (missing, expired, or failed to open: then deleted). */
  async meta(backendId: string, etag: string): Promise<MediaMeta | null> {
    MediaVault.check(backendId, etag)
    if (this.wiped.has(backendId)) return null
    const entry = MediaVault.entryName(backendId, etag)
    const blob = await this.deps.files.read(backendId, entry, 'meta.bin').catch(() => null)
    if (!blob) return null
    try {
      const meta = JSON.parse(new TextDecoder().decode(await this.open(backendId, etag, 'meta', true, blob))) as MediaMeta
      if (this.now() - meta.createdAt > MEDIA_TTL_MS) throw new VaultError('expired')
      return meta
    } catch {
      await this.deps.files.removeEntry(backendId, entry).catch(() => undefined)
      return null
    }
  }

  async has(backendId: string, etag: string): Promise<boolean> {
    return (await this.meta(backendId, etag)) !== null
  }

  /**
   * The whole file, decrypted into memory, or null. Every chunk must open, in order, with the
   * final flag on the last one only; any failure deletes the entry (SR-MC-5 tamper test).
   */
  async read(backendId: string, etag: string): Promise<{ bytes: Uint8Array; meta: MediaMeta } | null> {
    const meta = await this.meta(backendId, etag)
    if (!meta) return null
    const entry = MediaVault.entryName(backendId, etag)
    try {
      const out = new Uint8Array(meta.size)
      let at = 0
      for (let i = 0; i < meta.chunks; i++) {
        const blob = await this.deps.files.read(backendId, entry, `${i}.bin`)
        if (!blob) throw new VaultError('missing chunk')
        const plain = await this.open(backendId, etag, String(i), i === meta.chunks - 1, blob)
        if (at + plain.length > out.length) throw new VaultError('too long')
        out.set(plain, at)
        at += plain.length
      }
      if (at !== meta.size) throw new VaultError('short')
      await this.touch(backendId, etag, meta)
      return { bytes: out, meta }
    } catch {
      await this.deps.files.removeEntry(backendId, entry).catch(() => undefined)
      return null
    }
  }

  private async touch(backendId: string, etag: string, meta: MediaMeta): Promise<void> {
    const next = { ...meta, lastUsed: this.now() }
    const entry = MediaVault.entryName(backendId, etag)
    await this.deps.files.write(backendId, entry, 'meta.bin', await this.seal(backendId, etag, 'meta', true, utf8(JSON.stringify(next)))).catch(() => undefined)
    await this.writeIndex(backendId, entry, { bytes: next.size, lastUsed: next.lastUsed, createdAt: next.createdAt }).catch(() => undefined)
  }

  /** Start writing an entry. An existing one under the same key is replaced when this finishes. */
  async writer(backendId: string, etag: string): Promise<VaultWriter> {
    MediaVault.check(backendId, etag)
    if (this.wiped.has(backendId)) throw new VaultError('backend wiped')
    const entry = MediaVault.entryName(backendId, etag)
    await this.deps.files.removeEntry(backendId, entry).catch(() => undefined)
    const slot = `${backendId}/${entry}`
    this.writing.add(slot)
    let pending = new Uint8Array(0)
    let index = 0
    let size = 0
    let done = false
    const files = this.deps.files
    const flush = async (final: boolean) => {
      while (pending.length > MEDIA_CHUNK_PLAIN || (final && (pending.length > 0 || index === 0))) {
        const take = Math.min(MEDIA_CHUNK_PLAIN, pending.length)
        const part = pending.subarray(0, take)
        const last = final && take === pending.length
        if (this.wiped.has(backendId)) throw new VaultError('backend wiped')
        await files.write(backendId, entry, `${index}.bin`, await this.seal(backendId, etag, String(index), last, part))
        pending = pending.slice(take)
        index++
        if (last) break
      }
    }
    return {
      append: async (bytes) => {
        if (done) throw new VaultError('writer closed')
        const next = new Uint8Array(pending.length + bytes.length)
        next.set(pending)
        next.set(bytes, pending.length)
        pending = next
        size += bytes.length
        await flush(false)
      },
      finish: async (info) => {
        if (done) throw new VaultError('writer closed')
        done = true
        try {
          await flush(true)
          const now = this.now()
          const meta: MediaMeta = { ...info, size, chunks: index, createdAt: now, lastUsed: now }
          if (this.wiped.has(backendId)) throw new VaultError('backend wiped')
          await files.write(backendId, entry, 'meta.bin', await this.seal(backendId, etag, 'meta', true, utf8(JSON.stringify(meta))))
          await this.writeIndex(backendId, entry, { bytes: size, lastUsed: now, createdAt: now })
          this.writing.delete(slot)
          await this.evict().catch(() => undefined)
          return meta
        } catch (e) {
          this.writing.delete(slot)
          await files.removeEntry(backendId, entry).catch(() => undefined)
          throw e
        }
      },
      abort: async () => {
        done = true
        this.writing.delete(slot)
        await files.removeEntry(backendId, entry).catch(() => undefined)
      }
    }
  }

  async remove(backendId: string, etag: string): Promise<void> {
    MediaVault.check(backendId, etag)
    await this.deps.files.removeEntry(backendId, MediaVault.entryName(backendId, etag))
  }

  /** Bytes stored per backend (Diagnostics may show it; never names, SR-MC-10). */
  async usage(): Promise<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const e of await this.scan()) out[e.backendId] = (out[e.backendId] ?? 0) + e.bytes
    return out
  }

  private async scan(): Promise<{ backendId: string; entry: string; bytes: number; lastUsed: number; createdAt: number }[]> {
    const found: { backendId: string; entry: string; bytes: number; lastUsed: number; createdAt: number }[] = []
    for (const { backendId, entry } of await this.deps.files.entries()) {
      if (this.writing.has(`${backendId}/${entry}`)) continue
      // The meta's AAD needs the etag, which the disk doesn't hold, so eviction reads the index.
      const idx = await this.indexOf(backendId, entry)
      if (!idx) {
        // An entry without a readable index is a crashed or tampered write: gone.
        await this.deps.files.removeEntry(backendId, entry).catch(() => undefined)
        continue
      }
      found.push({ backendId, entry, ...idx })
    }
    return found
  }

  /**
   * The eviction index: `index.bin` per entry holds size, lastUsed and createdAt, sealed under the
   * entry name (not the etag), so eviction can read it without knowing the etag.
   */
  private async indexOf(backendId: string, entry: string): Promise<{ bytes: number; lastUsed: number; createdAt: number } | null> {
    const blob = await this.deps.files.read(backendId, entry, 'index.bin').catch(() => null)
    if (!blob) return null
    try {
      const plain = await this.open(backendId, entry, 'index', true, blob)
      const v = JSON.parse(new TextDecoder().decode(plain)) as { bytes: number; lastUsed: number; createdAt: number }
      return typeof v.bytes === 'number' && typeof v.lastUsed === 'number' && typeof v.createdAt === 'number' ? v : null
    } catch {
      return null
    }
  }

  private async writeIndex(backendId: string, entry: string, v: { bytes: number; lastUsed: number; createdAt: number }): Promise<void> {
    await this.deps.files.write(backendId, entry, 'index.bin', await this.seal(backendId, entry, 'index', true, utf8(JSON.stringify(v))))
  }

  /** Expired entries out, then least recently used until both caps hold. */
  async evict(): Promise<void> {
    const all = await this.scan()
    const now = this.now()
    const live = []
    for (const e of all) {
      if (now - e.createdAt > MEDIA_TTL_MS) await this.deps.files.removeEntry(e.backendId, e.entry).catch(() => undefined)
      else live.push(e)
    }
    live.sort((a, b) => a.lastUsed - b.lastUsed)
    const perBackend: Record<string, number> = {}
    let total = 0
    for (const e of live) {
      perBackend[e.backendId] = (perBackend[e.backendId] ?? 0) + e.bytes
      total += e.bytes
    }
    for (const e of live) {
      if (total <= MEDIA_CAP_TOTAL && perBackend[e.backendId] <= MEDIA_CAP_PER_BACKEND) continue
      if (perBackend[e.backendId] > MEDIA_CAP_PER_BACKEND || total > MEDIA_CAP_TOTAL) {
        await this.deps.files.removeEntry(e.backendId, e.entry).catch(() => undefined)
        perBackend[e.backendId] -= e.bytes
        total -= e.bytes
      }
    }
  }

  /** Every entry of a backend, now and for writes already running (SR-19, AC-M14). */
  async wipe(backendId: string): Promise<void> {
    if (!BACKEND.test(backendId)) return
    this.wiped.add(backendId)
    await this.deps.files.removeBackend(backendId)
  }

  /** First launch after install: every entry and the key itself. */
  async wipeAll(): Promise<void> {
    await this.deps.files.removeAll()
    this.keyPromise = null
    await this.deps.secrets.deleteItemAsync?.(MEDIA_KEY_NAME, this.deps.secretOptions)
  }
}
