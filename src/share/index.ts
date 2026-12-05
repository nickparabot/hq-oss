/**
 * Share into HQ (PRD AC-37, D-6), JS side. The share target stages one item; the root layout
 * takes it (takePendingShare) and opens /share, where the user picks a backend and profile
 * (default: last used). "Open draft" hands the item to that chat's composer through `handoff`:
 * the chat shows it as an unsent draft. Nothing here sends, pairs or answers anything.
 */
import type { Attachment } from '../attachments/attachments'
import type { SharedItem } from '../platform/share-intake'
import type { SettingStore } from '../settings/screenshots'

// ── the item waiting on the share screen (memory only) ───────────────────────

let pending: SharedItem | null = null
let presented = false
const heldListeners = new Set<() => void>()

/** A new share replaces any older one that hasn't been opened as a draft yet. */
export function holdShare(item: SharedItem): void {
  pending = item
  presented = false
  for (const fn of heldListeners) fn()
}

export function heldShare(): SharedItem | null {
  return pending
}

export function clearHeldShare(): void {
  pending = null
  presented = false
}

/** True once per held share: the caller navigates to /share. */
export function claimPresentation(): boolean {
  if (!pending || presented) return false
  presented = true
  return true
}

export function onShareHeld(fn: () => void): () => void {
  heldListeners.add(fn)
  return () => heldListeners.delete(fn)
}

// ── composer handoff: share screen → chat screen ─────────────────────────────

export interface ComposerHandoff {
  text: string
  attachments: Attachment[]
}

const handoffs = new Map<string, ComposerHandoff>()

function handoffKey(backendId: string, profile: string): string {
  return `${backendId}\n${profile}`
}

export function putHandoff(backendId: string, profile: string, h: ComposerHandoff): void {
  handoffs.set(handoffKey(backendId, profile), h)
}

/** The chat screen takes it once, on mount. */
export function takeHandoff(backendId: string, profile: string): ComposerHandoff | null {
  const key = handoffKey(backendId, profile)
  const h = handoffs.get(key) ?? null
  handoffs.delete(key)
  return h
}

/** A shared text in the composer: the subject first when the text doesn't already carry it. */
export function sharedText(text: string, subject: string): string {
  const t = text.trim()
  const s = subject.trim()
  if (!s || t.includes(s)) return t
  return t ? `${s}\n${t}` : s
}

/** Merge into an existing draft: never overwrite what the user had typed. */
export function mergeDraft(draft: string, incoming: string, max: number): string {
  const d = draft.trim()
  const i = incoming.trim()
  if (!d) return i.slice(0, max)
  if (!i || d.includes(i)) return draft.slice(0, max)
  return `${draft.trimEnd()}\n\n${i}`.slice(0, max)
}

// ── last used backend + profile (device-local) ───────────────────────────────

export const LAST_TARGET_KEY = 'hq.share.last.v1'

export interface ShareTarget {
  backendId: string
  profile: string
}

export async function lastTarget(store: SettingStore): Promise<ShareTarget | null> {
  try {
    const raw = await store.getItemAsync(LAST_TARGET_KEY)
    const o = raw ? (JSON.parse(raw) as Partial<ShareTarget>) : null
    if (o && typeof o.backendId === 'string' && typeof o.profile === 'string') return { backendId: o.backendId, profile: o.profile }
  } catch {
    // none
  }
  return null
}

export async function rememberTarget(store: SettingStore, t: ShareTarget): Promise<void> {
  await store.setItemAsync(LAST_TARGET_KEY, JSON.stringify(t)).catch(() => undefined)
}
