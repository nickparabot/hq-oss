/**
 * The media controller of one chat: one per (backend, storedId) (PRD F11, Security SR-MC-1..10).
 *
 *  - It holds the session's M1 manifest (every page, in message order) and one state per item:
 *    idle · checking · downloading (bytes of total) · ready · gone · too_big · unsupported ·
 *    offline · failed (AC-M15). The tiles and cards in src/ui/media.tsx render exactly these.
 *  - It downloads only by the manifest's opaque id (R-MEDIA-1, AC-M20), into the encrypted vault,
 *    with an AbortController per item: Cancel stops at the next chunk and discards the partial
 *    entry; the next tap starts again (AC-M10).
 *  - A 410 (the file changed) or a 404 on an id that has expired re-reads the manifest and retries
 *    once with the new id. The manifest is also re-read when a turn ends (AC-M24).
 *  - The connector makes no server-side previews (`thumbnails: false`), so nothing downloads just
 *    to make a thumbnail (AC-M11): an item not in the vault shows its card with the size until the
 *    user taps. Items already in the vault show their preview: images as a `data:` URI decrypted
 *    from the vault (no plaintext file), PDFs as page 1 rendered by the platform PdfRenderer and
 *    read back into a `data:` URI (the hq-view copy is released at once, SR-MC-5).
 *  - When the manifest says a file it used to list is gone, its cached copy is deleted (AC-M14).
 *  - SR-MC-3 (Anton D3 B-1): no image reaches a decoder unless its header passes the limits (50 MP,
 *    16,384 px a side, 300 frames counted over the whole file). The controller is the one place a
 *    `data:` URI for an agent image is made, for the bubble (`ready`) and the viewer (`image`),
 *    and both check first. A refused image is `unsupported` with its meta and the reason: a file
 *    card, and Share and Save still work.
 *
 * Pure apart from the injected deps: no React, no native modules (src/media/app.ts wires them).
 * Nothing here logs or stores a path, a file name or bytes (SR-MC-10).
 */
import { capFor, downloadMedia, failureOf, MediaDownloadError, type ChunkSource, type DownloadFailure } from './download'
import { imageInfo, imageRefusal } from './sniff'
import type { MediaMeta, MediaVault } from './vault'
import type { MediaItem, MediaItemAvailable, MediaManifest } from './wire'

/** At most this many manifest pages per refresh (200 items each). */
const MAX_PAGES = 25
/** Decoded previews kept in memory per chat (each one is targeted at ~100 KB, AC-M10). */
const MAX_PREVIEWS = 24
const MAX_PREVIEW_BYTES = 24 * 1024 * 1024
/** Images larger than this open in the viewer only; the bubble shows the card (memory). */
export const INLINE_IMAGE_BYTES = 8 * 1024 * 1024

export type MediaStatus =
  /** Not on this phone yet: the card or tile shows the size, and a tap downloads it. */
  | { state: 'idle' }
  /** Looking in the vault (Loading skeleton). */
  | { state: 'checking' }
  | { state: 'downloading'; received: number; total: number }
  | { state: 'ready'; meta: MediaMeta; preview?: MediaPreview }
  | { state: 'gone' }
  | { state: 'too_big'; size: number; cap: number }
  /**
   * Can't be previewed on the phone (type refused, sniff mismatch, corrupt or locked PDF, or an
   * image over the SR-MC-3 limits). With `meta` the file IS on the phone (Share and Save work);
   * `reason` is the card's line.
   */
  | { state: 'unsupported'; meta?: MediaMeta; reason?: string }
  | { state: 'offline' }
  | { state: 'failed'; reason: string }

export interface MediaPreview {
  /** `data:` URI, never a file path. */
  uri: string
  width: number
  height: number
  /** PDFs only. */
  pageCount?: number
}

export type ManifestState = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; partial: boolean } | { state: 'offline' } | { state: 'failed' }

export interface ManifestSource {
  mediaManifest(sessionId: string, profile: string, cursor?: number): Promise<MediaManifest>
}

export interface MediaRuntimeDeps {
  client: ManifestSource & ChunkSource
  vault: Pick<MediaVault, 'writer' | 'meta' | 'read' | 'remove'>
  backendId: string
  sessionId: string
  profile: string
  /** Page 1 of a PDF as a `data:` URI. Rejects for corrupt, locked or unsupported (iOS) PDFs. */
  pdfFirstPage?: (bytes: Uint8Array) => Promise<MediaPreview>
  /** Standard base64 of bytes (for image `data:` URIs). */
  base64: (bytes: Uint8Array) => string
  /** Seconds since the epoch. */
  nowSeconds?: () => number
}

/** The key a tile and the controller agree on: the delivering message and the file's position. */
export function itemKey(m: Pick<MediaItem, 'message' | 'ordinal'>): string {
  return `${m.message.rowId}:${m.ordinal}`
}

const IDLE: MediaStatus = { state: 'idle' }

function unavailableStatus(m: MediaItem): MediaStatus | null {
  if (m.available) return null
  if (m.reason === 'too_large') return { state: 'too_big', size: 0, cap: 0 }
  if (m.reason === 'type_not_allowed') return { state: 'unsupported' }
  return { state: 'gone' }
}

function failureStatus(reason: DownloadFailure, item: MediaItemAvailable): MediaStatus {
  switch (reason) {
    case 'too_big':
      return { state: 'too_big', size: item.size, cap: capFor(item.kind, item.mime) }
    case 'gone':
      return { state: 'gone' }
    case 'unsupported':
      return { state: 'unsupported' }
    case 'offline':
      return { state: 'offline' }
    case 'cancelled':
      return IDLE
    case 'changed':
      return { state: 'failed', reason: 'The file changed on the backend. Try again.' }
    default:
      return { state: 'failed', reason: "Couldn't download the file." }
  }
}

/** SR-MC-3 on a stored meta: the refusal, null when it may be decoded, or 'recheck' (no frame count yet). */
function metaVerdict(meta: MediaMeta): string | null | 'recheck' {
  if (meta.frames === undefined) return 'recheck'
  return imageRefusal({ width: meta.width ?? 0, height: meta.height ?? 0, frames: meta.frames })
}

/** The viewer's image: a `data:` URI that passed SR-MC-3, a refusal, or null (not on the phone). */
export type ImageSource = { uri: string } | { refused: string } | null

export class MediaController {
  private readonly d: MediaRuntimeDeps
  private items: MediaItem[] = []
  private readonly byKey = new Map<string, MediaItem>()
  private readonly status = new Map<string, MediaStatus>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly checks = new Map<string, Promise<void>>()
  /** Every etag this chat has listed per key, so a file the manifest drops is wiped (AC-M14). */
  private readonly etags = new Map<string, string>()
  private readonly previewOrder: string[] = []
  private manifest: ManifestState = { state: 'idle' }
  private refreshing: Promise<void> | null = null
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private version = 0

  constructor(deps: MediaRuntimeDeps) {
    this.d = deps
  }

  // ---- store protocol (useSyncExternalStore) ----

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Changes on every update; components compare it to re-read. */
  get snapshot(): number {
    return this.version
  }

  private emit(): void {
    this.version++
    for (const fn of [...this.listeners]) fn()
  }

  get manifestState(): ManifestState {
    return this.manifest
  }

  /** Every item, in message order (the viewer's list, AC-M7). */
  get all(): readonly MediaItem[] {
    return this.items
  }

  item(key: string): MediaItem | undefined {
    return this.byKey.get(key)
  }

  statusOf(key: string): MediaStatus {
    const s = this.status.get(key)
    if (s) return s
    const m = this.byKey.get(key)
    return (m && unavailableStatus(m)) ?? IDLE
  }

  private set(key: string, s: MediaStatus): void {
    if (this.disposed) return
    this.status.set(key, s)
    this.emit()
  }

  // ---- manifest ----

  /** Read the whole manifest again (open, turn end, 410). Concurrent calls share one read. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!this.refreshing) {
      this.refreshing = this.load().finally(() => {
        this.refreshing = null
      })
    }
    return this.refreshing
  }

  /** AC-M24: a finished turn may have delivered files. */
  turnEnded(): Promise<void> {
    return this.refresh()
  }

  private async load(): Promise<void> {
    if (this.manifest.state !== 'ready') {
      this.manifest = { state: 'loading' }
      this.emit()
    }
    const all: MediaItem[] = []
    let partial = false
    try {
      let cursor = 0
      for (let page = 0; page < MAX_PAGES; page++) {
        const m = await this.d.client.mediaManifest(this.d.sessionId, this.d.profile, cursor)
        all.push(...m.items)
        partial ||= m.partial
        if (m.nextCursor === null || m.nextCursor <= cursor) break
        cursor = m.nextCursor
      }
    } catch (e) {
      if (this.disposed) return
      // Keep the items already shown; the states say what can still open.
      this.manifest = failureOf(e) === 'offline' ? { state: 'offline' } : { state: 'failed' }
      this.emit()
      return
    }
    if (this.disposed) return
    await this.apply(all, partial)
  }

  private async apply(list: MediaItem[], partial: boolean): Promise<void> {
    const sorted = [...list].sort((a, b) => a.message.index - b.message.index || a.ordinal - b.ordinal)
    const seen = new Set<string>()
    const next: MediaItem[] = []
    const stale: string[] = []
    for (const m of sorted) {
      const key = itemKey(m)
      if (seen.has(key)) continue
      seen.add(key)
      next.push(m)
      const before = this.etags.get(key)
      if (m.available) {
        if (before && before !== m.etag) {
          stale.push(before)
          this.dropStatus(key)
        }
        this.etags.set(key, m.etag)
      } else {
        if (before) stale.push(before)
        this.etags.delete(key)
        this.dropStatus(key)
      }
    }
    // A file the chat listed before and the manifest no longer has at all.
    for (const [key, etag] of [...this.etags]) {
      if (!seen.has(key)) {
        stale.push(etag)
        this.etags.delete(key)
        this.dropStatus(key)
      }
    }
    this.items = next
    this.byKey.clear()
    for (const m of next) this.byKey.set(itemKey(m), m)
    this.manifest = { state: 'ready', partial }
    this.emit()
    for (const etag of stale) await this.d.vault.remove(this.d.backendId, etag).catch(() => undefined)
  }

  private dropStatus(key: string): void {
    this.aborts.get(key)?.abort()
    this.aborts.delete(key)
    this.status.delete(key)
    const i = this.previewOrder.indexOf(key)
    if (i >= 0) this.previewOrder.splice(i, 1)
  }

  // ---- per item ----

  /**
   * A tile came into view: show what the phone already has. Never downloads (AC-M11). Items over
   * the client cap are Too big at once (AC-M19).
   */
  see(key: string): Promise<void> {
    const m = this.byKey.get(key)
    if (!m || !m.available || this.disposed) return Promise.resolve()
    const cur = this.status.get(key)
    // Checked already, unless a Ready item lost its preview to the memory bound.
    if (cur && !(cur.state === 'ready' && !cur.preview && this.previewable(m, cur.meta))) return Promise.resolve()
    const running = this.checks.get(key)
    if (running) return running
    const p = this.check(key, m).finally(() => this.checks.delete(key))
    this.checks.set(key, p)
    return p
  }

  private previewable(m: MediaItemAvailable, meta: MediaMeta): boolean {
    if (m.kind === 'pdf') return !!this.d.pdfFirstPage
    return m.kind === 'image' && meta.size <= INLINE_IMAGE_BYTES
  }

  private async check(key: string, m: MediaItemAvailable): Promise<void> {
    if (m.size > capFor(m.kind, m.mime)) {
      this.set(key, { state: 'too_big', size: m.size, cap: capFor(m.kind, m.mime) })
      return
    }
    if (!this.status.get(key)) this.set(key, { state: 'checking' })
    const meta = await this.d.vault.meta(this.d.backendId, m.etag).catch(() => null)
    if (this.disposed || this.byKey.get(key) !== m) return
    if (!meta) {
      this.set(key, IDLE)
      return
    }
    await this.ready(key, m, meta)
  }

  /** The file is in the vault: make its preview (images, PDF page 1), then Ready. */
  private async ready(key: string, m: MediaItemAvailable, meta: MediaMeta): Promise<void> {
    // SR-MC-3: an image the stored meta already refuses never leaves the vault for a preview.
    const verdict = m.kind === 'image' ? metaVerdict(meta) : null
    if (verdict && verdict !== 'recheck') {
      this.refuse(key, meta, verdict)
      return
    }
    if (verdict !== 'recheck' && !this.previewable(m, meta)) {
      this.set(key, { state: 'ready', meta })
      return
    }
    const got = await this.d.vault.read(this.d.backendId, m.etag).catch(() => null)
    if (this.disposed || this.byKey.get(key) !== m) return
    if (!got) {
      // Tampered or evicted: the vault deleted it. Back to the card.
      this.set(key, IDLE)
      return
    }
    if (m.kind === 'image') {
      // Stored before D3.1 (no frame count) or about to be decoded: the whole file decides.
      const refusal = imageRefusal(imageInfo(got.bytes))
      if (refusal) {
        this.refuse(key, got.meta, refusal)
        return
      }
      if (!this.previewable(m, got.meta)) {
        this.set(key, { state: 'ready', meta: got.meta })
        return
      }
    }
    try {
      const preview =
        m.kind === 'pdf' && this.d.pdfFirstPage
          ? await this.d.pdfFirstPage(got.bytes)
          : { uri: `data:${got.meta.mime};base64,${this.d.base64(got.bytes)}`, width: got.meta.width ?? 0, height: got.meta.height ?? 0 }
      if (this.disposed || this.byKey.get(key) !== m) return
      this.remember(key)
      this.set(key, { state: 'ready', meta: got.meta, preview })
    } catch {
      // SR-MC-4: a corrupt or password-protected PDF shows as a file card.
      this.set(key, { state: 'unsupported' })
    }
  }

  private refuse(key: string, meta: MediaMeta, reason: string): void {
    const i = this.previewOrder.indexOf(key)
    if (i >= 0) this.previewOrder.splice(i, 1)
    this.set(key, { state: 'unsupported', meta, reason })
  }

  /**
   * The viewer's full image (SR-MC-3): the bytes from the vault, checked over the whole file every
   * time (a stored verdict is not trusted), then a `data:` URI. A refusal turns the item into the
   * `unsupported` card. Null when it isn't on the phone.
   */
  async image(key: string): Promise<ImageSource> {
    const m = this.byKey.get(key)
    if (!m || !m.available || m.kind !== 'image') return null
    const got = await this.bytes(key)
    if (!got) return null
    const refusal = imageRefusal(imageInfo(got.bytes))
    if (refusal) {
      if (this.byKey.get(key) === m) this.refuse(key, got.meta, refusal)
      return { refused: refusal }
    }
    return { uri: `data:${got.meta.mime};base64,${this.d.base64(got.bytes)}` }
  }

  private remember(key: string): void {
    const i = this.previewOrder.indexOf(key)
    if (i >= 0) this.previewOrder.splice(i, 1)
    this.previewOrder.push(key)
    let bytes = 0
    for (const k of this.previewOrder) {
      const s = this.status.get(k)
      if (s?.state === 'ready' && s.preview) bytes += s.preview.uri.length
    }
    while (this.previewOrder.length > MAX_PREVIEWS || (bytes > MAX_PREVIEW_BYTES && this.previewOrder.length > 1)) {
      const old = this.previewOrder.shift()!
      const s = this.status.get(old)
      if (s?.state === 'ready' && s.preview) {
        bytes -= s.preview.uri.length
        // Drop the decoded preview; the next `see` reads it from the vault again.
        this.status.set(old, { state: 'ready', meta: s.meta })
      }
    }
  }

  /**
   * The user opened, played, shared or saved it: download the full file if the vault doesn't have
   * it (AC-M10). Resolves with the meta when it is on the phone, or null (the state says why).
   */
  async fetch(key: string): Promise<MediaMeta | null> {
    const m = this.byKey.get(key)
    if (!m || !m.available || this.disposed) return null
    const cur = this.statusOf(key)
    if (cur.state === 'ready') return cur.meta
    if (cur.state === 'unsupported' && cur.meta) return cur.meta
    if (cur.state === 'downloading') return null
    return this.download(key, m, true)
  }

  private async download(key: string, m: MediaItemAvailable, retry: boolean): Promise<MediaMeta | null> {
    if (m.size > capFor(m.kind, m.mime)) {
      this.set(key, { state: 'too_big', size: m.size, cap: capFor(m.kind, m.mime) })
      return null
    }
    // An id past its expiry is 404 on the connector: read the manifest for a fresh one first.
    const now = this.d.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
    if (retry && m.expiresAt <= now) return this.again(key)
    const abort = new AbortController()
    this.aborts.get(key)?.abort()
    this.aborts.set(key, abort)
    this.set(key, { state: 'downloading', received: 0, total: m.size })
    try {
      const meta = await downloadMedia({
        client: this.d.client,
        vault: this.d.vault,
        backendId: this.d.backendId,
        item: m,
        signal: abort.signal,
        onProgress: (received, total) => {
          if (this.aborts.get(key) === abort && !abort.signal.aborted) this.set(key, { state: 'downloading', received, total })
        }
      })
      if (this.aborts.get(key) !== abort) return null
      this.aborts.delete(key)
      await this.ready(key, m, meta)
      return meta
    } catch (e) {
      // Cancelled, or a newer download owns the state now.
      if (this.aborts.get(key) !== abort) return null
      this.aborts.delete(key)
      const reason = e instanceof MediaDownloadError ? e.reason : failureOf(e)
      // 410 (changed mid-download) or 404 (an id that expired): the manifest has the new id.
      if (retry && (reason === 'changed' || reason === 'gone')) return this.again(key)
      if (this.byKey.get(key) === m) this.set(key, failureStatus(reason, m))
      return null
    }
  }

  private async again(key: string): Promise<MediaMeta | null> {
    this.set(key, { state: 'checking' })
    await this.refresh()
    const fresh = this.byKey.get(key)
    if (!fresh || !fresh.available) {
      this.status.delete(key)
      this.emit()
      return null
    }
    if (this.manifest.state === 'offline') {
      this.set(key, { state: 'offline' })
      return null
    }
    if (this.manifest.state === 'failed') {
      this.set(key, { state: 'failed', reason: "Couldn't reach the backend for this file." })
      return null
    }
    return this.download(key, fresh, false)
  }

  /** Cancel (AC-M10): stops at the next chunk, discards the partial entry, back to the card. */
  cancel(key: string): void {
    const a = this.aborts.get(key)
    if (!a) return
    a.abort()
    this.aborts.delete(key)
    this.set(key, IDLE)
  }

  /** Retry after Failed or Offline. */
  retry(key: string): Promise<MediaMeta | null> {
    const cur = this.status.get(key)
    if (cur && (cur.state === 'failed' || cur.state === 'offline')) this.status.delete(key)
    return this.fetch(key)
  }

  /** The decrypted bytes for the viewer, Share or Save (in memory; the caller writes hq-view/hq-share). */
  async bytes(key: string): Promise<{ bytes: Uint8Array; meta: MediaMeta } | null> {
    const m = this.byKey.get(key)
    if (!m || !m.available) return null
    const got = await this.d.vault.read(this.d.backendId, m.etag).catch(() => null)
    if (!got) {
      this.status.delete(key)
      this.emit()
    }
    return got
  }

  /** The chat closed, or its backend was wiped: stop every download, drop every preview. */
  dispose(): void {
    if (this.disposed) return
    for (const a of this.aborts.values()) a.abort()
    this.aborts.clear()
    this.status.clear()
    this.previewOrder.length = 0
    this.disposed = true
    this.listeners.clear()
  }

  get isDisposed(): boolean {
    return this.disposed
  }
}

// ---- registry: one controller per (backend, storedId) ----

const controllers = new Map<string, MediaController>()

function registryKey(backendId: string, storedId: string): string {
  return `${backendId}\n${storedId}`
}

/** Get or create the controller of a chat. `make` runs only on first use. */
export function mediaControllerFor(backendId: string, storedId: string, make: () => MediaRuntimeDeps): MediaController {
  const k = registryKey(backendId, storedId)
  const have = controllers.get(k)
  if (have && !have.isDisposed) return have
  const c = new MediaController(make())
  controllers.set(k, c)
  return c
}

/** Wipe paths and sign-out (SR-MC-5): every controller of the backend goes. */
export function disposeMediaControllers(backendId?: string): void {
  for (const [k, c] of [...controllers]) {
    if (backendId === undefined || k.startsWith(`${backendId}\n`)) {
      c.dispose()
      controllers.delete(k)
    }
  }
}

/** Tests only. */
export function mediaControllerCount(): number {
  return controllers.size
}
