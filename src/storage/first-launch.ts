/**
 * Secure storage (G10, SR-19). `expo-secure-store` is the only place small secrets
 * and identifiers live. iOS Keychain items survive an uninstall, so on the first
 * launch after an install we wipe every key the app has ever used. Android wipes
 * app data on uninstall anyway; the same code runs on both (G10: built now).
 *
 * SecureStore cannot enumerate keys, so every key MUST be declared in SECURE_KEYS.
 * Never remove a key from the list once shipped: an old install may still hold it.
 */

// hq.settings.screenshots.v1: R-SCR-1 "Allow screenshots" (src/settings/screenshots.ts). An iOS reinstall
// must start with it OFF, like everything else.
// hq.diag.push.v1 / hq.diag.links.v1: the A6.1 push-receipt and socket-close rings (src/diagnostics).
// Anton A8 N-5: the content-cache key (src/storage/vault.ts), the app lock setting
// (src/settings/app-lock.ts) and the dogfood counters (src/metrics/dogfood.ts).
// D3 (SR-MC-5, SR-MC-7): the media-cache key (src/media/vault.ts) and the "This copy leaves HQ"
// don't-show-again choice (src/media/leaves.ts).
// hq.visa.refresh.v1: the sealed Muchiround Visa refresh token (D11 A-V1, SR-50, src/visa/client.ts).
export const SECURE_KEYS = [
  'hq.backends.v1',
  'hq.device.id.v1',
  'hq.settings.screenshots.v1',
  'hq.diag.push.v1',
  'hq.diag.links.v1',
  'hq.cache.key.v1',
  'hq.settings.appLock.v1',
  'hq.metrics.dogfood.v1',
  'hq.media.key.v1',
  'hq.settings.mediaLeaves.v1',
  'hq.visa.refresh.v1'
] as const
export type SecureKey = (typeof SECURE_KEYS)[number]

export interface SecureStoreLike {
  deleteItemAsync(key: string): Promise<void>
}

export interface InstallMarker {
  exists(): boolean
  create(): void
}

/**
 * Returns true when this was the first launch of the install (and the store was wiped).
 * The marker lives in the app's document directory, which IS removed on uninstall
 * on both platforms, unlike the Keychain.
 */
export async function clearSecureStoreOnFirstLaunch(
  store: SecureStoreLike,
  marker: InstallMarker,
  keys: readonly string[] = SECURE_KEYS
): Promise<boolean> {
  if (marker.exists()) return false
  for (const key of keys) {
    await store.deleteItemAsync(key)
  }
  // Only mark after the wipe succeeded, so a crash mid-wipe retries next launch.
  marker.create()
  return true
}
