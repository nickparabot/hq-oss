/**
 * The dialog store behind <DialogHost/> (src/ui/dialog.tsx). No React here, so sheet.tsx
 * (openExternal) can show a dialog without importing the host (no import cycle).
 */
export interface DialogButton {
  text: string
  style?: 'default' | 'cancel' | 'destructive'
  onPress?: () => void
}

export interface Dialog {
  id: number
  title: string
  message?: string
  buttons: DialogButton[]
}

let current: Dialog | null = null
let seq = 0
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) fn()
}

export function subscribeDialog(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Shows one dialog (a newer one replaces an open one). No buttons means a single OK. */
export function showDialog(title: string, message?: string, buttons?: DialogButton[]): void {
  current = { id: ++seq, title, message, buttons: buttons && buttons.length ? buttons : [{ text: 'OK' }] }
  emit()
}

/** Closes the open dialog without running any of its buttons. */
export function dismissDialog(): void {
  if (!current) return
  current = null
  emit()
}

/** For tests and the lock: the dialog on screen now, if any. */
export function currentDialog(): Readonly<Dialog> | null {
  return current
}

export function closeDialog(id: number) {
  if (current?.id === id) dismissDialog()
}
