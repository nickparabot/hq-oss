/**
 * The chat's link banner (A3.2). Says what the socket is doing in plain words. While HQ is
 * reconnecting after coming back it reads "Reconnecting…"; once an attempt has failed the whole
 * banner becomes one large "Tap to retry" target that calls `onRetry` (BackendConnection.resume,
 * which dials at once instead of waiting out the backoff).
 */
import { Pressable, StyleSheet, Text, View } from 'react-native'

import type { LinkStatus } from '../chat/connection'
import { usePalette } from './index'
import { type } from './theme'

/** A failure has happened and the user can do something about it now. */
export function canRetry(s: Pick<LinkStatus, 'state' | 'attempt'>): boolean {
  return s.state === 'offline' || s.state === 'suspended' || (s.state === 'reconnecting' && s.attempt > 0)
}

export function linkText(s: Pick<LinkStatus, 'state' | 'detail' | 'attempt'>): string {
  switch (s.state) {
    case 'connecting':
      return 'Connecting…'
    case 'reconnecting':
      return s.attempt > 0 ? s.detail || 'Reconnecting…' : 'Reconnecting…'
    case 'offline':
      return "You're offline or the backend is unreachable."
    case 'suspended':
      return 'Paused while HQ was in the background.'
    default:
      return s.detail || 'Not connected.'
  }
}

export function LinkBanner({ status, onRetry }: { status: LinkStatus; onRetry: () => void }) {
  const p = usePalette()
  const tone = status.state === 'revoked' || status.state === 'unauthorized' ? p.danger : p.warnText
  const text = linkText(status)
  if (!canRetry(status)) {
    return (
      <View style={[styles.banner, { backgroundColor: p.warnBg, borderColor: tone }]} accessibilityRole="alert" accessibilityLiveRegion="polite" testID="link-banner">
        <Text style={[type.callout, { color: tone }]}>{text}</Text>
      </View>
    )
  }
  return (
    <Pressable
      onPress={onRetry}
      accessibilityRole="button"
      accessibilityLabel={`${text} Tap to retry`}
      accessibilityLiveRegion="polite"
      testID="link-banner"
      style={({ pressed }) => [styles.banner, styles.retry, { backgroundColor: p.warnBg, borderColor: tone }, pressed && { opacity: 0.8 }]}
    >
      <Text style={[type.callout, styles.grow, { color: tone }]}>{text}</Text>
      <Text style={[type.calloutMedium, { color: p.primary }]}>Tap to retry</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  banner: { borderWidth: 1, borderRadius: 10, marginHorizontal: 12, marginTop: 8, padding: 10 },
  grow: { flex: 1 },
  retry: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 }
})
