/**
 * Play User Data policy: the in-app deletion path. One row in Settings > Privacy, "Delete my data",
 * that removes every backend paired with this phone through the same code path as "Unpair this
 * phone" (server-side revoke + push unregister + the full local wipe in `forgetBackend`), then opens
 * the account-deletion page, because the Muchiround Visa account itself is deleted by the web/support
 * flow in v1 (Legal's page: https://kudapara.com/hq/account-deletion).
 *
 * The orchestration is pure so the screen can be tested without a phone; the wiring lives in
 * delete-my-data-device.ts.
 */

import type { BackendRecord } from '../backends/store'

/** Legal publishes this page and the Play listing names it. Do not change without Harvey. */
export const ACCOUNT_DELETION_URL = 'https://kudapara.com/hq/account-deletion'

/** What one backend's removal achieved: the local wipe always happens; the revoke may not. */
export interface RemovalOutcome {
  /** The backend confirmed this device is revoked (or already was). False: unreachable. */
  revoked: boolean
}

export interface DeleteMyDataDeps {
  /** Every backend paired with this phone, whatever its status (active or revoked). */
  list: () => Promise<BackendRecord[]>
  /** Revoke this device at its backend (best effort) and forget it on this phone. */
  remove: (record: BackendRecord) => Promise<RemovalOutcome>
  /** Opens the account-deletion page. Resolves false when no browser could take it. */
  openAccountPage: (url: string) => Promise<boolean>
}

export interface DeleteMyDataResult {
  /** How many backends were paired when the row was tapped (0 is a normal case). */
  paired: number
  /** How many were removed from this phone (local wipe confirmed). */
  removed: number
  /** Of those, how many the backend did not confirm as revoked (it was unreachable). */
  unrevoked: number
  /**
   * True when the paired list could not be read. `paired: 0` then means "unknown", not "none":
   * there may be backends and data on this phone that were not touched.
   */
  listFailed: boolean
  accountPageOpened: boolean
}

/** How far the run has got, for the row's progress line ("Removing 2 of 3…"). */
export interface DeleteMyDataProgress {
  /** Backends handled so far (removed or failed). */
  done: number
  total: number
}

/**
 * Remove every backend, then open the account page. Never throws: a failure on one backend must not
 * leave the rest of the phone's data in place, and the page opens even with nothing paired.
 */
export async function deleteMyData(
  deps: DeleteMyDataDeps,
  onProgress?: (progress: DeleteMyDataProgress) => void
): Promise<DeleteMyDataResult> {
  let paired: BackendRecord[] = []
  let listFailed = false
  try {
    paired = await deps.list()
  } catch {
    listFailed = true
  }

  let done = 0
  let removed = 0
  let unrevoked = 0
  for (const record of paired) {
    try {
      const outcome = await deps.remove(record)
      removed += 1
      if (!outcome.revoked) unrevoked += 1
    } catch {
      // A local wipe failure (secure store, key store): carry on with the others.
    }
    done += 1
    onProgress?.({ done, total: paired.length })
  }

  let accountPageOpened = false
  try {
    accountPageOpened = await deps.openAccountPage(ACCOUNT_DELETION_URL)
  } catch {
    accountPageOpened = false
  }

  return { paired: paired.length, removed, unrevoked, listFailed, accountPageOpened }
}

/**
 * The one line the row shows afterwards. Plain words: what happened, what is still on the phone,
 * and what is left to do. Never claims deletion when data may remain, and never says the page is
 * open when the browser did not take it.
 */
export function deleteMyDataMessage(result: DeleteMyDataResult): string {
  const left = result.paired - result.removed
  let outcome: string
  if (result.listFailed) outcome = "Couldn't read this phone's backends, so nothing was removed. Try again."
  else if (left > 0) outcome = `Only ${result.removed} of ${result.paired} backends were removed; some data is still on this phone. Try again.`
  else if (result.unrevoked > 0) {
    const one = result.unrevoked === 1
    outcome = `Deleted from this phone, but ${one ? 'one backend' : `${result.unrevoked} backends`} didn't confirm the revoke.`
  } else if (result.removed > 0) outcome = 'Deleted from this phone.'
  else outcome = 'Nothing was paired with this phone.'

  return result.accountPageOpened
    ? `${outcome} The account deletion continues on the web page.`
    : `${outcome} The account deletion page didn't open.`
}
