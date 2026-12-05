/**
 * Download one agent file into the encrypted media cache (SR-MC-5, SR-MC-9; PRD AC-M10, AC-M19).
 *
 *  - Only by the manifest's opaque id, through `DeviceClient.mediaChunk` (R-MEDIA-1). Every chunk
 *    is a fresh device token, so a revoke stops the download at the next chunk.
 *  - The client enforces the Security caps per kind before asking ("Too big" state).
 *  - It stops when the bytes run past the manifest size, a Content-Range disagrees with the request
 *    or the ETag changes mid-download (then the manifest is read again).
 *  - Cancel (AbortSignal) stops at the next chunk and discards the partial entry. The next tap
 *    starts again.
 *  - The assembled bytes are re-sniffed before anything renders them (SR-MC-2): a mismatch, SVG
 *    or HTML is refused and nothing is kept.
 *  - Images (at most 25 MiB) are also kept whole in memory while they download, so their header
 *    and animation frames are read over the WHOLE file, not just its head (SR-MC-3, Anton D3 B-1).
 *    The meta carries width, height and frames; the controller refuses on them (src/media/runtime.ts).
 *  - OOXML is stored with its declared type (the sniff only sees a zip), so Share and Save hand
 *    out .docx/.xlsx/.pptx and not .bin (Anton D3 N-5).
 *
 * Pure: the client and the vault are injected.
 */
import { bytesMatch, imageInfo, sniffMime } from './sniff'
import type { MediaVault, MediaMeta } from './vault'
import { MEDIA_CHUNK_BYTES, type MediaChunk, type MediaItemAvailable, type MediaKind } from './wire'

const MiB = 1024 * 1024

/** SR-M-10 caps, enforced again on the phone (AC-M19). */
export function capFor(kind: MediaKind, mime: string): number {
  switch (kind) {
    case 'image':
      return 25 * MiB
    case 'video':
      return 200 * MiB
    case 'audio':
      return 50 * MiB
    case 'pdf':
      return 50 * MiB
    default:
      return mime.startsWith('text/') || mime === 'application/json' ? 2 * MiB : 25 * MiB
  }
}

/** AC-38's rule, kept for media (AC-M10): downloads over 1 MB show progress and Cancel. */
export const PROGRESS_THRESHOLD = MiB

export type DownloadFailure = 'too_big' | 'gone' | 'changed' | 'unsupported' | 'cancelled' | 'offline' | 'failed'

export class MediaDownloadError extends Error {
  readonly reason: DownloadFailure
  constructor(reason: DownloadFailure, message?: string) {
    super(message ?? reason)
    this.name = 'MediaDownloadError'
    this.reason = reason
  }
}

export interface ChunkSource {
  mediaChunk(mediaId: string, range?: { start: number; end?: number }, ifRange?: string): Promise<MediaChunk>
}

export interface DownloadOptions {
  client: ChunkSource
  vault: Pick<MediaVault, 'writer' | 'meta'>
  backendId: string
  item: MediaItemAvailable
  /** Bytes received so far, of the total. */
  onProgress?: (received: number, total: number) => void
  signal?: AbortSignal
}

function statusOf(e: unknown): number | null {
  const s = (e as { status?: unknown })?.status
  return typeof s === 'number' ? s : null
}

/** Map a transport error to the state the tile shows. */
export function failureOf(e: unknown): DownloadFailure {
  if (e instanceof MediaDownloadError) return e.reason
  const status = statusOf(e)
  if (status === 404) return 'gone'
  if (status === 410) return 'changed'
  if (status === 413) return 'too_big'
  if (status === null && /network|fetch|timed? ?out|offline|abort/i.test(String((e as Error)?.message ?? e))) return 'offline'
  return 'failed'
}

const OOXML = /^application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)$/

/**
 * The type stored with the bytes: the sniffed one, except OOXML, which sniffs as a plain zip
 * (bytesMatch already required a zip for it), so it keeps its declared type (Anton D3 N-5).
 */
export function storedMime(declaredMime: string, head: Uint8Array): string {
  const declared = declaredMime.split(';')[0].trim()
  const sniffed = sniffMime(head)
  if (sniffed === 'application/zip' && OOXML.test(declared)) return declared
  return sniffed ?? declared
}

/**
 * The file's meta once it is in the vault (already cached = no request at all). Throws a
 * MediaDownloadError with the state to show.
 */
export async function downloadMedia(o: DownloadOptions): Promise<MediaMeta> {
  const { item, backendId } = o
  const cached = await o.vault.meta(backendId, item.etag)
  if (cached) return cached
  if (item.size > capFor(item.kind, item.mime)) throw new MediaDownloadError('too_big')
  if (item.size === 0) throw new MediaDownloadError('unsupported', 'empty file')
  if (o.signal?.aborted) throw new MediaDownloadError('cancelled')
  const writer = await o.vault.writer(backendId, item.etag)
  let received = 0
  let head = new Uint8Array(0)
  // SR-MC-3: the whole image, for the frame count (item.size is within the 25 MiB image cap here).
  const whole = item.kind === 'image' ? new Uint8Array(item.size) : null
  try {
    o.onProgress?.(0, item.size)
    while (received < item.size) {
      if (o.signal?.aborted) throw new MediaDownloadError('cancelled')
      const end = Math.min(item.size - 1, received + MEDIA_CHUNK_BYTES - 1)
      const chunk = await o.client.mediaChunk(item.id, { start: received, end }, item.etag)
      if (o.signal?.aborted) throw new MediaDownloadError('cancelled')
      if (chunk.etag && chunk.etag !== item.etag) throw new MediaDownloadError('changed')
      if (chunk.total !== item.size) throw new MediaDownloadError('changed')
      if (chunk.start !== received) throw new MediaDownloadError('failed', 'Content-Range does not match the request')
      if (received + chunk.bytes.length > item.size) throw new MediaDownloadError('failed', 'more bytes than the manifest size')
      if (head.length < 64 * 1024) {
        const take = chunk.bytes.subarray(0, 64 * 1024 - head.length)
        const next = new Uint8Array(head.length + take.length)
        next.set(head)
        next.set(take, head.length)
        head = next
      }
      whole?.set(chunk.bytes, received)
      await writer.append(chunk.bytes)
      received += chunk.bytes.length
      o.onProgress?.(received, item.size)
      if (!chunk.bytes.length) throw new MediaDownloadError('failed', 'empty chunk')
    }
    if (received !== item.size) throw new MediaDownloadError('failed', 'short download')
    // SR-MC-2: the bytes decide. A mismatch keeps nothing.
    if (!bytesMatch(item.kind, item.mime, head)) throw new MediaDownloadError('unsupported')
    // SR-MC-3: dimensions and frames from the whole file. An unreadable header is stored as 0 x 0,
    // which the controller refuses ("Can't read this image") without a decoder ever seeing it.
    const info = whole ? (imageInfo(whole) ?? { width: 0, height: 0, frames: 0 }) : null
    return await writer.finish({ kind: item.kind, mime: storedMime(item.mime, head), ...(info ? { width: info.width, height: info.height, frames: info.frames } : {}) })
  } catch (e) {
    await writer.abort()
    if (e instanceof MediaDownloadError) throw e
    throw new MediaDownloadError(failureOf(e), String((e as Error)?.message ?? e))
  }
}
