/**
 * Attachments for a chat turn (PRD AC-35, AC-36, AC-38; feasibility §6; SR-10).
 *
 * Pure TS over an injected RPC and file reader, so the Node e2e harness runs this same code
 * against a real gateway (connector/tests/app-client/attachments.mjs). No React Native here.
 *
 * Paths over the gateway WebSocket, all base64 in one frame (chunked upload is a v2 connector
 * endpoint):
 *  - image  → `image.attach_bytes` (25 MiB decoded; the backend sniffs magic bytes). The phone
 *             has already resized it to a long edge of 2048 px and re-encoded it as JPEG.
 *  - pdf    → `pdf.attach` with `content_base64` (50 MiB, the backend renders up to 25 pages;
 *             error 5028 when the backend has no poppler).
 *  - file   → `file.attach` with a `data_url` and a client-enforced 25 MiB cap: the handler
 *             itself has no cap, and a 384 MiB frame would take the phone down first.
 *
 * Never `path`: `image.attach`, `pdf.attach` and `file.attach` all accept a gateway-side path,
 * and the phone has no business naming files on the backend.
 *
 * Erasable TypeScript only (no enums, no parameter properties): Node runs it with type stripping.
 */
import type { LocalMedia } from '../media/model'


export const MIB = 1024 * 1024

/** Caps per kind, checked before anything is read into memory or uploaded. */
export const LIMITS = {
  /** After the phone re-encodes it. Backend limit: prompt_attachments.py `_ATTACH_BYTES_MAX_BYTES`. */
  image: 25 * MIB,
  /** Backend limit `_PDF_ATTACH_MAX_BYTES`. */
  pdf: 50 * MIB,
  /** Client-enforced (feasibility §6): the handler has none. */
  file: 25 * MIB,
  /** An image straight from the camera, gallery or share sheet, before the phone resizes it. */
  sourceImage: 50 * MIB
} as const

export const PDF_MAX_PAGES = 25
/** AC-35: long edge after resizing. */
export const IMAGE_MAX_EDGE = 2048
/** AC-38: progress shows for anything over this. */
export const PROGRESS_THRESHOLD = 1 * MIB
/** At most this many attachments ride one message (one frame each). */
export const MAX_ATTACHMENTS = 6
/** Bytes read from the front of a file for the type check. */
export const SNIFF_BYTES = 16

export type AttachmentKind = 'image' | 'pdf' | 'file'
export type AttachmentStatus = 'ready' | 'uploading' | 'done' | 'failed'

export interface Attachment {
  id: string
  kind: AttachmentKind
  /** Display name, already sanitised. */
  name: string
  mime: string
  /** Bytes of what will be uploaded (after resizing, for images). */
  size: number
  /** Local file (file:// in the app's cache). Never a content:// URI from another app. */
  uri: string
  width?: number
  height?: number
  status: AttachmentStatus
  error?: string
}

export class AttachmentError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'AttachmentError'
    this.code = code
  }
}

// ── type checks ─────────────────────────────────────────────────────────────

export type Sniffed = 'jpeg' | 'png' | 'gif' | 'webp' | 'heic' | 'bmp' | 'pdf' | null

function startsWith(head: Uint8Array, bytes: number[], at = 0): boolean {
  if (head.length < at + bytes.length) return false
  for (let i = 0; i < bytes.length; i += 1) if (head[at + i] !== bytes[i]) return false
  return true
}

function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0))
}

/** What the first bytes say the file is. Declared MIME types and extensions are not trusted. */
export function sniff(head: Uint8Array): Sniffed {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a'))) return 'gif'
  if (startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8)) return 'webp'
  if (startsWith(head, ascii('ftyp'), 4) && (startsWith(head, ascii('heic'), 8) || startsWith(head, ascii('heix'), 8) || startsWith(head, ascii('mif1'), 8) || startsWith(head, ascii('avif'), 8))) return 'heic'
  if (startsWith(head, ascii('BM'))) return 'bmp'
  if (startsWith(head, ascii('%PDF-'))) return 'pdf'
  return null
}

const IMAGE_MIME: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp' }

/**
 * Decide the upload path from the bytes. A declared image or PDF type that the bytes don't back
 * up is refused (a renamed file is not quietly sent as something else).
 */
export function classify(head: Uint8Array, declaredMime: string, name: string): { kind: AttachmentKind; mime: string } {
  const s = sniff(head)
  const declared = (declaredMime || '').split(';')[0].trim().toLowerCase()
  if (s === 'pdf') return { kind: 'pdf', mime: 'application/pdf' }
  if (s) return { kind: 'image', mime: IMAGE_MIME[s] }
  if (declared.startsWith('image/') || declared === 'application/pdf' || /\.pdf$/i.test(name)) {
    throw new AttachmentError('type_mismatch', `${name || 'This file'} isn't the ${declared === 'application/pdf' || /\.pdf$/i.test(name) ? 'PDF' : 'image'} it says it is.`)
  }
  return { kind: 'file', mime: safeMime(declared) }
}

/** A MIME type safe to put in a data URL; anything odd becomes application/octet-stream. */
export function safeMime(mime: string): string {
  const m = (mime || '').split(';')[0].trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(m) ? m : 'application/octet-stream'
}

/** A file name for display and for the backend: no path, no control characters, at most 120 chars. */
export function safeName(name: string, fallback = 'attachment'): string {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .replace(/^\.+/, '')
  if (!base) return fallback
  if (base.length <= 120) return base
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : ''
  return base.slice(0, 120 - ext.length) + ext
}

/** "3.4 MB", "820 KB", "12 bytes". */
export function sizeLabel(bytes: number): string {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(bytes >= 10 * MIB ? 0 : 1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} bytes`
}

export function limitFor(kind: AttachmentKind): number {
  return LIMITS[kind]
}

/** Refuse anything over its cap before upload, with the limit in the message (AC-36). */
export function checkSize(kind: AttachmentKind, size: number, name: string): void {
  if (!Number.isFinite(size) || size <= 0) throw new AttachmentError('empty', `${name} is empty.`)
  const max = limitFor(kind)
  if (size > max) {
    const what = kind === 'pdf' ? 'PDFs' : kind === 'image' ? 'Images' : 'Files'
    throw new AttachmentError('too_large', `${name} is ${sizeLabel(size)}. ${what} can be up to ${sizeLabel(max)}.`)
  }
}

export function needsProgress(a: Pick<Attachment, 'size'>): boolean {
  return a.size > PROGRESS_THRESHOLD
}

// ── upload ──────────────────────────────────────────────────────────────────

export interface AttachRpc {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

export interface AttachIo {
  /** Base64 of the whole local file. Only called after checkSize passed. */
  readBase64(uri: string): Promise<string>
  /** Current size on disk; the cap is re-checked right before reading (the file may have changed). */
  sizeOf(uri: string): Promise<number>
}

export interface Uploaded {
  /** Gateway-side image paths queued on the session (images, PDF pages): detach them on failure. */
  imagePaths: string[]
  /** Text to put in the prompt: an `@file:` ref for files, the gateway's own label otherwise. */
  promptText: string
  /** PDFs: pages the backend actually rendered. */
  pages?: number
}

/** Base64 length → decoded bytes, without decoding. */
export function decodedLength(b64: string): number {
  const len = b64.length
  if (!len) return 0
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor((len * 3) / 4) - pad
}

function rpcCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'number' ? code : undefined
}

function rpcMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'upload failed'
}

/** Upload timeouts scale with size: 30 s plus 10 s per MiB, at most 5 minutes. */
export function uploadTimeoutMs(bytes: number): number {
  return Math.min(300_000, 30_000 + Math.ceil(bytes / MIB) * 10_000)
}

/** Map a gateway error to what the user sees. The draft and the attachment stay either way. */
export function uploadErrorMessage(kind: AttachmentKind, error: unknown): string {
  const code = rpcCode(error)
  if (kind === 'pdf' && code === 5028) return "This backend can't read PDFs yet."
  if (code === 4018) return kind === 'pdf' ? `The backend refused this PDF: it's over ${sizeLabel(LIMITS.pdf)}.` : `The backend refused it: it's over ${sizeLabel(LIMITS.image)}.`
  if (code === 4016) return "The backend doesn't accept this image type."
  if (code === 4017) return "The backend couldn't read this file."
  if (error instanceof AttachmentError) return error.message
  return `Upload failed: ${rpcMessage(error).slice(0, 160)}`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * Upload one attachment into a live session. Throws AttachmentError (code `upload`) with the
 * message to show; the caller keeps the draft and offers Retry (AC-38).
 */
export async function uploadAttachment(rpc: AttachRpc, sessionId: string, a: Attachment, io: AttachIo): Promise<Uploaded> {
  checkSize(a.kind, a.size, a.name)
  const onDisk = await io.sizeOf(a.uri)
  checkSize(a.kind, onDisk, a.name)
  const b64 = await io.readBase64(a.uri)
  // The cap again on what was actually read, in case the file grew between the checks.
  checkSize(a.kind, decodedLength(b64), a.name)
  const timeout = uploadTimeoutMs(onDisk)
  try {
    if (a.kind === 'image') {
      const r = await rpc.request<Record<string, unknown>>('image.attach_bytes', { session_id: sessionId, content_base64: b64, filename: a.name }, timeout)
      const path = str(r?.path)
      if (r?.attached === false || !path) throw new AttachmentError('upload', str(r?.message) || 'The backend did not take the image.')
      return { imagePaths: [path], promptText: str(r?.text) || `[User attached image: ${a.name}]` }
    }
    if (a.kind === 'pdf') {
      const r = await rpc.request<Record<string, unknown>>('pdf.attach', { session_id: sessionId, content_base64: b64, filename: a.name }, timeout)
      const pages = Array.isArray(r?.pages) ? r.pages : []
      const imagePaths = pages.map((p) => str((p as Record<string, unknown>)?.path)).filter(Boolean)
      if (r?.attached === false || !imagePaths.length) throw new AttachmentError('upload', 'The backend did not read any pages.')
      return { imagePaths, promptText: str(r?.text) || `[User attached PDF: ${a.name}]`, pages: imagePaths.length }
    }
    const r = await rpc.request<Record<string, unknown>>('file.attach', { session_id: sessionId, data_url: `data:${safeMime(a.mime)};base64,${b64}`, name: a.name }, timeout)
    const ref = str(r?.ref_text)
    if (r?.attached === false || !ref.startsWith('@file:')) throw new AttachmentError('upload', 'The backend did not take the file.')
    return { imagePaths: [], promptText: ref }
  } catch (error) {
    if (error instanceof AttachmentError) throw error
    throw new AttachmentError('upload', uploadErrorMessage(a.kind, error))
  }
}

/** Undo queued images after a failed send, so a retry doesn't attach them twice. Best effort. */
export async function detachImages(rpc: AttachRpc, sessionId: string, paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await rpc.request('image.detach', { session_id: sessionId, path }, 15_000)
    } catch {
      // The session may be gone; the next turn would have consumed them anyway.
    }
  }
}

/** The prompt text for a turn: what the user typed, then one line per attachment. */
export function composePrompt(text: string, parts: string[]): string {
  const body = text.trim()
  const extra = parts.map((p) => p.trim()).filter(Boolean)
  if (!extra.length) return body
  return body ? `${body}\n\n${extra.join('\n')}` : extra.join('\n')
}

/**
 * What the transcript shows for the user's own message (names, not backend paths). D0: a word,
 * not an emoji, names the kind (no emoji as icons; D3's bubbles render attachments as chips).
 */
export function displayText(text: string, attachments: Pick<Attachment, 'kind' | 'name'>[]): string {
  const lines = attachments.map((a) => `${a.kind === 'image' ? 'Image' : a.kind === 'pdf' ? 'PDF' : 'File'}: ${a.name}`)
  return composePrompt(text, lines)
}

/** D3 (AC-M17): the user's attachment as the chat's media model, for the same tiles and cards. */
export function asLocalMedia(a: Attachment): LocalMedia {
  return { local: true, key: a.id, kind: a.kind, name: a.name, size: a.size, mime: a.mime, uri: a.uri, ...(a.width && a.height ? { width: a.width, height: a.height } : {}) }
}

let counter = 0
export function attachmentId(): string {
  counter += 1
  return `a${Date.now().toString(36)}${counter}`
}
