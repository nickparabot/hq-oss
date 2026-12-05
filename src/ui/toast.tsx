/**
 * Toast (README §5.6): replaces Snackbar with the same API. A floating ink pill near the bottom of
 * the screen with an optional action (Undo). It fades and lifts in (200 ms ease-out, none under
 * reduce motion), announces itself politely, and hides after `ms`.
 *
 *   <Toast text={snack} action="Undo" onAction={undo} onHide={() => setSnack('')} />
 *
 * Empty `text` renders nothing. The action is a real 48 dp button.
 */
import { useEffect, useState } from 'react'
import { Animated, Pressable, StyleSheet, Text } from 'react-native'

import { animateTo } from './motion'
import { useReduceMotion, useTheme, useThemedStyles, type Theme } from './theme'

export function Toast({ text, action, onAction, onHide, ms = 4000 }: { text: string; action?: string; onAction?: () => void; onHide: () => void; ms?: number }) {
  const s = useThemedStyles(styles)
  const t = useTheme()
  const reduce = useReduceMotion()
  const [shown] = useState(() => new Animated.Value(0))
  useEffect(() => {
    if (!text) return
    const timer = setTimeout(onHide, ms)
    return () => clearTimeout(timer)
  }, [text, ms, onHide])
  useEffect(() => {
    if (!text) {
      shown.setValue(0)
      return
    }
    const run = animateTo(shown, 1, t.motion.duration.fast, reduce)
    return () => run?.stop()
  }, [text, shown, reduce, t])
  if (!text) return null
  const lift = shown.interpolate({ inputRange: [0, 1], outputRange: [t.space.xs, 0] })
  return (
    <Animated.View style={[s.toast, { opacity: shown, transform: [{ translateY: lift }] }]} accessibilityLiveRegion="polite" accessibilityRole="alert" testID="toast">
      <Text style={s.text}>{text}</Text>
      {action && onAction ? (
        <Pressable onPress={onAction} accessibilityRole="button" accessibilityLabel={action} style={({ pressed }) => [s.action, pressed && s.pressed]} hitSlop={8}>
          <Text style={s.actionText}>{action}</Text>
        </Pressable>
      ) : null}
    </Animated.View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    toast: {
      position: 'absolute',
      left: t.space.md,
      right: t.space.md,
      bottom: t.space.sm,
      minHeight: t.size.tap + t.space.xxs,
      borderRadius: t.radius.card,
      paddingLeft: t.space.screen,
      paddingRight: t.space.xs,
      paddingVertical: t.space.xxs,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      backgroundColor: t.colors.primary,
      ...(t.scheme === 'light' ? t.shadow.float : null)
    },
    text: { ...t.type.callout, color: t.colors.onPrimary, flex: 1 },
    action: { minHeight: t.size.tap, minWidth: 64, paddingHorizontal: t.space.sm, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center' },
    actionText: { ...t.type.calloutMedium, color: t.colors.onPrimary },
    pressed: { opacity: 0.7 }
  })
