/**
 * TS API for the Visa sign-in browser tab (HQ D11 A-V1, spec AC-86). Backed by the local Expo
 * module modules/hq-auth-tab: an Android Auth Tab (androidx.browser 1.9+) with an https App Link
 * redirect, falling back to a Custom Tab + the verified App Link. The iOS side throws
 * NotImplemented until an I-slice (ASWebAuthenticationSession).
 *
 * The result carries only the redirect URL. src/visa/authorize.ts validates it; nothing here logs it.
 */
import { requireOptionalNativeModule } from 'expo'

import { NotImplementedError, platformName } from './index'

export type AuthTabMode = 'auth_tab' | 'custom_tab'

export type AuthTabResult =
  | { type: 'success'; url: string; mode: AuthTabMode }
  | { type: 'cancel' | 'verification_failed' | 'verification_timed_out' | 'unknown'; mode: AuthTabMode }

export interface AuthTabSupport {
  platform: string
  implemented: boolean
  /** Package of the browser that will open (Android), or null when none supports Custom Tabs. */
  browser?: string | null
  customTabs: boolean
  authTab: boolean
}

export interface AuthTabBackend {
  support(): AuthTabSupport
  /** Opens `url`; resolves with the redirect to `https://<redirectHost><redirectPath>`, or how it ended. */
  authenticate(url: string, redirectHost: string, redirectPath: string): Promise<AuthTabResult>
}

type Native = {
  getSupport(): AuthTabSupport
  authenticate(url: string, redirectHost: string, redirectPath: string): Promise<AuthTabResult>
}

const native = requireOptionalNativeModule<Native>('HqAuthTab')

export const authTab: AuthTabBackend = {
  support: () => (native ? native.getSupport() : { platform: platformName, implemented: false, customTabs: false, authTab: false }),
  authenticate: (url, redirectHost, redirectPath) => {
    if (!native) return Promise.reject(new NotImplementedError('hq-auth-tab (native module not linked in this build)', platformName === 'ios' ? 'I-slice' : 'A-V1'))
    return native.authenticate(url, redirectHost, redirectPath)
  }
}
