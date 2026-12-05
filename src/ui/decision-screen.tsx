/**
 * The decision-screen frame and its parts (README §5.6, slice D4; mockup 03), shared by the
 * decision route (approval, clarify, sudo / secret, Kanban needs_input) and the card detail:
 *
 *   (x)              Decision
 *   [High risk]                                 <- RiskPill
 *   Linus wants to run                          <- DecisionTitle, line 1 (ink)
 *   this terminal command                       <- line 2 (ink-2)
 *   (face) Linus · hq.example                   <- AgentLine
 *   Command / Why / Checks ...                  <- Section
 *   ---------------------------------------------
 *   [            Deny            ]              <- footer: Deny is the ink pill
 *   [ (fp) Hold to approve once  ]
 *        Approves once. Fingerprint required.
 *
 * No bars and no outlines: the header floats over the content, the footer sits on the canvas.
 * Every control keeps a 48 dp floor (choices and inputs) or 56 dp (primary actions).
 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { ActivityIndicator, Animated, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { AgentAvatar } from './agent-avatar'
import { FloatingHeader, useFloatingHeaderInset } from './buttons'
import { usePressScale } from './enter'
import { CanvasFade } from './fade'
import { Icon, type IconName } from './icon'
import { space, useTheme, useThemedStyles, type Theme } from './theme'

/**
 * D6b: the canvas fade that rides above the sticky footer, so content scrolling towards the Deny /
 * Hold buttons dissolves instead of being hard-clipped at the footer's edge.
 */
export const FOOTER_FADE = space.xl

/** The decision frame: floating close header labelled "Decision", scrolling body, fixed footer. */
export function DecisionFrame({
  children,
  footer,
  label = 'Decision',
  leading = 'close',
  onClose,
  scroll
}: {
  children: ReactNode
  footer?: ReactNode
  label?: string
  /** Close (a modal decision) or back (a pushed screen such as the card detail). */
  leading?: 'close' | 'back'
  onClose: () => void
  /** Render the scroller yourself (the card detail's keyboard-aware one). */
  scroll?: (body: ReactNode, contentStyle: object) => ReactNode
}) {
  const s = useThemedStyles(frameStyles)
  const top = useFloatingHeaderInset()
  const contentStyle = [s.content, { paddingTop: top + s.content.gap }]
  return (
    <SafeAreaView style={s.screen} edges={['bottom', 'left', 'right']}>
      <Stack.Screen options={{ title: label, headerShown: false }} />
      {/* First in the tree for reading order; it floats over the content (zIndex) all the same. */}
      <FloatingHeader leading={leading} onLeading={onClose} title={label} />
      {scroll ? (
        scroll(children, contentStyle)
      ) : (
        <ScrollView contentContainerStyle={contentStyle} keyboardShouldPersistTaps="handled">
          {children}
        </ScrollView>
      )}
      {footer ? (
        <View style={s.footer} testID="decision-footer">
          <CanvasFade edge="bottom" height={FOOTER_FADE} style={s.footerFade} />
          {footer}
        </View>
      ) : null}
    </SafeAreaView>
  )
}

const frameStyles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    // The bottom inset clears the footer fade plus a breath, so the last card is fully reachable.
    content: { paddingHorizontal: t.space.screen, paddingBottom: FOOTER_FADE + t.space.md, gap: t.space.lg },
    footer: { paddingHorizontal: t.space.screen, paddingTop: t.space.sm, paddingBottom: t.space.md, gap: t.space.sm, backgroundColor: t.colors.canvas },
    // Sits just above the footer, over the bottom of the scrolling content.
    footerFade: { bottom: '100%' }
  })

export type PillTone = 'risk' | 'waiting' | 'quiet' | 'ok'

/** A small filled status pill. The text always says the state, so colour is never alone. */
export function RiskPill({ text, tone, icon, testID }: { text: string; tone: PillTone; icon?: IconName; testID?: string }) {
  const s = useThemedStyles(pillStyles)
  const ink = tone === 'risk' ? 'canvas' : tone === 'waiting' ? 'waitingInk' : tone === 'ok' ? 'ok' : 'ink2'
  return (
    <View style={[s.pill, s[tone]]} testID={testID}>
      {icon ? <Icon name={icon} size="sm" color={ink} /> : null}
      <Text style={[s.text, s[`${tone}Text`]]}>{text}</Text>
    </View>
  )
}

const pillStyles = (t: Theme) =>
  StyleSheet.create({
    pill: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, borderRadius: t.radius.pill, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs },
    text: t.type.captionMedium,
    // Canvas on risk: about 4.5:1 in light and 6:1 in dark (the DecisionCard pill, D2).
    risk: { backgroundColor: t.colors.risk },
    riskText: { color: t.colors.canvas },
    waiting: { backgroundColor: t.colors.waitingTint },
    waitingText: { color: t.colors.waitingInk },
    quiet: { backgroundColor: t.colors.secondary },
    quietText: { color: t.colors.ink2 },
    ok: { backgroundColor: t.colors.secondary },
    okText: { color: t.colors.ok }
  })

/** Two-line title: who (ink) and what (ink-2). One header element for screen readers. */
export function DecisionTitle({ who, what, testID }: { who: string; what: string; testID?: string }) {
  const s = useThemedStyles(titleStyles)
  return (
    <View accessible accessibilityRole="header" accessibilityLabel={`${who} ${what}`} testID={testID}>
      <Text style={s.who}>{who}</Text>
      <Text style={s.what} selectable>
        {what}
      </Text>
    </View>
  )
}

const titleStyles = (t: Theme) =>
  StyleSheet.create({
    who: { ...t.type.title, color: t.colors.ink },
    what: { ...t.type.title, color: t.colors.ink2 }
  })

/** The agent's face and a short context line. No face when the agent isn't known. */
export function AgentLine({ profile, text }: { profile?: string; text: string }) {
  const s = useThemedStyles(lineStyles)
  return (
    <View style={s.row}>
      {profile ? <AgentAvatar profile={profile} size={24} decorative /> : null}
      <Text style={s.text} numberOfLines={2}>
        {text}
      </Text>
    </View>
  )
}

const lineStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    text: { ...t.type.callout, color: t.colors.ink2, flexShrink: 1 }
  })

/** A titled block (Command, Why, Checks, Comments). Sentence case, no uppercase labels (A13). */
export function Section({ label, note, tone = 'ink2', children, testID }: { label: string; note?: string; tone?: 'ink2' | 'risk'; children?: ReactNode; testID?: string }) {
  const s = useThemedStyles(sectionStyles)
  return (
    <View style={s.wrap} testID={testID}>
      <View>
        <Text style={[s.label, tone === 'risk' && s.risk]} accessibilityRole="header">
          {label}
        </Text>
        {note ? <Text style={s.note}>{note}</Text> : null}
      </View>
      {children}
    </View>
  )
}

const sectionStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.xs },
    label: { ...t.type.calloutMedium, color: t.colors.ink },
    risk: { color: t.colors.risk },
    note: { ...t.type.caption, color: t.colors.ink2 }
  })

/**
 * One answer as a pill. `recommended` fills it ink with a "Recommended" line inside; `selected`
 * fills it ink; a `check` pill (multi-select) shows a box icon. Callers order the recommended pill
 * last, so it lands on the right, on the thumb's side.
 */
export function ChoicePill({
  label,
  accessibilityLabel,
  accessibilityHint,
  role = 'button',
  onPress,
  selected = false,
  recommended = false,
  check,
  busy = false,
  disabled = false
}: {
  label: string
  accessibilityLabel?: string
  accessibilityHint?: string
  role?: 'button' | 'checkbox'
  onPress: () => void
  selected?: boolean
  recommended?: boolean
  /** Multi-select: the box icon's state. */
  check?: boolean
  busy?: boolean
  disabled?: boolean
}) {
  const s = useThemedStyles(choiceStyles)
  const filled = selected
  // D6b: the pill press scale (transform only; none under reduce motion).
  const press = usePressScale()
  return (
    <Animated.View style={[s.scale, { transform: [{ scale: press.scale }] }]}>
      <Pressable
        onPress={onPress}
        onPressIn={disabled ? undefined : press.onPressIn}
        onPressOut={press.onPressOut}
        disabled={disabled}
        accessibilityRole={role}
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ checked: role === 'checkbox' ? selected : undefined, selected, disabled, busy }}
        style={({ pressed }) => [s.pill, filled ? s.filled : s.plain, pressed && !disabled && s.pressed, disabled && s.off]}
      >
        <View style={s.row}>
          {busy ? <ActivityIndicator color={filled ? s.labelFilled.color : s.label.color} /> : check !== undefined ? <Icon name={check ? 'squareCheck' : 'square'} color={filled ? 'onPrimary' : 'ink2'} /> : null}
          <View style={s.text}>
            <Text style={[s.label, filled && s.labelFilled]}>{label}</Text>
            {recommended ? <Text style={[s.hint, filled && s.hintFilled]}>Recommended</Text> : null}
          </View>
        </View>
      </Pressable>
    </Animated.View>
  )
}

const choiceStyles = (t: Theme) =>
  StyleSheet.create({
    // 24 dp corners on a 48 dp floor read as a full pill; a two-line answer keeps soft corners.
    scale: { maxWidth: '100%' },
    pill: { minHeight: t.size.tap, borderRadius: t.radius.card, paddingHorizontal: t.space.screen, paddingVertical: t.space.xs, justifyContent: 'center', maxWidth: '100%' },
    plain: { backgroundColor: t.colors.secondary },
    filled: { backgroundColor: t.colors.primary },
    pressed: { opacity: 0.8 },
    off: { opacity: 0.45 },
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    text: { flexShrink: 1 },
    label: { ...t.type.calloutMedium, color: t.colors.onSecondary },
    labelFilled: { color: t.colors.onPrimary },
    hint: { ...t.type.caption, color: t.colors.ink2 },
    hintFilled: { color: t.colors.onPrimary }
  })

/** Choice pills wrap and align to the right edge (the recommended one is passed last). */
export function ChoiceRow({ children }: { children: ReactNode }) {
  const { space } = useTheme()
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: space.xs }}>{children}</View>
}

/** Free text as a pill (README §5.6): 24 dp corners, surface fill, no outline; grows with text. */
export function PillInput(props: TextInputProps & { minLines?: 1 | 3 }) {
  const s = useThemedStyles(inputStyles)
  const { colors } = useTheme()
  const { minLines = 1, style, ...rest } = props
  return <TextInput placeholderTextColor={colors.ink2} multiline {...rest} style={[s.input, minLines === 3 && s.tall, style]} />
}

const inputStyles = (t: Theme) =>
  StyleSheet.create({
    input: { ...t.type.body, color: t.colors.ink, backgroundColor: t.colors.surface, borderRadius: t.radius.card, minHeight: t.size.tap, paddingHorizontal: t.space.screen, paddingTop: t.space.sm, paddingBottom: t.space.sm, textAlignVertical: 'center' },
    tall: { minHeight: t.size.tap * 2, textAlignVertical: 'top' }
  })

/** A quiet text link row (Details, Show more): 48 dp tall, ink label, optional chevron. */
export function LinkRow({ label, onPress, expanded, accessibilityLabel, icon }: { label: string; onPress: () => void; expanded?: boolean; accessibilityLabel?: string; icon?: IconName }) {
  const s = useThemedStyles(linkStyles)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <Text style={s.label}>{label}</Text>
      {icon ? <Icon name={icon} color="ink2" size="sm" /> : expanded !== undefined ? <Icon name={expanded ? 'chevronDown' : 'chevronRight'} color="ink2" size="sm" /> : null}
    </Pressable>
  )
}

const linkStyles = (t: Theme) =>
  StyleSheet.create({
    row: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, alignSelf: 'flex-start' },
    pressed: { opacity: 0.6 },
    label: { ...t.type.calloutMedium, color: t.colors.ink }
  })
