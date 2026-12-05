import { File, Paths } from 'expo-file-system'
import * as SecureStore from 'expo-secure-store'

import { wipeAllMedia } from '../media/storage'
import { clearSecureStoreOnFirstLaunch, type InstallMarker } from './first-launch'

const MARKER_NAME = '.hq-install-marker'

function documentMarker(): InstallMarker {
  const file = new File(Paths.document, MARKER_NAME)
  return {
    exists: () => file.exists,
    create: () => {
      file.create({ overwrite: true })
      file.write('1')
    }
  }
}

/** Run once at startup, before anything reads secure storage. */
export async function prepareSecureStorage(): Promise<boolean> {
  const first = await clearSecureStoreOnFirstLaunch(SecureStore, documentMarker())
  // SR-MC-5: the first launch after an install also drops the media cache and its plaintext dirs
  // (the key itself is in SECURE_KEYS above).
  if (first) await wipeAllMedia().catch(() => undefined)
  return first
}
