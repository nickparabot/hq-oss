/**
 * DecisionCard (redesign README §5.6, slice D2): one Needs you item on Home.
 *
 *   (face) Approval · agentbox                                 12 min  (…)
 *   [High risk]                                                <- T1 only
 *   Run a terminal command?                                    <- title
 *   Deploy zim-platform · @linus                               <- meta
 *   [ Deny ]  [ Review ]                                       <- actions
 *
 * A flat surface card (no outline, README A5). Only T1 carries the risk pill; every other item is
 * calm. The rules of AC-22 live with the caller (app/(tabs)/home.tsx): nothing approves from a
 * card; T1 = Deny + Review; T0 = the recommended option + Other options; read-only = Deny/Cancel.
 *
 * DecisionAction is the card's button: a 56 dp pill. `hint` ("Recommended", "Switches to x")
 * sits under the pill and is part of its accessible name, exactly as the old CardButton.
 */
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { AgentAvatar } from './agent-avatar'
import { Icon } from './icon'
import { useThemedStyles, type Theme } from './theme'

export function DecisionCard({
  highRisk = false,
  profile,
  leading,
  source,
  title,
  meta,
  age,
  onMore,
  children,
  testID
}: {
  /** T1: the red "High risk" pill leads the card. */
  highRisk?: boolean
  /** The asking agent's profile, when known: its face leads the source line. */
  profile?: string
  /** Something else to lead the source line (a backend dot for another backend's item). */
  leading?: ReactNode
  /** "Approval · agentbox". */
  source: string
  title: string
  meta?: string
  /** "12 min" (AC-22 age). */
  age: string
  /** Snooze (AC-28). Omitted where snooze isn't offered. */
  onMore?: () => void
  children?: ReactNode
  testID?: string
}) {
  const s = useThemedStyles(styles)
  return (
    <View style={s.card} testID={testID}>
      <View style={s.head}>
        {profile ? <AgentAvatar profile={profile} size={20} decorative /> : null}
        {leading}
        <Text style={s.source} numberOfLines={1}>
          {source}
        </Text>
        {age ? <Text style={s.age}>{age}</Text> : null}
        {onMore ? (
          <Pressable onPress={onMore} accessibilityRole="button" accessibilityLabel="Snooze" style={({ pressed }) => [s.more, pressed && s.pressed]}>
            <Icon name="more" color="ink2" />
          </Pressable>
        ) : null}
      </View>
      {/* The pill sits on its own line so the source line keeps its backend name at 360 dp. */}
      {highRisk ? (
        <View style={s.risk}>
          <Text style={s.riskText}>High risk</Text>
        </View>
      ) : null}
      <Text style={s.title}>{title}</Text>
      {meta ? (
        <Text style={s.meta} numberOfLines={1}>
          {meta}
        </Text>
      ) : null}
      {children}
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    card: { borderRadius: t.radius.card, backgroundColor: t.colors.surface, paddingHorizontal: t.space.md, paddingTop: t.space.xxs, paddingBottom: t.space.md, gap: t.space.xs },
    head: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, minHeight: t.size.tap },
    risk: { alignSelf: 'flex-start', borderRadius: t.radius.pill, paddingHorizontal: t.space.xs, paddingVertical: 2, backgroundColor: t.colors.risk },
    // Canvas on risk: about 4.5:1 in light (#FAFAF8 on #D93636) and 6:1 in dark (near-black on #FF5C5C).
    riskText: { ...t.type.captionMedium, color: t.colors.canvas },
    source: { ...t.type.caption, color: t.colors.ink2, flexShrink: 1 },
    age: { ...t.type.caption, color: t.colors.ink2, marginLeft: 'auto' },
    more: { width: t.size.tap, height: t.size.tap, alignItems: 'center', justifyContent: 'center', marginRight: -t.space.sm, borderRadius: t.radius.circle(t.size.tap) },
    pressed: { opacity: 0.6 },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    meta: { ...t.type.callout, color: t.colors.ink2 }
  })

/** The row of a card's actions: equal widths, Deny first (PRD 3.4). */
export function DecisionActions({ children }: { children: ReactNode }) {
  const s = useThemedStyles(actionStyles)
  return <View style={s.row}>{children}</View>
}

export function DecisionAction({
  label,
  onPress,
  primary = false,
  danger = false,
  disabled = false,
  hint
}: {
  label: string
  onPress: () => void
  primary?: boolean
  danger?: boolean
  disabled?: boolean
  hint?: string
}) {
  const s = useThemedStyles(actionStyles)
  const filled = primary && !danger
  return (
    <View style={s.cell}>
      <Pressable
        onPress={onPress}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={hint ? `${label}, ${hint}` : label}
        accessibilityState={{ disabled }}
        style={({ pressed }) => [s.pill, filled ? s.primary : s.secondary, disabled && s.disabled, pressed && !disabled && s.pressed]}
      >
        <Text numberOfLines={2} style={[s.label, filled ? s.labelPrimary : danger ? s.labelDanger : s.labelSecondary]}>
          {label}
        </Text>
      </Pressable>
      {hint ? (
        <Text style={s.hint} numberOfLines={1} importantForAccessibility="no">
          {hint}
        </Text>
      ) : null}
    </View>
  )
}

const actionStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', gap: t.space.xs, marginTop: t.space.xxs },
    cell: { flex: 1, gap: t.space.xxs },
    pill: { minHeight: t.size.primaryTap, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.md, paddingVertical: t.space.xxs },
    primary: { backgroundColor: t.colors.primary },
    secondary: { backgroundColor: t.colors.float },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.8 },
    label: { ...t.type.calloutMedium, textAlign: 'center' },
    labelPrimary: { color: t.colors.onPrimary },
    labelSecondary: { color: t.colors.ink },
    labelDanger: { color: t.colors.risk },
    hint: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center' }
  })
