/**
 * App wiring for the media controllers (src/media/runtime.ts): the real DeviceClient, the
 * encrypted vault, PDF page 1 through the platform PdfRenderer, and the wipe hooks. Screens call
 * `chatMedia(record, profile, storedId)`; tests build MediaController with fakes instead.
 */
import { createAudioPlayer, setAudioModeAsync } from 'expo-audio'
import { File } from 'expo-file-system'
import { AppState } from 'react-native'
import * as SecureStore from 'expo-secure-store'

import { clientFor, onBackendWiped } from '../backends'
import type { BackendRecord } from '../backends/store'
import { mediaNative } from '../platform/media'
import { createMediaLeavesSetting } from './leaves'
import { isLocal, type ChatMedia } from './model'
import { AudioCoordinator, type PlayableSource } from './playback'
import { disposeMediaControllers, itemKey, mediaControllerFor, type MediaController, type MediaPreview } from './runtime'
import { base64, mediaVault, viewSibling, writeShareFile, writeViewFile } from './storage'
import type { ExportDeps } from './viewer'

/** Bubble width of a PDF page, in px: sharp at phone width, small enough for ~100 KB-class PNGs. */
const PDF_PREVIEW_PX = 720

/**
 * SR-MC-4/5: page 1 rendered by PdfRenderer from a short-lived hq-view copy, read back into a
 * `data:` URI, and the copy released before this returns (no plaintext stays on disk).
 */
export function pdfFirstPage(bytes: Uint8Array): Promise<MediaPreview> {
  return pdfPage(bytes, 0, PDF_PREVIEW_PX)
}

/** Viewer pages are rendered wider than the bubble's page 1, for zoom. */
export const PDF_VIEWER_PX = 1440

/** One page (0-based) of a PDF as a `data:` URI, by the same rules as page 1 (SR-MC-4/5). */
export async function pdfPage(bytes: Uint8Array, page: number, width = PDF_VIEWER_PX): Promise<MediaPreview> {
  if (!mediaNative.available()) throw new Error('no PDF renderer on this phone')
  const view = writeViewFile(bytes, 'application/pdf')
  try {
    const out = viewSibling(view.uri, `page-${page + 1}.png`)
    const r = await mediaNative.renderPdfPage(view.uri, page, width, out)
    const png = await new File(out).bytes()
    return { uri: `data:image/png;base64,${base64(png)}`, width: r.width, height: r.height, pageCount: r.pageCount }
  } finally {
    view.release()
  }
}

export const mediaLeaves = createMediaLeavesSetting(SecureStore)

/** The media controller of one chat (one per backend and stored session id). */
export function chatMedia(record: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'>, profile: string, storedId: string): MediaController {
  return mediaControllerFor(record.id, storedId, () => ({
    client: clientFor(record),
    vault: mediaVault,
    backendId: record.id,
    sessionId: storedId,
    profile,
    pdfFirstPage,
    base64
  }))
}

// SR-MC-5: a wiped backend (forget, revoke, sign-out) loses its controllers and its told-once flag.
onBackendWiped((backendId) => {
  disposeMediaControllers(backendId)
  void mediaLeaves.forget(backendId).catch(() => undefined)
})

/** AC-M4: one inline audio item at a time, app-wide; nothing plays in the background (AC-33, G6). */
export const mediaAudio = new AudioCoordinator({
  create: (uri) => createAudioPlayer({ uri }),
  prepare: () => setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: false, interruptionMode: 'duckOthers', allowsRecording: false })
})

AppState.addEventListener('change', (state) => {
  if (state !== 'active') mediaAudio.stop()
})

/**
 * The file a player reads: the user's own local copy, or the agent file decrypted into a fresh
 * hq-view folder (SR-MC-5) that `release` deletes when playback stops.
 */
export async function audioSource(controller: MediaController | null, m: ChatMedia, key: string): Promise<PlayableSource> {
  if (isLocal(m)) return { uri: m.uri, release: () => undefined }
  const got = controller ? await controller.bytes(key) : null
  if (!got) throw new Error('not on this phone')
  return writeViewFile(got.bytes, got.meta.mime)
}

/** Video in the viewer reads the same short-lived hq-view copy as audio (SR-MC-5). */
export const playableSource = audioSource

/** The bytes Share and Save copy out (SR-MC-7): the vault for agent files, disk for the user's own. */
async function exportBytes(controller: MediaController | null, m: ChatMedia): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (isLocal(m)) return { bytes: await new File(m.uri).bytes(), mime: m.mime }
  if (!controller || !m.available) return null
  const got = await controller.bytes(itemKey(m))
  return got ? { bytes: got.bytes, mime: got.meta.mime } : null
}

export function exportDeps(controller: MediaController | null): ExportDeps {
  return {
    leaves: mediaLeaves,
    bytes: (m) => exportBytes(controller, m),
    writeShare: writeShareFile,
    share: (uri, mime, title) => mediaNative.share(uri, mime, title),
    save: (uri, name, mime, target) => mediaNative.saveToCollection(uri, name, mime, target),
    available: () => mediaNative.available(),
    canSaveDirect: () => mediaNative.sdkInt() >= 29
  }
}
