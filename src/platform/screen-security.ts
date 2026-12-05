/**
 * R-SCR-1 (Kuda 2026-10-30): screenshots are a user setting. This file is the ONE place that may
 * ask native code to clear FLAG_SECURE (guard rail SR-21, scripts/guardrails/sr21.mjs).
 *
 *  - The window starts secure: MainActivity.onCreate sets FLAG_SECURE before the first frame
 *    (plugins/with-secure-window.js, A2 N-3). `applied` starts true to match.
 *  - The flag is cleared only when ALL of these hold: start-up has read the stored setting, the
 *    setting is ON, and no sensitive surface holds the window (AC-82 / SR-21: pairing, Devices,
 *    approval / clarify / sudo / secret). Anything else wants it set.
 *  - Sensitive surfaces call acquire() and wait for it before they render. Holds are counted, so a
 *    nested surface closing never clears the flag under one that is still open.
 *  - Native calls run one at a time, in order, and each decides from the state at the moment it
 *    runs, so a stale "clear" queued earlier can't land after a surface took a hold.
 *
 * Backed by modules/hq-device-key (setScreenSecure; iOS is a no-op until its capture slice).
 */
import { requireOptionalNativeModule } from 'expo'

import type { BiometricPromptText } from '../pairing/key-api'
import { NotImplementedError, platformName } from './index'

export interface ScreenSecurityDriver {
  /** Sets (true) or clears (false) FLAG_SECURE; resolves once the window has the new flag. */
  setSecure(secure: boolean): Promise<void>
}

export interface ScreenSecurity {
  /** Start-up: called once with the stored setting. Before this, nothing is ever cleared. */
  start(allowScreenshots: boolean): Promise<void>
  /** The setting changed (enable already passed its biometric gate in src/settings). */
  setAllowed(allowScreenshots: boolean): Promise<void>
  /** A sensitive surface opens. Resolves (window secure) before it may render; release when closed. */
  acquire(): { ready: Promise<void>; release: () => void }
  /** True when the window is secure now and no queued call can clear it before a new hold counts. */
  isSecureNow(): boolean
  /** Re-assert the wanted state (e.g. after the activity was recreated). */
  refresh(): Promise<void>
  /** For tests and the settings screen. */
  snapshot(): { started: boolean; allowed: boolean; holds: number; applied: boolean | null }
}

export function createScreenSecurity(driver: ScreenSecurityDriver, onError: (what: string, error: unknown) => void = () => undefined): ScreenSecurity {
  let started = false
  let allowed = false
  let holds = 0
  // true / false = what the window has; null = unknown (refresh), which forces the next call.
  let applied: boolean | null = true
  let queued = 0
  let inflight = false
  let chain: Promise<void> = Promise.resolve()

  const wanted = () => !(started && allowed && holds === 0)

  function sync(): Promise<void> {
    queued += 1
    const run = chain.then(async () => {
      queued -= 1
      const secure = wanted()
      if (applied === secure) return
      inflight = true
      try {
        await driver.setSecure(secure)
        applied = secure
      } catch (error) {
        // A failed clear leaves the window secure (safe). A failed set means we don't know.
        if (secure) applied = null
        throw error
      } finally {
        inflight = false
      }
    })
    chain = run.catch((error: unknown) => onError(wanted() ? 'set' : 'clear', error))
    return run
  }

  const quiet = (p: Promise<void>) => p.catch(() => undefined)

  return {
    start(allowScreenshots) {
      allowed = allowScreenshots
      started = true
      return quiet(sync())
    },
    setAllowed(allowScreenshots) {
      allowed = allowScreenshots
      return quiet(sync())
    },
    acquire() {
      holds += 1
      let released = false
      const ready = sync()
      return {
        ready,
        release: () => {
          if (released) return
          released = true
          holds -= 1
          void quiet(sync())
        }
      }
    },
    // Queued calls decide when they run; if the flag is wanted now, a hold taken in the same
    // synchronous commit (useSecureSurface's layout effect) keeps it wanted when they do.
    isSecureNow: () => applied === true && !inflight && (queued === 0 || wanted()),
    refresh() {
      applied = null
      return quiet(sync())
    },
    snapshot: () => ({ started, allowed, holds, applied })
  }
}

// ---------------------------------------------------------------- native binding

interface Native {
  setScreenSecure?(secure: boolean): Promise<boolean>
  confirmClass3?(prompt: Record<string, string>): Promise<boolean>
}

const native = requireOptionalNativeModule<Native>('HqDeviceKey')

/** No native module (Jest, Expo Go): nothing to set or clear. */
export const nativeScreenDriver: ScreenSecurityDriver = {
  async setSecure(secure) {
    if (!native?.setScreenSecure) return
    await native.setScreenSecure(secure)
  }
}

/** The app's one instance. Sensitive surfaces use src/ui/secure-surface.tsx, not this directly. */
export const screenSecurity: ScreenSecurity = createScreenSecurity(nativeScreenDriver)

/**
 * R-SCR-1 enable gate: Class 3 BiometricPrompt bound to a device-level Keystore key (no PIN
 * fallback, Cancel button). Rejects with a key-api error code (biometric_cancelled, ...).
 */
export async function confirmClass3(prompt: BiometricPromptText): Promise<void> {
  if (!native?.confirmClass3) throw new NotImplementedError('Class 3 confirmation', platformName === 'ios' ? 'I2' : 'A2')
  const ok = await native.confirmClass3({ title: prompt.title, subtitle: prompt.subtitle ?? '', description: prompt.description ?? '', cancel: prompt.cancel ?? 'Cancel' })
  if (ok !== true) throw Object.assign(new Error('biometric_error'), { code: 'biometric_error' })
}
