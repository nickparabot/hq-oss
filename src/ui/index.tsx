/**
 * Minimal shared UI for the A-series screens: a few building blocks with large tap targets
 * (>= 48 dp, primary actions 56 dp). Mobile-first, one primary action per screen. Colours, type and
 * shape come from the D0 tokens in `./theme`; `usePalette()` is the compatibility shim over them.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'

import { PillButton } from './buttons'
import { radius, size, space, type, usePalette, useTheme } from './theme'

export { usePalette, useTheme, type Palette } from './theme'
export { AgentCapsule, FloatingHeader, IconCircle, PillButton, useFloatingHeaderInset, type HeaderAction } from './buttons'
export { ChipTabs, EmptyState, ListRow, SectionHeader, SegmentedControl } from './lists'
export { NavCapsule, NavCapsuleTabBar, useNavCapsuleInset } from './nav-capsule'
export { Toast } from './toast'

type ButtonKind = 'primary' | 'secondary' | 'danger'

/** The A-series button: now a PillButton (D1). Same props, same accessible name and states. */
export function Button({
  title,
  onPress,
  kind = 'primary',
  busy = false,
  disabled = false,
  accessibilityHint
}: {
  title: string
  onPress: () => void
  kind?: ButtonKind
  busy?: boolean
  disabled?: boolean
  accessibilityHint?: string
}) {
  return <PillButton title={title} onPress={onPress} kind={kind} busy={busy} disabled={disabled} accessibilityHint={accessibilityHint} />
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { colors: c } = useTheme()
  // Flat tonal step (surface on canvas); depth from tone, not borders or shadows.
  return <View style={[styles.card, { backgroundColor: c.surface }, style]}>{children}</View>
}

export function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const p = usePalette()
  return (
    <View style={styles.fact} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={[styles.factLabel, { color: p.muted }]}>{label}</Text>
      <Text style={[styles.factValue, { color: p.text }, mono && styles.mono]} selectable>
        {value}
      </Text>
    </View>
  )
}

export function Notice({ children, tone = 'warn' }: { children: ReactNode; tone?: 'warn' | 'error' | 'good' }) {
  const p = usePalette()
  const { colors: c } = useTheme()
  const color = tone === 'error' ? p.danger : tone === 'good' ? p.good : p.warnText
  // No outline (README A5): warn sits on the amber tint, error and good on the grey secondary.
  return (
    <View style={[styles.notice, { backgroundColor: tone === 'warn' ? p.warnBg : c.secondary }]} accessibilityRole="alert">
      <Text style={[type.callout, { color }]}>{children}</Text>
    </View>
  )
}

export function StatusBadge({ status }: { status: 'pending' | 'active' | 'revoked' }) {
  const text = status === 'active' ? 'Paired' : status === 'pending' ? 'Waiting for confirmation' : 'Revoked'
  return <Chip text={text} tone={status === 'active' ? 'good' : status === 'pending' ? 'warn' : 'danger'} dot />
}

/** Epoch ms, re-read every `everyMs` (ages and "last seen" stay current without impure renders). */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(t)
  }, [everyMs])
  return now
}

/**
 * A small status label (block kind, card status). Not a tap target. A filled pill, no outline:
 * warn on the amber tint, the rest on the grey secondary with the tone in the label (and an
 * optional dot, so the state never rests on colour alone in a row of chips: the text says it).
 */
export function Chip({ text, tone, dot = false }: { text: string; tone: 'warn' | 'danger' | 'muted' | 'good'; dot?: boolean }) {
  const p = usePalette()
  const { colors: c } = useTheme()
  const color = tone === 'danger' ? p.danger : tone === 'warn' ? p.warnText : tone === 'good' ? p.good : p.muted
  const dotColor = tone === 'warn' ? c.waiting : color
  return (
    <View style={[styles.chip, { backgroundColor: tone === 'warn' ? p.warnBg : c.secondary }]}>
      {dot ? <View style={[styles.dot, { backgroundColor: dotColor }]} /> : null}
      <Text style={[type.captionMedium, { color }]}>{text}</Text>
    </View>
  )
}

export const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: space.screen, gap: space.md, paddingBottom: space.xxl },
  h1: type.title,
  h2: type.bodyMedium,
  body: type.body,
  button: { minHeight: size.primaryTap, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.lg },
  buttonText: type.bodyMedium,
  disabled: { opacity: 0.55 },
  pressed: { opacity: 0.8 },
  card: { borderRadius: radius.card, padding: space.screen, gap: space.sm },
  fact: { gap: 2 },
  factLabel: type.captionMedium,
  factValue: type.body,
  mono: type.mono,
  notice: { borderRadius: radius.inner, paddingHorizontal: space.md, paddingVertical: space.sm },
  input: { borderWidth: 1, borderRadius: radius.inner, paddingHorizontal: space.md, paddingVertical: 14, minHeight: 52, ...type.body },
  row: { minHeight: size.primaryTap, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  chip: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: space.xxs, borderRadius: radius.pill, paddingHorizontal: space.sm, paddingVertical: space.xxs },
  dot: { width: 6, height: 6, borderRadius: 3 }
})
