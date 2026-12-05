/**
 * Wiring for the share target: take the staged item (boot, and each time HQ comes to the front)
 * and open /share from whichever screen is showing. The route reads the item from memory only,
 * never from a URL (app/+native-intent.tsx sends every system URL to "/").
 */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect } from 'react'

import { discard } from '../attachments/local'
import { takePendingShare } from '../platform/share-intake'
import { claimPresentation, heldShare, holdShare, onShareHeld } from './index'

/** Pull a staged share (if any) into memory. */
export function intakeShare(): void {
  const item = takePendingShare()
  if (!item) return
  const old = heldShare()
  if (old?.kind === 'file') discard(old)
  holdShare(item)
}

/** Screens under the root stack call this: it opens /share once per held item. */
export function useSharePresenter(): void {
  const present = useCallback(() => {
    if (claimPresentation()) router.push('/share')
  }, [])
  useFocusEffect(present)
  useEffect(() => onShareHeld(present), [present])
}
