/**
 * The chat's media model (PRD F11): what a bubble renders, for both directions (AC-M17).
 *
 *  - `MediaItem` (src/media/wire.ts): a file the agent delivered, from the M1 manifest. Fetched
 *    only by its opaque id (R-MEDIA-1).
 *  - `LocalMedia`: a file the user attached from this phone. Rendered with the same tiles and cards
 *    while its local copy exists (the session keeps it until the chat closes).
 *
 * Pure: no React, no native modules.
 */
import type { MediaItem, MediaKind } from './wire'

export interface LocalMedia {
  local: true
  key: string
  kind: MediaKind
  name: string
  size: number
  mime: string
  /** file:// inside the app cache; may be gone after the chat closes. */
  uri: string
  width?: number
  height?: number
}

export type ChatMedia = MediaItem | LocalMedia

export function isLocal(m: ChatMedia): m is LocalMedia {
  return (m as LocalMedia).local === true
}

/** A stable key for lists and state maps. Unavailable items have no id, so they key by message. */
export function mediaKey(m: ChatMedia): string {
  if (isLocal(m)) return `local:${m.key}`
  return m.id ?? `gone:${m.message.rowId}:${m.ordinal}`
}

const UNITS = ['B', 'KB', 'MB', 'GB'] as const

/** "412 KB", "3.4 MB". Decimal-free under 10 of a unit is one decimal, else whole. */
export function bytesText(n: number): string {
  if (!Number.isFinite(n) || n < 0) return ''
  let v = n
  let u = 0
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024
    u++
  }
  if (u === 0) return `${Math.round(v)} B`
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)} ${UNITS[u]}`
}

export const KIND_LABEL: Record<MediaKind, string> = { image: 'Image', video: 'Video', audio: 'Audio', pdf: 'PDF', file: 'File' }

/** The type label of a file card: "Word document", "Spreadsheet", "Text". */
export function typeLabel(kind: MediaKind, mime: string | undefined, name: string): string {
  if (kind !== 'file') return KIND_LABEL[kind]
  const m = (mime ?? '').split(';')[0].trim()
  if (m.endsWith('wordprocessingml.document')) return 'Word document'
  if (m.endsWith('spreadsheetml.sheet')) return 'Spreadsheet'
  if (m.endsWith('presentationml.presentation')) return 'Presentation'
  if (m === 'text/markdown') return 'Markdown'
  if (m === 'text/csv') return 'CSV'
  if (m === 'application/json') return 'JSON'
  if (m === 'text/plain') return 'Text'
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]
  return ext ? `${ext.toUpperCase()} file` : 'File'
}

/**
 * The TalkBack name of a tile or card (AC-M22): "Image 2 of 6, screenshot-home.png, from Linus".
 */
export function mediaLabel(m: ChatMedia, position: { index: number; count: number }, sender: string): string {
  const kind = KIND_LABEL[m.kind]
  const pos = position.count > 1 ? ` ${position.index + 1} of ${position.count}` : ''
  return `${kind}${pos}, ${m.name}, from ${sender}`
}

/** The user's attachment lines the transcript text carries ("Image: cat.jpg"), cut when the tiles show them. */
export function withoutAttachmentLines(text: string, media: readonly LocalMedia[]): string {
  const lines = new Set(media.map((m) => `${m.kind === 'image' ? 'Image' : m.kind === 'pdf' ? 'PDF' : 'File'}: ${m.name}`))
  return text
    .split('\n')
    .filter((l) => !lines.has(l))
    .join('\n')
    .trim()
}
