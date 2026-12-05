/**
 * R-SCR-1 "Allow screenshots" (Kuda 2026-10-30, ruled by Nick). Stored on this device only (not
 * per backend), in expo-secure-store. Default OFF: a missing or unreadable value means off.
 *
 *  - enable(): Class 3 biometric first (no PIN fallback). Cancel or any failure changes nothing.
 *  - disable(): no biometric; the window is made secure first, then the value is removed.
 *
 * Nothing reads route params, deep links, intents or backend messages here: the only callers are
 * the Settings screen's switch and the boot sequence (start()). See src/settings/screenshots.test.ts.
 */
import type { BiometricPromptText } from '../pairing/key-api'
import { keyErrorCode } from '../pairing/key-api'
import type { ScreenSecurity } from '../platform/screen-security'

export const SCREENSHOTS_KEY = 'hq.settings.screenshots.v1'
const ON = 'allow'

export interface SettingStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

export const ENABLE_PROMPT: BiometricPromptText = {
  title: 'Allow screenshots',
  subtitle: 'Confirm with your fingerprint or face',
  cancel: 'Cancel'
}

export type EnableResult = { ok: true } | { ok: false; code: string }

export interface ScreenshotSetting {
  read(): Promise<boolean>
  /** Boot: after secure storage is prepared. Clears the flag only if the stored value is ON. */
  start(): Promise<boolean>
  enable(): Promise<EnableResult>
  disable(): Promise<void>
}

export function createScreenshotSetting(deps: { store: SettingStore; screen: ScreenSecurity; confirm: (prompt: BiometricPromptText) => Promise<void> }): ScreenshotSetting {
  const read = async () => {
    try {
      return (await deps.store.getItemAsync(SCREENSHOTS_KEY)) === ON
    } catch {
      return false
    }
  }
  return {
    read,
    async start() {
      const on = await read()
      await deps.screen.start(on)
      return on
    },
    async enable() {
      try {
        await deps.confirm(ENABLE_PROMPT)
      } catch (error) {
        return { ok: false, code: keyErrorCode(error) }
      }
      try {
        await deps.store.setItemAsync(SCREENSHOTS_KEY, ON)
      } catch {
        return { ok: false, code: 'store_failed' }
      }
      await deps.screen.setAllowed(true)
      return { ok: true }
    },
    async disable() {
      await deps.screen.setAllowed(false)
      await deps.store.deleteItemAsync(SCREENSHOTS_KEY).catch(() => undefined)
    }
  }
}
