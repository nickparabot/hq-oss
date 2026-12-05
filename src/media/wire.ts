/**
 * M1 agent media wire types (connector routes `GET sessions/<sid>/media` and `GET media/<id>`;
 * Security media design §2, R-MEDIA-1). Types and parsing only: the chat UI, the encrypted media
 * cache and the viewers are D3 (SR-MC-1..10).
 *
 * The phone names a file ONLY by the opaque id the connector minted for this device. Nothing here
 * accepts, builds or keeps a filesystem path (SR-MC-1): a manifest name that looks like one is
 * replaced, and the client never sends `path=`, `url=` or `file=`.
 *
 * Pure: no React, no native modules (the Node harness in connector/tests/app-client runs it).
 */

export type MediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'file'
export type MediaUnavailableReason = 'unavailable' | 'type_not_allowed' | 'too_large'

export const MEDIA_ID = /^med_[A-Za-z0-9_-]{22}$/
export const MEDIA_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
/** The connector's 8 MiB per-response cap (SR-M-10); a longer body is a server bug. */
export const MEDIA_CHUNK_BYTES = 8 * 1024 * 1024
/** Manifest page: at most 200 items in 256 KiB of items, plus the envelope. */
export const MAX_MEDIA_MANIFEST_BYTES = 320 * 1024
const MAX_ITEMS = 200
const KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'pdf', 'file']
const REASONS: readonly MediaUnavailableReason[] = ['unavailable', 'type_not_allowed', 'too_large']
/** The SR-M-9 allowlist, by kind. The app re-sniffs downloaded bytes before rendering (SR-MC-2, D3). */
export const MEDIA_MIME: Readonly<Record<MediaKind, readonly string[]>> = {
  image: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/quicktime', 'video/webm'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/flac'],
  pdf: ['application/pdf'],
  file: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain; charset=utf-8',
    'text/markdown; charset=utf-8',
    'text/csv; charset=utf-8',
    'application/json'
  ]
}
const ETAG = /^"m1-[0-9a-f]{32}"$/
const UID = /^[A-Za-z0-9_-]{0,64}$/

export interface MediaMessageRef {
  /** state.db message_uid of the message that delivered the file. */
  uid: string
  /** state.db row id: the `row_id` of the transcript message (session.resume / session.history). */
  rowId: number
  /** 0-based position among the session's active messages. */
  index: number
}

interface MediaItemBase {
  kind: MediaKind
  /** Display name only: a basename, never a path (a path-like name reads `file`). */
  name: string
  /** Epoch seconds of the delivering message. */
  createdAt: number
  message: MediaMessageRef
  /** Position of this file among the message's deliveries. */
  ordinal: number
}

export interface MediaItemAvailable extends MediaItemBase {
  id: string
  available: true
  mime: string
  size: number
  etag: string
  /** Epoch seconds; after this the id is 404 and the manifest mints a new one. */
  expiresAt: number
}

/** Shown as "not available on this phone" in place of the literal `MEDIA:` tag (SR-MC-1). */
export interface MediaItemUnavailable extends MediaItemBase {
  id: null
  available: false
  reason: MediaUnavailableReason
}

export type MediaItem = MediaItemAvailable | MediaItemUnavailable

export interface MediaManifest {
  sessionId: string
  profile: string
  items: MediaItem[]
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: number | null
  /** True when the connector did not scan the whole transcript (5,000 messages or 2 s). */
  partial: boolean
  chunkBytes: number
}

export interface MediaFeature {
  version: 1
  chunkBytes: number
  idTtlS: number
  caps: Record<string, number>
  kinds: MediaKind[]
  thumbnails: false
}

/** One content response: at most 8 MiB of `[start, end]` of a file of `total` bytes. */
export interface MediaChunk {
  status: 200 | 206
  bytes: Uint8Array
  start: number
  end: number
  total: number
  etag: string
  mime: string
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function nat(v: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null
}

// Control, bidi, zero-width and other invisible characters never reach the screen.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8]/

/** SR-MC-1: a name is a basename. Anything path-like or invisible-bearing reads `file`. */
export function cleanMediaName(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 128) return 'file'
  if (/[/\\~]/.test(v) || v.startsWith('.') || INVISIBLE.test(v) || v !== v.trim()) return 'file'
  return v
}

function messageRef(v: unknown): MediaMessageRef | null {
  const m = obj(v)
  if (!m) return null
  const rowId = nat(m.row_id)
  const index = nat(m.index)
  const uid = typeof m.uid === 'string' && UID.test(m.uid) ? m.uid : ''
  return rowId === null || index === null ? null : { uid, rowId, index }
}

export function parseMediaItem(raw: unknown): MediaItem | null {
  const r = obj(raw)
  if (!r) return null
  const kind = KINDS.includes(r.kind as MediaKind) ? (r.kind as MediaKind) : null
  const message = messageRef(r.message)
  const ordinal = nat(r.ordinal, 10_000)
  const createdAt = nat(r.created_at) ?? 0
  if (!kind || !message || ordinal === null) return null
  const base = { kind, name: cleanMediaName(r.name), createdAt, message, ordinal }
  if (r.available === true) {
    const id = typeof r.id === 'string' && MEDIA_ID.test(r.id) ? r.id : null
    const mime = typeof r.mime === 'string' && MEDIA_MIME[kind].includes(r.mime) ? r.mime : null
    const size = nat(r.size)
    const etag = typeof r.etag === 'string' && ETAG.test(r.etag) ? r.etag : null
    const expiresAt = nat(r.expires_at)
    if (!id || !mime || size === null || !etag || expiresAt === null) return null
    return { ...base, id, available: true, mime, size, etag, expiresAt }
  }
  if (r.available === false && r.id === null) {
    const reason = REASONS.includes(r.reason as MediaUnavailableReason) ? (r.reason as MediaUnavailableReason) : 'unavailable'
    return { ...base, id: null, available: false, reason }
  }
  return null
}

/** `GET sessions/<sid>/media` → a manifest, or null when the reply is not one. Bad items are dropped. */
export function parseMediaManifest(raw: unknown): MediaManifest | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.items)) return null
  const sessionId = typeof r.session_id === 'string' && MEDIA_SESSION_ID.test(r.session_id) ? r.session_id : null
  if (!sessionId) return null
  const items: MediaItem[] = []
  const seen = new Set<string>()
  for (const raw of r.items.slice(0, MAX_ITEMS)) {
    const item = parseMediaItem(raw)
    if (!item) continue
    if (item.id !== null) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
    }
    items.push(item)
  }
  const limits = obj(r.limits)
  const chunk = nat(limits?.chunk_bytes)
  return {
    sessionId,
    profile: typeof r.profile === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.profile) ? r.profile : 'default',
    items,
    nextCursor: nat(r.next_cursor),
    partial: r.partial === true,
    chunkBytes: chunk && chunk <= MEDIA_CHUNK_BYTES ? chunk : MEDIA_CHUNK_BYTES
  }
}

/** `capabilities.features.media` (SR-M-16). null = the backend has no media route: no inline media. */
export function parseMediaFeature(capabilities: unknown): MediaFeature | null {
  const f = obj(obj(obj(capabilities)?.features)?.media)
  if (!f || f.version !== 1) return null
  const chunkBytes = nat(f.chunk_bytes)
  const idTtlS = nat(f.id_ttl_s)
  const capsIn = obj(f.caps)
  if (!chunkBytes || chunkBytes > MEDIA_CHUNK_BYTES || idTtlS === null || !capsIn) return null
  const caps: Record<string, number> = {}
  for (const [k, v] of Object.entries(capsIn)) {
    const n = nat(v)
    if (n !== null && /^[a-z_]{1,32}$/.test(k)) caps[k] = n
  }
  const kinds = Array.isArray(f.kinds) ? (f.kinds.filter((k) => KINDS.includes(k as MediaKind)) as MediaKind[]) : []
  return { version: 1, chunkBytes, idTtlS, caps, kinds, thumbnails: false }
}

/** `Content-Range: bytes a-b/total` → numbers, or null. */
export function parseContentRange(v: string | null | undefined): { start: number; end: number; total: number } | null {
  const m = /^bytes (\d{1,16})-(\d{1,16})\/(\d{1,16})$/.exec((v ?? '').trim())
  if (!m) return null
  const [start, end, total] = [Number(m[1]), Number(m[2]), Number(m[3])]
  return start <= end && end < total ? { start, end, total } : null
}

/** The `Range` header for `[start, end]` (end omitted = to EOF; the server clamps to 8 MiB). */
export function rangeHeader(start: number, end?: number): string {
  if (!Number.isInteger(start) || start < 0) throw new Error('bad range')
  if (end === undefined) return `bytes=${start}-`
  if (!Number.isInteger(end) || end < start) throw new Error('bad range')
  return `bytes=${start}-${end}`
}
