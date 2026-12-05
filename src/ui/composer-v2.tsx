/**
 * Composer v2 controls (README §5.6, mockup 02, slice D3c). The text field itself stays in the chat
 * screen (keyboard wiring, src/ui/keyboard.test.tsx); these are the pieces around it.
 *
 *  - One black circle is the primary action: Send when idle, Steer while a turn runs and there is
 *    text (AC-17), Stop while a turn runs and the field is empty. Its accessible name says which.
 *  - Queue (AC-18) is a long-press on Steer, and also a visible chip while a turn runs, so it is
 *    never a hidden gesture: TalkBack gets it as a named custom action too.
 *  - Stop has a chip of its own whenever the circle is Steer, so stopping is always one tap.
 *
 * The semantics are the screen's (send / steer / queue / interrupt); nothing here sends.
 */
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'

import { PillButton } from './buttons'
import { Icon } from './icon'
import { useThemedStyles, type Theme } from './theme'

export type ComposerMode = 'send' | 'steer' | 'stop'

export function composerMode(running: boolean, hasText: boolean): ComposerMode {
  if (!running) return 'send'
  return hasText ? 'steer' : 'stop'
}

export const MODE_LABEL: Record<ComposerMode, string> = { send: 'Send', steer: 'Steer', stop: 'Stop the agent' }
export const QUEUE_LABEL = 'Queue for after this turn'

export function SendCircle({
  mode,
  disabled,
  busy = false,
  onPress,
  onQueue
}: {
  mode: ComposerMode
  disabled: boolean
  busy?: boolean
  onPress: () => void
  /** Steer only: long-press queues instead. */
  onQueue?: () => void
}) {
  const s = useThemedStyles(styles)
  const queue = mode === 'steer' && onQueue ? onQueue : undefined
  return (
    <Pressable
      onPress={onPress}
      onLongPress={queue}
      delayLongPress={400}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={MODE_LABEL[mode]}
      accessibilityHint={queue ? 'Hold to queue it for after this turn instead' : undefined}
      accessibilityState={{ disabled, busy }}
      accessibilityActions={queue ? [{ name: 'queue', label: QUEUE_LABEL }] : undefined}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'queue') queue?.()
      }}
      style={({ pressed }) => [s.circle, disabled && s.disabled, pressed && !disabled && s.pressed]}
      testID="send"
    >
      {busy ? <ActivityIndicator color={s.busy.color} /> : mode === 'stop' ? <Icon name="stop" color="onPrimary" filled size="sm" /> : <Icon name="send" color="onPrimary" />}
    </Pressable>
  )
}

/** While a turn runs: Queue (when there is text) and Stop (when the circle is not already Stop). */
export function RunningChips({ mode, onQueue, onStop }: { mode: ComposerMode; onQueue: () => void; onStop: () => void }) {
  const s = useThemedStyles(styles)
  if (mode !== 'steer') return null
  return (
    <View style={s.chips} testID="running-chips">
      <PillButton title="Queue" kind="secondary" compact inline icon="queue" onPress={onQueue} accessibilityLabel={QUEUE_LABEL} testID="queue-chip" />
      <PillButton title="Stop" kind="danger" compact inline icon="stop" onPress={onStop} accessibilityLabel={MODE_LABEL.stop} testID="stop-chip" />
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    circle: { width: t.size.tap, height: t.size.tap, borderRadius: t.radius.circle(t.size.tap), backgroundColor: t.colors.primary, alignItems: 'center', justifyContent: 'center' },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.8 },
    busy: { color: t.colors.onPrimary },
    chips: { flexDirection: 'row', gap: t.space.xs, paddingHorizontal: t.space.xxs }
  })
