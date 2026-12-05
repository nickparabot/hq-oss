/**
 * The phone side of attachments: pickers, the type check on the bytes, the AC-35 resize and the
 * file reader the upload uses. Everything lands in the app's cache as a file:// URI first, so the
 * upload never reads another app's content:// URI and the caps are checked on what is on disk.
 *
 * Permissions are asked at the point of use (AC-78): the camera when the user taps "Take photo".
 * The photo library and the file picker are system pickers and need no permission.
 */
import * as DocumentPicker from 'expo-document-picker'
import { File, Paths } from 'expo-file-system'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'

import {
  AttachmentError,
  IMAGE_MAX_EDGE,
  LIMITS,
  SNIFF_BYTES,
  attachmentId,
  checkSize,
  classify,
  safeName,
  sizeLabel,
  type AttachIo,
  type Attachment
} from './attachments'
import { PermissionNeeded } from '../ui/permission'

/** Upload reader: whole-file base64 and the size on disk. */
export const fileIo: AttachIo = {
  readBase64: (uri) => new File(uri).base64(),
  sizeOf: async (uri) => {
    const f = new File(uri)
    return f.exists ? f.size : 0
  }
}

function readHead(uri: string): Uint8Array {
  const handle = new File(uri).open()
  try {
    return handle.readBytesSync(SNIFF_BYTES)
  } finally {
    handle.close()
  }
}

/** Delete a cached copy. Never throws. */
export function discard(a: Pick<Attachment, 'uri'>): void {
  discardCached(a.uri)
}

/** Only ever deletes inside our own cache directory. */
function discardCached(uri: string): void {
  try {
    if (!uri.startsWith(Paths.cache.uri)) return
    const f = new File(uri)
    if (f.exists) f.delete()
  } catch {
    // already gone
  }
}

/** AC-35: long edge ≤ 2048 px, re-encoded as JPEG (this also drops EXIF, location included). */
async function resizeImage(uri: string, name: string, known?: { width: number; height: number }): Promise<Attachment> {
  let width = known?.width ?? 0
  let height = known?.height ?? 0
  if (!width || !height) {
    const probe = await ImageManipulator.manipulate(uri).renderAsync()
    width = probe.width
    height = probe.height
  }
  const ctx = ImageManipulator.manipulate(uri)
  const long = Math.max(width, height)
  if (long > IMAGE_MAX_EDGE) ctx.resize(width >= height ? { width: IMAGE_MAX_EDGE } : { height: IMAGE_MAX_EDGE })
  const ref = await ctx.renderAsync()
  const out = await ref.saveAsync({ format: SaveFormat.JPEG, compress: 0.85 })
  if (out.uri !== uri) discardCached(uri)
  const size = new File(out.uri).size
  const jpegName = `${safeName(name, 'photo').replace(/\.[A-Za-z0-9]{1,8}$/, '')}.jpg`
  checkSize('image', size, jpegName)
  return { id: attachmentId(), kind: 'image', name: jpegName, mime: 'image/jpeg', size, uri: out.uri, width: out.width, height: out.height, status: 'ready' }
}

/**
 * Turn a local file (already copied into our cache) into an attachment: type check on the bytes,
 * caps per kind, and the resize for images. Throws AttachmentError with the message to show.
 */
export async function prepareLocal(input: { uri: string; name: string; mime: string; size: number; width?: number; height?: number }): Promise<Attachment> {
  const name = safeName(input.name)
  const size = input.size || (await fileIo.sizeOf(input.uri))
  if (!size) throw new AttachmentError('empty', `${name} is empty.`)
  if (size > LIMITS.sourceImage) throw new AttachmentError('too_large', `${name} is ${sizeLabel(size)}. The most HQ takes is ${sizeLabel(LIMITS.sourceImage)}.`)
  const { kind, mime } = classify(readHead(input.uri), input.mime, name)
  if (kind === 'image') {
    const known = input.width && input.height ? { width: input.width, height: input.height } : undefined
    return resizeImage(input.uri, name, known)
  }
  checkSize(kind, size, name)
  return { id: attachmentId(), kind, name, mime, size, uri: input.uri, status: 'ready' }
}

/** Take a photo with the system camera. Asks for the camera permission now, not at start-up. */
export async function takePhoto(): Promise<Attachment | null> {
  const perm = await ImagePicker.requestCameraPermissionsAsync()
  if (!perm.granted) throw new PermissionNeeded('camera', perm.canAskAgain)
  const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1, exif: false })
  if (r.canceled || !r.assets?.[0]) return null
  const a = r.assets[0]
  return prepareLocal({ uri: a.uri, name: a.fileName || 'photo.jpg', mime: a.mimeType || 'image/jpeg', size: a.fileSize ?? 0, width: a.width, height: a.height })
}

/** Pick one photo with the system photo picker (no storage permission on Android 13+). */
export async function pickPhoto(): Promise<Attachment | null> {
  const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: false, quality: 1, exif: false })
  if (r.canceled || !r.assets?.[0]) return null
  const a = r.assets[0]
  return prepareLocal({ uri: a.uri, name: a.fileName || 'photo.jpg', mime: a.mimeType || '', size: a.fileSize ?? 0, width: a.width, height: a.height })
}

/** Pick one file with the Storage Access Framework picker; it is copied into our cache first. */
export async function pickFile(): Promise<Attachment | null> {
  const r = await DocumentPicker.getDocumentAsync({ type: '*/*', multiple: false, copyToCacheDirectory: true })
  if (r.canceled || !r.assets?.[0]) return null
  const a = r.assets[0]
  return prepareLocal({ uri: a.uri, name: a.name || 'file', mime: a.mimeType || '', size: a.size ?? 0 })
}
