/**
 * Share intake adapter (PRD AC-37, D-6). Android: modules/hq-share's ShareTargetActivity stages
 * one pending item in the app cache; this reads it once and re-checks every field, because the
 * values started life in another app's intent. iOS: the stub returns nothing until the I4 share
 * extension (G4: platform code behind an adapter).
 *
 * The result only ever becomes a DRAFT (app/share.tsx): never a send, a pairing or an answer.
 */
import { requireOptionalNativeModule } from 'expo'
import { File, Paths } from 'expo-file-system'

import { MIB, safeMime, safeName } from '../attachments/attachments'

interface Native {
  takePending(): string | null
  discardAll(): void
}

const native = requireOptionalNativeModule<Native>('HqShare')

export const SHARE_TEXT_MAX = 8000
export const SHARE_FILE_MAX = 50 * MIB
/** A pending share older than this is stale (HQ was killed before it was picked up). */
export const SHARE_MAX_AGE_MS = 10 * 60 * 1000

export type SharedItem =
  | { kind: 'text'; text: string; subject: string; truncated: boolean }
  | { kind: 'file'; uri: string; name: string; mime: string; size: number }
  | { kind: 'error'; error: 'unsupported' | 'type' | 'empty' | 'source' | 'too_large' | 'unreadable'; name: string }

const ERRORS = new Set(['unsupported', 'type', 'empty', 'source', 'too_large', 'unreadable'])

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Strip control and bidi-override characters (they could disguise what lands in the draft). */
function plainText(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
}

/**
 * Parse and validate the native record. `inboxUri` is the share-inbox directory in our cache.
 * Exported for tests; the app calls takePendingShare().
 */
export function parseShare(raw: string | null, inboxUri: string, now: number): SharedItem | null {
  if (!raw || raw.length > 64 * 1024) return null
  let o: Record<string, unknown>
  try {
    const v = JSON.parse(raw) as unknown
    if (!v || typeof v !== 'object') return null
    o = v as Record<string, unknown>
  } catch {
    return null
  }
  if (o.v !== 1) return null
  const at = typeof o.at === 'number' ? o.at : 0
  if (!at || now - at > SHARE_MAX_AGE_MS || at - now > 60_000) return null
  if (o.kind === 'text') {
    const text = plainText(str(o.text)).slice(0, SHARE_TEXT_MAX)
    if (!text.trim()) return { kind: 'error', error: 'empty', name: '' }
    return { kind: 'text', text, subject: plainText(str(o.subject)).trim().slice(0, 200), truncated: o.truncated === true || str(o.text).length > SHARE_TEXT_MAX }
  }
  if (o.kind === 'file') {
    // Only a file the share target wrote: a random leaf name directly inside our share-inbox.
    const leaf = str(o.file)
    if (!/^[0-9a-f]{32}\.bin$/.test(leaf)) return null
    const size = typeof o.size === 'number' && Number.isFinite(o.size) ? o.size : 0
    const name = safeName(str(o.name), 'shared')
    if (size <= 0) return { kind: 'error', error: 'empty', name }
    if (size > SHARE_FILE_MAX) return { kind: 'error', error: 'too_large', name }
    const prefix = inboxUri.endsWith('/') ? inboxUri : `${inboxUri}/`
    return { kind: 'file', uri: `${prefix}${leaf}`, name, mime: safeMime(str(o.mime)), size }
  }
  if (o.kind === 'error') {
    const code = str(o.error)
    return { kind: 'error', error: (ERRORS.has(code) ? code : 'unreadable') as Extract<SharedItem, { kind: 'error' }>['error'], name: safeName(str(o.name), '') }
  }
  return null
}

function inboxUri(): string {
  return `${Paths.cache.uri.replace(/\/?$/, '/')}share-inbox/`
}

/** The pending share, if any. Reading it removes it. */
export function takePendingShare(now = Date.now()): SharedItem | null {
  if (!native) return null
  let raw: string | null = null
  try {
    raw = native.takePending()
  } catch {
    return null
  }
  const item = parseShare(raw, inboxUri(), now)
  if (!item || item.kind !== 'file') {
    // Nothing usable: no staged file may linger.
    if (raw && (!item || item.kind === 'error')) discardShares()
    return item
  }
  // Move the file out of the inbox so a second share can't delete it from under the draft.
  try {
    const src = new File(item.uri)
    const dest = new File(Paths.cache, `hq-attach-${src.name}`)
    src.move(dest)
    return { ...item, uri: dest.uri }
  } catch {
    discardShares()
    return { kind: 'error', error: 'unreadable', name: item.name }
  }
}

export function discardShares(): void {
  try {
    native?.discardAll()
  } catch {
    // nothing staged
  }
}

/** What the share screen says when the share target refused the item. */
export function shareErrorText(e: Extract<SharedItem, { kind: 'error' }>): string {
  const what = e.name ? `“${e.name}”` : 'That'
  switch (e.error) {
    case 'too_large':
      return `${what} is too large. HQ takes files up to 50 MB (25 MB for most types).`
    case 'type':
      return `${what} isn't a type HQ takes. Share text, a link, an image, a PDF or a document.`
    case 'empty':
      return `${what} was empty.`
    case 'source':
      return "HQ can't take files shared that way. Share from the app's own share button."
    case 'unsupported':
      return 'HQ takes one item at a time. Share a single item.'
    default:
      return `HQ couldn't read ${e.name ? `“${e.name}”` : 'what you shared'}.`
  }
}
