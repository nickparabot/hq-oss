/**
 * App wiring for agent media (SR-MC-5, SR-MC-7): the encrypted vault's files under
 * <document>/hq-media, and the only plaintext copies, which are short-lived:
 *
 *  - <cache>/hq-view/<random>/: what a native player or PdfRenderer reads while a file is open.
 *    Deleted when the viewer or player closes, when the app goes to the background (the lock cover
 *    follows background), again when it comes back to the foreground, and at every start
 *    (src/media/sweeps.ts has the lifecycle policy).
 *  - <cache>/hq-share/<time>-<random>/<name>: a copy handed to Share or Save. Deleted on the next
 *    foreground after 15 minutes, and on every wipe.
 *
 * Screens import `mediaVault` and these helpers from here.
 */
import { Directory, File, Paths } from 'expo-file-system'
import * as SecureStore from 'expo-secure-store'

import { b64urlDecode } from '../pairing/bytes'
import { hardwareDeviceKey } from '../platform/device-key'
import { CONTENT_KEY_OPTIONS } from '../storage/content'
import { MediaVault, type MediaFiles } from './vault'

const ROOT = 'hq-media'
const VIEW = 'hq-view'
const SHARE = 'hq-share'
export const SHARE_TTL_MS = 15 * 60 * 1000

function rand(n = 12): string {
  return hardwareDeviceKey.randomBytes(n).replace(/[^A-Za-z0-9_-]/g, '')
}

function safe(part: string): string {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(part) || part.startsWith('.')) throw new Error('bad media file name')
  return part
}

export const mediaFiles: MediaFiles = {
  async read(backendId, entry, name) {
    const f = new File(Paths.document, ROOT, safe(backendId), safe(entry), safe(name))
    return f.exists ? f.bytes() : null
  },
  async write(backendId, entry, name, bytes) {
    const d = new Directory(Paths.document, ROOT, safe(backendId), safe(entry))
    if (!d.exists) d.create({ intermediates: true, idempotent: true })
    const f = new File(d, safe(name))
    const tmp = new File(d, `${safe(name)}.tmp`)
    if (tmp.exists) tmp.delete()
    tmp.create()
    tmp.write(bytes)
    if (f.exists) f.delete()
    tmp.move(f)
  },
  async removeEntry(backendId, entry) {
    const d = new Directory(Paths.document, ROOT, safe(backendId), safe(entry))
    if (d.exists) d.delete()
  },
  async removeBackend(backendId) {
    const d = new Directory(Paths.document, ROOT, safe(backendId))
    if (d.exists) d.delete()
  },
  async removeAll() {
    const d = new Directory(Paths.document, ROOT)
    if (d.exists) d.delete()
  },
  async entries(backendId) {
    const root = new Directory(Paths.document, ROOT)
    if (!root.exists) return []
    const out: { backendId: string; entry: string }[] = []
    for (const b of root.list()) {
      if (!(b instanceof Directory) || (backendId && b.name !== backendId)) continue
      for (const e of b.list()) if (e instanceof Directory) out.push({ backendId: b.name, entry: e.name })
    }
    return out
  }
}

export const mediaVault = new MediaVault({
  secrets: SecureStore,
  files: mediaFiles,
  random: (n) => b64urlDecode(hardwareDeviceKey.randomBytes(n)),
  secretOptions: CONTENT_KEY_OPTIONS
})

/** File extension by sniffed type (SR-MC-7: never from the server's name). */
const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json'
}

export function extensionFor(mime: string): string {
  return EXT[mime.split(';')[0].trim()] ?? 'bin'
}

/** A name safe for another app: the manifest's basename, its extension replaced by the sniffed one. */
export function shareName(name: string, mime: string): string {
  const stem = name.replace(/\.[A-Za-z0-9]{1,8}$/, '').replace(/[^A-Za-z0-9 _().-]/g, '_').replace(/^[.\s]+/, '').slice(0, 80) || 'file'
  return `${stem}.${extensionFor(mime)}`
}

export interface PlainFile {
  uri: string
  release(): void
}

/** SR-MC-5: the one plaintext copy a native player or PdfRenderer reads, until `release()`. */
export function writeViewFile(bytes: Uint8Array, mime: string): PlainFile {
  const dir = new Directory(Paths.cache, VIEW, rand())
  dir.create({ intermediates: true, idempotent: true })
  const f = new File(dir, `file.${extensionFor(mime)}`)
  f.create()
  f.write(bytes)
  return {
    uri: f.uri,
    release: () => {
      try {
        if (dir.exists) dir.delete()
      } catch {
        // Swept at the next start.
      }
    }
  }
}

/** A path for a rendered page bitmap next to its source (hq-view only). */
export function viewSibling(uri: string, name: string): string {
  return new File(new File(uri).parentDirectory, safe(name)).uri
}

/** SR-MC-7: the copy handed to Share or Save, in its own dated folder. */
export function writeShareFile(bytes: Uint8Array, name: string, mime: string): { uri: string; name: string } {
  const dir = new Directory(Paths.cache, SHARE, `${Date.now()}-${rand()}`)
  dir.create({ intermediates: true, idempotent: true })
  const clean = shareName(name, mime)
  const f = new File(dir, clean)
  f.create()
  f.write(bytes)
  return { uri: f.uri, name: clean }
}

function removeDir(...parts: string[]): void {
  try {
    const d = new Directory(Paths.cache, ...parts)
    if (d.exists) d.delete()
  } catch {
    // Best effort; the next sweep retries.
  }
}

/** Every plaintext view copy (wipe, background, foreground, app start). */
export function sweepViewFiles(): void {
  removeDir(VIEW)
}

/** Share copies older than 15 minutes (next foreground), or all of them (`all`: wipe). */
export function sweepShareFiles(all = false, now = Date.now()): void {
  try {
    const root = new Directory(Paths.cache, SHARE)
    if (!root.exists) return
    for (const d of root.list()) {
      const at = Number(/^(\d+)-/.exec(d.name)?.[1] ?? 0)
      if (all || !at || now - at > SHARE_TTL_MS) d.delete()
    }
  } catch {
    // Best effort.
  }
}

/** Wipe paths (SR-MC-5): a backend's vault plus every plaintext copy (they aren't per backend). */
export async function wipeBackendMedia(backendId: string): Promise<void> {
  await mediaVault.wipe(backendId)
  sweepViewFiles()
  sweepShareFiles(true)
}

/** First launch after install: the media key and all three directories. */
export async function wipeAllMedia(): Promise<void> {
  await mediaVault.wipeAll()
  sweepViewFiles()
  sweepShareFiles(true)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Standard base64 (for data: URIs of images, which keeps decoded images off the disk). */
export function base64(bytes: Uint8Array): string {
  const parts: string[] = []
  let line = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    line += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
    if (line.length >= 32768) {
      parts.push(line)
      line = ''
    }
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i] << 16
    line += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}==`
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    line += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`
  }
  parts.push(line)
  return parts.join('')
}
