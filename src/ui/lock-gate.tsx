/**
 * AC-56: while the app lock is on and locked, a full-screen cover hides the app, with one Unlock
 * button. Before the setting is read, and while the app is in the background with the lock on
 * (Anton A8 N-1), the cover is blank, so a locked app never flashes content.
 *
 * Anton A8 B-1: sheets are RN Modals and native alerts are AlertDialogs, each its own Android
 * window ABOVE the activity, so a plain view in the activity can't cover them. So:
 *  - the cover is itself a Modal, shown last, so it stacks above any window opened before it and
 *    is modal for TalkBack (back does nothing);
 *  - every Sheet reads LockCoverContext and is not visible while covered (src/ui/sheet.tsx);
 *  - HQ has no native alerts: confirms are in-app dialogs (src/ui/dialog.tsx, ESLint bans
 *    Alert.alert), rendered by the DialogHost below and dropped when the lock engages.
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AppState, Modal, StyleSheet, Text, View } from 'react-native'

import { keyErrorMessage } from '../pairing/key-api'
import type { AppLock } from '../settings/app-lock'
import { DialogHost } from './dialog'
import { PillButton } from './buttons'
import { Icon } from './icon'
import { Notice } from './index'
import { LockCoverContext } from './lock-context'
import { useThemedStyles, type Theme } from './theme'

export function useAppLock(lock: AppLock) {
  return useSyncExternalStore(
    (fn) => lock.subscribe(fn),
    () => lock.state()
  )
}

export function LockGate({ lock, children }: { lock: AppLock; children: ReactNode }) {
  const st = useThemedStyles(styles)
  const s = useAppLock(lock)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => lock.onAppState(state))
    return () => sub.remove()
  }, [lock])
  const unlock = () => {
    setBusy(true)
    setError('')
    lock
      .unlock()
      .catch((e: unknown) => setError(keyErrorMessage(e)))
      .finally(() => setBusy(false))
  }
  // Offer the prompt straight away when the cover appears.
  useEffect(() => {
    if (!s.locked) return
    // Deferred a tick: the prompt is an external call, its state updates land in callbacks.
    const t = setTimeout(unlock, 0)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.locked])
  const covered = !s.loaded || s.locked || s.hidden
  return (
    <LockCoverContext.Provider value={covered}>
      <View style={{ flex: 1 }}>
        {/* Covered content is also hidden from TalkBack (accessibilityViewIsModal is iOS-only). */}
        <View style={{ flex: 1 }} importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'} accessibilityElementsHidden={covered}>
          {children}
          <DialogHost />
        </View>
        <Modal visible={covered} animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => {}} testID="app-lock-modal">
          <View style={st.cover} testID="app-lock" accessibilityViewIsModal>
            {s.locked && !s.hidden ? (
              <>
                <View style={st.badge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                  <Icon name="lock" size="lg" color="ink" />
                </View>
                <Text style={st.title} accessibilityRole="header">
                  HQ is locked
                </Text>
                <Text style={st.body}>Unlock with your fingerprint to see your backends.</Text>
                {error ? <Notice tone="error">{error}</Notice> : null}
                <View style={st.action}>
                  <PillButton title="Unlock" icon="fingerprint" onPress={unlock} busy={busy} />
                </View>
              </>
            ) : null}
          </View>
        </Modal>
      </View>
    </LockCoverContext.Provider>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    // The cover is the canvas itself: calm, centred, one primary action.
    cover: { flex: 1, backgroundColor: t.colors.canvas, alignItems: 'center', justifyContent: 'center', padding: t.space.lg, gap: t.space.md },
    badge: { width: t.size.primaryTap + t.space.lg, height: t.size.primaryTap + t.space.lg, borderRadius: t.radius.circle(t.size.primaryTap + t.space.lg), backgroundColor: t.colors.surface, alignItems: 'center', justifyContent: 'center', marginBottom: t.space.xs },
    title: { ...t.type.title, color: t.colors.ink },
    body: { ...t.type.body, color: t.colors.ink2, textAlign: 'center' },
    action: { alignSelf: 'stretch', paddingTop: t.space.xs }
  })
