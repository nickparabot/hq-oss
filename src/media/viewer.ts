/**
 * The full-screen media viewer's model (PRD F11, AC-M7..M9, Security SR-MC-5/7). Pure apart from
 * the injected deps: the route (app/media/[backend]/[session].tsx) and src/ui/media-viewer.tsx
 * render it, src/media/app.ts wires the platform.
 *
 *  - Hand-off: the chat puts the files it shows, in transcript order, plus the one tapped, in a
 *    one-slot store and pushes the route. Nothing about the files goes in the URL (no names, no
 *    ids, no paths: SR-MC-1/10). A cold start on the route (no hand-off) falls back to the chat's
 *    media controller, agent files only.
 *  - "Go to message": the viewer leaves the row id for the chat to scroll to, then closes.
 *  - Share and Save go through `exportMedia`: the first time per backend the SR-MC-7 notice sheet
 *    comes first ("This copy leaves HQ."); only Continue writes the hq-share copy.
 *    Android 9 and older have no MediaStore save without a storage permission (AC-78 allows none),
 *    so Save there hands the copy to the share sheet instead.
 *  - Zoom: pinch between 1x and 4x, double tap toggles 1x and 2.5x.
 */
import { isLocal, mediaKey, type ChatMedia } from './model'
import type { MediaLeavesSetting } from './leaves'
import { itemKey } from './runtime'

export interface ViewerEntry {
  media: ChatMedia
  /** The chat row the file belongs to (for "Go to message"). */
  anchorId: string
}

export interface ViewerSession {
  backendId: string
  storedId: string
  profile: string
  sender: string
  entries: ViewerEntry[]
  start: number
}

/** The controller's key for agent files, a stable local key for the user's own. */
export function viewerKey(m: ChatMedia): string {
  return isLocal(m) ? mediaKey(m) : itemKey(m)
}

let pending: ViewerSession | null = null
let goTo: { backendId: string; storedId: string; anchorId: string } | null = null

/** The chat hands the viewer its files before pushing the route. */
export function openViewer(session: ViewerSession): void {
  pending = { ...session, start: Math.max(0, Math.min(session.start, session.entries.length - 1)) }
}

/** The viewer reads (and keeps) the hand-off for its chat. Null after a cold start. */
export function viewerSession(backendId: string, storedId: string): ViewerSession | null {
  if (!pending || pending.backendId !== backendId || pending.storedId !== storedId) return null
  return pending
}

/** Drop the hand-off (the viewer closed). Local file URIs never outlive the viewer. */
export function closeViewer(): void {
  pending = null
}

export function requestGoTo(backendId: string, storedId: string, anchorId: string): void {
  goTo = { backendId, storedId, anchorId }
}

/** The chat, on focus: the row to scroll to, once. */
export function takeGoTo(backendId: string, storedId: string | null): string | null {
  if (!goTo || goTo.backendId !== backendId || goTo.storedId !== storedId) return null
  const id = goTo.anchorId
  goTo = null
  return id
}

/** "3 of 12" (AC-M7). One file reads nothing. */
export function positionText(index: number, count: number): string {
  return count > 1 ? `${index + 1} of ${count}` : ''
}

/** SR-MC-4: the viewer opens at most this many PDF pages (Anton D3 N-2). */
export const MAX_PDF_PAGES = 200

/** The pages the viewer pages through: the first 200 at most. */
export function viewerPageCount(total: number): number {
  return Math.max(0, Math.min(total, MAX_PDF_PAGES))
}

export const MIN_ZOOM = 1
export const MAX_ZOOM = 4
export const DOUBLE_TAP_ZOOM = 2.5
export const DOUBLE_TAP_MS = 280

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_ZOOM
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale))
}

/** Double tap: zoomed out → 2.5x, otherwise back to 1x. */
export function doubleTapZoom(scale: number): number {
  return scale > MIN_ZOOM + 0.01 ? MIN_ZOOM : DOUBLE_TAP_ZOOM
}

/** How far the zoomed content may pan on one axis so its edge never leaves the screen. */
export function clampPan(offset: number, scale: number, extent: number): number {
  const max = Math.max(0, ((scale - 1) * extent) / 2)
  return Math.max(-max, Math.min(max, offset))
}

export type SaveTarget = 'pictures' | 'movies' | 'music' | 'downloads'

/** Images to the gallery, video to Movies, audio to Music, everything else to Downloads. */
export function saveTargetFor(m: Pick<ChatMedia, 'kind'>): SaveTarget {
  return m.kind === 'image' ? 'pictures' : m.kind === 'video' ? 'movies' : m.kind === 'audio' ? 'music' : 'downloads'
}

export const SAVED_TEXT: Record<SaveTarget, string> = {
  pictures: 'Saved to Pictures',
  movies: 'Saved to Movies',
  music: 'Saved to Music',
  downloads: 'Saved to Downloads'
}

export type ExportAction = 'share' | 'save'

export interface ExportDeps {
  leaves: Pick<MediaLeavesSetting, 'needsNotice'>
  /** The file's bytes and sniffed type (agent files from the vault, the user's own from disk). */
  bytes: (m: ChatMedia) => Promise<{ bytes: Uint8Array; mime: string } | null>
  /** Writes the hq-share copy (SR-MC-7, 15 minute folder). */
  writeShare: (bytes: Uint8Array, name: string, mime: string) => { uri: string; name: string }
  share: (uri: string, mime: string, title: string) => Promise<void>
  save: (uri: string, name: string, mime: string, target: SaveTarget) => Promise<string>
  available: () => boolean
  /** MediaStore save needs Android 10 (API 29); older phones save through the share sheet. */
  canSaveDirect: () => boolean
}

export type ExportOutcome =
  | { kind: 'notice' }
  | { kind: 'shared' }
  | { kind: 'saved'; text: string }
  | { kind: 'error'; text: string }

/**
 * Share or Save one file. `acknowledged` is true once the notice sheet's Continue was tapped
 * (the caller records it in the leaves setting first).
 */
export async function exportMedia(action: ExportAction, m: ChatMedia, backendId: string, deps: ExportDeps, acknowledged = false): Promise<ExportOutcome> {
  if (!deps.available()) return { kind: 'error', text: `${action === 'share' ? 'Sharing' : 'Saving'} isn't available on this phone.` }
  if (!acknowledged && (await deps.leaves.needsNotice(backendId))) return { kind: 'notice' }
  let got: { bytes: Uint8Array; mime: string } | null = null
  try {
    got = await deps.bytes(m)
  } catch {
    got = null
  }
  if (!got) return { kind: 'error', text: "This file isn't on this phone. Load it first." }
  try {
    const copy = deps.writeShare(got.bytes, m.name, got.mime)
    if (action === 'share') {
      await deps.share(copy.uri, got.mime, copy.name)
      return { kind: 'shared' }
    }
    if (!deps.canSaveDirect()) {
      await deps.share(copy.uri, got.mime, copy.name)
      return { kind: 'shared' }
    }
    const target = saveTargetFor(m)
    await deps.save(copy.uri, copy.name, got.mime, target)
    return { kind: 'saved', text: SAVED_TEXT[target] }
  } catch {
    return { kind: 'error', text: action === 'share' ? "Couldn't share the file." : "Couldn't save the file." }
  }
}
