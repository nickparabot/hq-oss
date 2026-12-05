/**
 * True while the app lock cover is up (AC-56; Anton A8 B-1). Sheets (RN Modals, their own Android
 * windows above the activity) and in-app dialogs read it and hide, so nothing stays readable or
 * tappable on top of "HQ is locked". Kept apart from lock-gate.tsx so sheet.tsx can read it
 * without an import cycle (lock-gate -> dialog -> sheet).
 */
import { createContext, useContext } from 'react'

export const LockCoverContext = createContext(false)

export function useLockCovered(): boolean {
  return useContext(LockCoverContext)
}
