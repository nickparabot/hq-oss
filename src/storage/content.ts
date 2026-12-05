/**
 * App wiring for the encrypted content cache (vault.ts): the content key in expo-secure-store,
 * ciphertext files under <document>/hq-cache/<backendId>/<name>.bin, randomness from the device
 * key module (SecureRandom). Screens and stores import `contentCache` from here.
 */
import { Directory, File, Paths } from 'expo-file-system'
import * as SecureStore from 'expo-secure-store'

import { b64urlDecode } from '../pairing/bytes'
import { hardwareDeviceKey } from '../platform/device-key'
import { ContentCache, type BlobStore } from './vault'

const ROOT = 'hq-cache'

function dir(backendId: string): Directory {
  return new Directory(Paths.document, ROOT, backendId)
}

function file(backendId: string, name: string): File {
  return new File(Paths.document, ROOT, backendId, `${name}.bin`)
}

export const fileBlobs: BlobStore = {
  async read(backendId, name) {
    const f = file(backendId, name)
    return f.exists ? f.bytes() : null
  },
  async write(backendId, name, bytes) {
    const d = dir(backendId)
    if (!d.exists) d.create({ intermediates: true, idempotent: true })
    const f = file(backendId, name)
    // Write a sibling then swap, so a crash mid-write never leaves a torn entry under the name.
    const tmp = new File(Paths.document, ROOT, backendId, `${name}.tmp`)
    if (tmp.exists) tmp.delete()
    await tmp.write(bytes)
    if (f.exists) f.delete()
    tmp.move(f)
  },
  async remove(backendId, name) {
    const f = file(backendId, name)
    if (f.exists) f.delete()
  },
  async removeBackend(backendId) {
    const d = dir(backendId)
    if (d.exists) d.delete()
  }
}

/** Anton A8 N-3: the content key is readable only while the device is unlocked, never migrates. */
export const CONTENT_KEY_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

export const contentCache = new ContentCache({
  secrets: SecureStore,
  blobs: fileBlobs,
  random: (n) => b64urlDecode(hardwareDeviceKey.randomBytes(n)),
  secretOptions: CONTENT_KEY_OPTIONS
})
