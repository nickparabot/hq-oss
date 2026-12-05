/**
 * The app's screenshot setting, wired to secure storage, the screen-security adapter and the
 * Class 3 gate. Kept apart from screenshots.ts so tests can build their own with fakes.
 */
import * as SecureStore from 'expo-secure-store'

import { confirmClass3, screenSecurity } from '../platform/screen-security'
import { createScreenshotSetting } from './screenshots'
import { createAppLock } from './app-lock'

export const screenshotSetting = createScreenshotSetting({ store: SecureStore, screen: screenSecurity, confirm: confirmClass3 })

/** AC-56: the app's one lock (src/ui/lock-gate.tsx shows it). */
export const appLock = createAppLock({ store: SecureStore, confirm: confirmClass3, screen: screenSecurity })
