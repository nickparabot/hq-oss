/**
 * Buttons and floating chrome (README §5.6, slice D1):
 *
 *  - PillButton: the one button shape. `primary` is the ink pill (one per screen), `secondary` the
 *    grey pill for everything else, `danger` a grey pill with a risk-tone label (no outlines),
 *    `text` (D7) no fill at all, for a quiet way out (Cancel pairing) that must not compete with the
 *    pills around it. 56 dp by default, 48 dp `compact`; never below the 48 dp tap floor.
 *  - IconCircle: a 44 dp circle around one Lucide icon, with hit slop to a 48 dp target. `float`
 *    (white + the one soft shadow) for chrome over content, `secondary` inside sheets and cards,
 *    `primary` for the send / stop circle.
 *  - FloatingHeader: no bar. A back or close circle on the left, a title or a centre capsule (the
 *    agent capsule: avatar, name, status line), action circles on the right. It sits over the
 *    content, respects the top safe area, and lays a canvas fade behind itself so content scrolls
 *    under it. Screens pad their content with `useFloatingHeaderInset()`.
 */
import type { ReactNode } from 'react'
import { ActivityIndicator, Animated, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { AgentAvatar, type AvatarState } from './agent-avatar'
import { usePressScale } from './enter'
import { CanvasFade } from './fade'
import { Icon, type IconName } from './icon'
import { radius, shadow, size, space, type, useThemedStyles, type Theme } from './theme'

export type PillKind = 'primary' | 'secondary' | 'danger' | 'text'

/** The 4 dp that turn a 44 dp circle into a 48 dp target on every side. */
const CIRCLE_SLOP = (size.tap - size.iconButton) / 2

export function PillButton({
  title,
  onPress,
  kind = 'primary',
  busy = false,
  disabled = false,
  compact = false,
  inline = false,
  icon,
  accessibilityLabel,
  accessibilityHint,
  testID
}: {
  title: string
  onPress: () => void
  kind?: PillKind
  busy?: boolean
  disabled?: boolean
  /** 48 dp instead of 56 dp: secondary actions in rows and sheets. */
  compact?: boolean
  /** Size to the label instead of stretching to the column. */
  inline?: boolean
  /** Optional leading icon. The label stays the accessible name. */
  icon?: IconName
  /** Defaults to the title. Only for a short visible label whose spoken name must say more. */
  accessibilityLabel?: string
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(pillStyles)
  const off = disabled || busy
  const labelStyle = kind === 'primary' ? s.labelPrimary : kind === 'danger' ? s.labelDanger : s.labelSecondary
  const tint = kind === 'primary' ? 'onPrimary' : kind === 'danger' ? 'risk' : 'onSecondary'
  // D6b: a subtle press scale (transform only; none under reduce motion). The wrapper carries the
  // inline alignment so the pill keeps its old layout.
  const press = usePressScale()
  return (
    <Animated.View style={[inline && s.inline, { transform: [{ scale: press.scale }] }]} testID={testID ? `${testID}-scale` : undefined}>
      <Pressable
        onPress={onPress}
        onPressIn={off ? undefined : press.onPressIn}
        onPressOut={press.onPressOut}
        disabled={off}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? title}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ disabled: off, busy }}
        testID={testID}
        style={({ pressed }) => [
          s.pill,
          compact ? s.compact : s.regular,
          inline && s.inline,
          kind === 'primary' ? s.fillPrimary : kind === 'text' ? s.fillNone : s.fillSecondary,
          off && s.disabled,
          pressed && !off && s.pressed
        ]}
      >
        {busy ? (
          <ActivityIndicator color={labelStyle.color} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
        ) : (
          <View style={s.inner}>
            {icon ? <Icon name={icon} color={tint} /> : null}
            <Text style={[compact ? s.textCompact : s.text, labelStyle]} numberOfLines={1}>
              {title}
            </Text>
          </View>
        )}
      </Pressable>
    </Animated.View>
  )
}

const pillStyles = (t: Theme) =>
  StyleSheet.create({
    pill: { borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.lg },
    regular: { minHeight: t.size.primaryTap },
    compact: { minHeight: t.size.tap, paddingHorizontal: t.space.screen },
    inline: { alignSelf: 'flex-start' },
    fillPrimary: { backgroundColor: t.colors.primary },
    fillSecondary: { backgroundColor: t.colors.secondary },
    // No fill: the canvas or card shows through.
    fillNone: {},
    inner: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    text: t.type.bodyMedium,
    textCompact: t.type.calloutMedium,
    labelPrimary: { color: t.colors.onPrimary },
    labelSecondary: { color: t.colors.onSecondary },
    labelDanger: { color: t.colors.risk },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.8 }
  })

export type CircleVariant = 'float' | 'secondary' | 'primary'

export function IconCircle({
  icon,
  accessibilityLabel,
  onPress,
  variant = 'float',
  disabled = false,
  selected,
  accessibilityHint,
  testID
}: {
  icon: IconName
  /** Required: an icon-only control is named by its label alone. */
  accessibilityLabel: string
  onPress: () => void
  variant?: CircleVariant
  disabled?: boolean
  /** For toggles (pinned, muted); omitted for plain actions. */
  selected?: boolean
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(circleStyles)
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={CIRCLE_SLOP}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={selected === undefined ? { disabled } : { disabled, selected }}
      testID={testID}
      style={({ pressed }) => [s.circle, s[variant], disabled && s.disabled, pressed && !disabled && s.pressed]}
    >
      <Icon name={icon} color={variant === 'primary' ? 'onPrimary' : 'ink'} />
    </Pressable>
  )
}

const circleStyles = (t: Theme) =>
  StyleSheet.create({
    circle: { width: t.size.iconButton, height: t.size.iconButton, borderRadius: t.radius.circle(t.size.iconButton), alignItems: 'center', justifyContent: 'center' },
    float: { backgroundColor: t.colors.float, ...(t.scheme === 'light' ? t.shadow.float : null) },
    secondary: { backgroundColor: t.colors.secondary },
    primary: { backgroundColor: t.colors.primary },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.8 }
  })

/** One header action circle. */
export interface HeaderAction {
  icon: IconName
  accessibilityLabel: string
  onPress: () => void
  testID?: string
}

/** The vertical band the header occupies below the status bar: one circle plus breathing room. */
const HEADER_BAND = space.xs + size.tap + space.xs

/**
 * Top padding for content under a FloatingHeader, so its first line clears the circles at rest and
 * still scrolls under the fade.
 */
export function useFloatingHeaderInset(): number {
  return useSafeAreaInsets().top + HEADER_BAND
}

export function FloatingHeader({
  leading,
  onLeading,
  leadingLabel,
  title,
  center,
  start,
  actions = [],
  fade = true,
  topInset,
  style
}: {
  /** Back (chevron) or close (X) circle; omit on a tab root. */
  leading?: 'back' | 'close'
  onLeading?: () => void
  /** Defaults to "Back" / "Close". */
  leadingLabel?: string
  /** A plain title. Ignored when `center` is given. */
  title?: string
  /** A centre capsule slot, usually <AgentCapsule/>. */
  center?: ReactNode
  /**
   * A left-aligned slot that takes the leading circle's and the centre's place (the backend
   * capsule on a tab root, README §5.6). It gets all the width the action circles leave.
   */
  start?: ReactNode
  /** Right-hand action circles, at most two (one-handed reach, README §5.6). */
  actions?: HeaderAction[]
  /** The canvas fade behind the header. Off only over a surface that is not the canvas. */
  fade?: boolean
  /** Top safe-area inset; defaults to the device's (the dev showcase pins it). */
  topInset?: number
  style?: StyleProp<ViewStyle>
}) {
  const s = useThemedStyles(headerStyles)
  const device = useSafeAreaInsets().top
  const top = topInset ?? device
  const leadingNode =
    leading && onLeading ? (
      <IconCircle icon={leading === 'back' ? 'back' : 'close'} accessibilityLabel={leadingLabel ?? (leading === 'back' ? 'Back' : 'Close')} onPress={onLeading} testID="header-leading" />
    ) : null
  return (
    <View style={[s.wrap, { paddingTop: top + space.xs }, style]} testID="floating-header">
      {fade ? <CanvasFade edge="top" height={top + HEADER_BAND + space.md} /> : null}
      <View style={s.row}>
        {start ? (
          <View style={s.start}>{start}</View>
        ) : (
          <>
            {/* Equal-width sides keep the centre slot truly centred whatever sits left or right. */}
            <View style={[s.side, s.left]}>{leadingNode}</View>
            <View style={s.center}>
              {center ??
                (title ? (
                  <Text style={s.title} numberOfLines={1} accessibilityRole="header">
                    {title}
                  </Text>
                ) : null)}
            </View>
          </>
        )}
        <View style={[s.side, s.right]}>
          {actions.slice(0, 2).map((a) => (
            <IconCircle key={a.accessibilityLabel} icon={a.icon} accessibilityLabel={a.accessibilityLabel} onPress={a.onPress} testID={a.testID} />
          ))}
        </View>
      </View>
    </View>
  )
}

const SIDE = size.iconButton * 2 + space.xs

const headerStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { position: 'absolute', top: 0, left: 0, right: 0, paddingHorizontal: t.space.md, paddingBottom: t.space.xs, zIndex: 10 },
    row: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center' },
    side: { width: SIDE, flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    left: { justifyContent: 'flex-start' },
    right: { justifyContent: 'flex-end' },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    start: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
    title: { ...t.type.bodyMedium, color: t.colors.ink }
  })

/**
 * The centre capsule of a chat header: the agent's face, name and a status line ("Working",
 * "Waiting on you", "Idle 4 min"). Tappable when it opens the agent's details.
 */
export function AgentCapsule({
  profile,
  name,
  status,
  state = 'idle',
  onPress
}: {
  profile: string
  name: string
  status?: string
  state?: AvatarState
  onPress?: () => void
}) {
  const s = useThemedStyles(capsuleStyles)
  const label = status ? `${name}, ${status}` : name
  const body = (
    <>
      <AgentAvatar profile={profile} size={32} state={state} decorative />
      <View style={s.text}>
        <Text style={s.name} numberOfLines={1}>
          {name}
        </Text>
        {status ? (
          <Text style={s.status} numberOfLines={1}>
            {status}
          </Text>
        ) : null}
      </View>
    </>
  )
  if (!onPress) {
    return (
      <View style={s.capsule} accessible accessibilityRole="header" accessibilityLabel={label} testID="agent-capsule">
        {body}
      </View>
    )
  }
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} testID="agent-capsule" style={({ pressed }) => [s.capsule, pressed && s.pressed]}>
      {body}
    </Pressable>
  )
}

const capsuleStyles = (t: Theme) =>
  StyleSheet.create({
    capsule: {
      minHeight: t.size.tap,
      maxWidth: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      paddingLeft: t.space.xs,
      paddingRight: t.space.md,
      borderRadius: radius.pill,
      backgroundColor: t.colors.float,
      ...(t.scheme === 'light' ? shadow.float : null)
    },
    text: { flexShrink: 1 },
    name: { ...type.calloutMedium, color: t.colors.ink },
    status: { ...type.caption, color: t.colors.ink2 },
    pressed: { opacity: 0.8 }
  })
