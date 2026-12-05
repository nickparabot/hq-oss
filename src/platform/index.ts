/**
 * G4: the only place platform branching is allowed. `Platform.OS`, `Platform.select`
 * and `*.android.ts(x)` / `*.ios.ts(x)` files live under src/platform/ and nowhere
 * else (ESLint no-restricted-imports + scripts/guardrails/platform-files.mjs).
 * Every Android adapter has an iOS file next to it, even if it is a stub that throws
 * NotImplementedError with the deferred I-slice reference.
 */
import { Platform } from 'react-native'

export type PlatformName = 'android' | 'ios' | 'other'

export const platformName: PlatformName = Platform.OS === 'android' || Platform.OS === 'ios' ? Platform.OS : 'other'

export class NotImplementedError extends Error {
  constructor(feature: string, slice: string) {
    super(`${feature} is not implemented on this platform yet (${slice})`)
    this.name = 'NotImplementedError'
  }
}
