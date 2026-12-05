/**
 * The app's Visa client, wired to the real browser tab, fetch, secure storage and SecureRandom
 * (HQ D11 A-V1). Pure logic lives in client.ts / authorize.ts / tokens.ts / pkce.ts.
 */
import Constants from 'expo-constants'
import * as SecureStore from 'expo-secure-store'

import { b64urlDecode } from '../pairing/bytes'
import { authTab } from '../platform/auth-tab'
import { hardwareDeviceKey } from '../platform/device-key'
import { VisaClient } from './client'
import { visaConfig } from './config'
import type { FetchLike } from './tokens'

export { VisaClient, VISA_REFRESH_KEY, type SignInResult, type VisaIdentity, type TenantToken } from './client'
export { visaConfig, type VisaConfig } from './config'
export { VisaError, visaErrorText, type VisaErrorCode } from './errors'
export { registrationNonce } from './pkce'

function linkHost(): string | undefined {
  const host = (Constants.expoConfig?.extra as { appLinkHost?: unknown } | undefined)?.appLinkHost
  return typeof host === 'string' && host ? host : undefined
}

/** Same protection as the content key (Anton A8 N-3): readable only while unlocked, never migrates. */
export const VISA_SECRET_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

export const visa = new VisaClient({
  config: visaConfig(linkHost()),
  authenticate: (url, host, path) => authTab.authenticate(url, host, path),
  fetch: ((url, init) => fetch(url, init)) as FetchLike,
  secrets: SecureStore,
  random: (n) => b64urlDecode(hardwareDeviceKey.randomBytes(n)),
  secretOptions: VISA_SECRET_OPTIONS
})
