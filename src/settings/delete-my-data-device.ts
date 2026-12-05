/**
 * App wiring for Settings > Privacy > "Delete my data" (Play User Data policy, in-app deletion).
 *
 * No new native dependency and no new network call: `Linking.openURL` is already in the app, and the
 * backend half is the same device revoke "Unpair this phone" uses. Unlike Unpair there is no
 * per-backend biometric prompt: one backend would mean one prompt per backend, and a fingerprint
 * lockout must never be able to trap a user inside data they asked us to delete (SR-19's intent).
 * The confirmation dialog is the consent for this action.
 */
import { Linking } from 'react-native'

import { backendStore, clientFor, forgetBackend } from '../backends'
import type { BackendRecord } from '../backends/store'
import { BackendHttpError } from '../backends/client'
import { createLogger } from '../log'
import { ACCOUNT_DELETION_URL, type DeleteMyDataDeps, type RemovalOutcome } from './delete-my-data'

const log = createLogger('delete-my-data')

/**
 * Revoke this device at its backend, then forget it here. The local wipe runs whatever the revoke
 * does: the user asked for the data to go, and the keys it would sign with are about to be deleted.
 */
export async function removeBackendAndData(record: BackendRecord): Promise<RemovalOutcome> {
  let revoked = record.status === 'revoked'
  if (!revoked) {
    try {
      await clientFor(record).revoke(record.deviceId)
      revoked = true
    } catch (e) {
      // Offline, backend down, or already revoked. G1: nothing is queued; see the card.
      log.warn('server revoke failed during delete-my-data', { status: e instanceof BackendHttpError ? e.status : 0 })
    }
  }
  // forgetBackend: beforeForget hooks (push unregister, ≤ 5 s), full local wipe, keys, record.
  await forgetBackend(record)
  return { revoked }
}

export const deviceDeletion: DeleteMyDataDeps = {
  list: () => backendStore.list(),
  remove: removeBackendAndData,
  openAccountPage: async (url) => {
    await Linking.openURL(url)
    return true
  }
}

export { ACCOUNT_DELETION_URL }
