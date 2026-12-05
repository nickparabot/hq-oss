/**
 * In-app confirms (Anton A8 B-1). `Alert.alert` is a native AlertDialog: its own window above the
 * activity, so the app lock cover can't hide it, and a confirm left open stays readable and
 * tappable behind "HQ is locked". Every dialog in HQ goes through `showDialog` instead (same call
 * shape as Alert.alert). <DialogHost/>, mounted inside LockGate, renders it as a Sheet:
 *
 *  - while the lock covers the app the Sheet is not visible (sheet.tsx reads the lock context);
 *  - when the lock engages, the open dialog is dropped: none of its buttons run, so after unlock
 *    the user starts again from the screen, never from a half-answered confirm.
 *
 * ESLint bans `Alert.alert` everywhere (eslint.config.js), so a new native dialog can't sneak in.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { ScrollView, Text } from 'react-native'

import { closeDialog, currentDialog, dismissDialog, subscribeDialog, type DialogButton } from './dialog-store'
import { usePalette } from './index'
import { useLockCovered } from './lock-context'
import { type } from './theme'
import { Sheet, SheetRow } from './sheet'

export { currentDialog, dismissDialog, showDialog, type DialogButton } from './dialog-store'

export function DialogHost() {
  const p = usePalette()
  const d = useSyncExternalStore(subscribeDialog, currentDialog)
  const covered = useLockCovered()
  // The lock engaged: drop the dialog, nothing it offered may run.
  useEffect(() => {
    if (covered) dismissDialog()
  }, [covered])
  if (!d) return null
  const cancel = d.buttons.find((b) => b.style === 'cancel')
  // Actions first, Cancel last (the sheet convention, see HighRiskSheet).
  const ordered = [...d.buttons.filter((b) => b.style !== 'cancel'), ...(cancel ? [cancel] : [])]
  const press = (b: DialogButton | undefined) => {
    closeDialog(d.id)
    b?.onPress?.()
  }
  return (
    <Sheet visible onClose={() => press(cancel)} title={d.title} showClose={false} scroll={false}>
      {d.message ? (
        <ScrollView style={{ maxHeight: 240, marginBottom: 8 }}>
          <Text style={[type.body, { color: p.text }]} testID="dialog-message">
            {d.message}
          </Text>
        </ScrollView>
      ) : null}
      {ordered.map((b, i) => (
        <SheetRow key={`${i}:${b.text}`} label={b.text} danger={b.style === 'destructive'} onPress={() => press(b)} />
      ))}
    </Sheet>
  )
}
