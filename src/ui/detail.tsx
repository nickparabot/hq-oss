/**
 * The long-tail screen kit (D6b): Settings, Notifications, Push diagnostics, Backend, Devices,
 * Diagnostics, About, Licences, Share and the notification tap all read as one family.
 *
 *  - DetailScreen: the canvas, a FloatingHeader (back circle + title, no bar) and a scrolling
 *    column padded below the header and above the bottom safe area. Replaces the native stack
 *    header on these routes (app/_layout.tsx hides it).
 *  - Group: an optional sentence-case SectionHeader over one flat surface card (radius 24). Rows
 *    inside are separated by whitespace, never dividers (README §5.4). An optional footnote sits
 *    under the card in ink-2.
 *  - ToggleRow: the whole row is the switch (role, label, checked state); the Switch only shows
 *    the state and is hidden from TalkBack. ValueRow: a row that opens a choice and shows the
 *    current value. NavRow: a row that opens another screen (chevron).
 *  - Lead / Footnote: the intro line and the small print, on the type scale.
 *
 * Every row is at least 56 dp; the pressed state is a tonal step, not a line.
 */
import { router } from 'expo-router'
import type { ReactElement, ReactNode } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, View, type RefreshControlProps, type StyleProp, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { FloatingHeader, useFloatingHeaderInset, type HeaderAction } from './buttons'
import { Icon } from './icon'
import { SectionHeader } from './lists'
import { useTheme, useThemedStyles, type Theme } from './theme'

/** Back from a detail screen: pop, or Home when it was opened cold (a link, a notification). */
export function goBack(): void {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

export function DetailScreen({
  title,
  onBack = goBack,
  leading = 'back',
  actions,
  children,
  testID,
  refreshControl,
  scroll = true,
  center = false,
  keyboardShouldPersistTaps,
  contentStyle
}: {
  title?: string
  onBack?: () => void
  leading?: 'back' | 'close'
  actions?: HeaderAction[]
  children?: ReactNode
  /** On the scroll view (the screen's existing test id). */
  testID?: string
  refreshControl?: ReactElement<RefreshControlProps>
  /** False for a screen that lays out its own list (Licences' FlatList) or a centred state. */
  scroll?: boolean
  /** Centre the content vertically (a loading or error state). Implies no scroll. */
  center?: boolean
  keyboardShouldPersistTaps?: 'always' | 'never' | 'handled'
  contentStyle?: StyleProp<ViewStyle>
}) {
  const s = useThemedStyles(screenStyles)
  const insets = useSafeAreaInsets()
  const top = useFloatingHeaderInset()
  const pad = { paddingTop: top, paddingBottom: insets.bottom + s.bottom.paddingBottom, paddingLeft: insets.left + s.side.paddingLeft, paddingRight: insets.right + s.side.paddingRight }
  return (
    <View style={s.root}>
      {scroll && !center ? (
        <ScrollView
          contentContainerStyle={[s.content, pad, contentStyle]}
          testID={testID}
          refreshControl={refreshControl}
          keyboardShouldPersistTaps={keyboardShouldPersistTaps}
        >
          {children}
        </ScrollView>
      ) : (
        <View style={[s.content, pad, center && s.center, s.fill, contentStyle]} testID={testID}>
          {children}
        </View>
      )}
      <FloatingHeader leading={leading} onLeading={onBack} title={title} actions={actions} />
    </View>
  )
}

const screenStyles = (t: Theme) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: t.colors.canvas },
    content: { gap: t.space.lg },
    side: { paddingLeft: t.space.screen, paddingRight: t.space.screen },
    bottom: { paddingBottom: t.space.xxl },
    center: { justifyContent: 'center' },
    fill: { flex: 1 }
  })

export function Group({ title, footnote, children, testID }: { title?: string; footnote?: string; children?: ReactNode; testID?: string }) {
  const s = useThemedStyles(groupStyles)
  return (
    <View style={s.wrap}>
      {title ? <SectionHeader title={title} /> : null}
      <View style={s.card} testID={testID}>
        {children}
      </View>
      {footnote ? <Footnote>{footnote}</Footnote> : null}
    </View>
  )
}

const groupStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.xxs },
    card: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, paddingHorizontal: t.space.md, paddingVertical: t.space.xxs, gap: t.space.xxs }
  })

/** The intro line of a screen: body size in ink-2. */
export function Lead({ children, testID }: { children?: ReactNode; testID?: string }) {
  const s = useThemedStyles(textStyles)
  return (
    <Text style={s.lead} testID={testID}>
      {children}
    </Text>
  )
}

/** Small print under a group or at the end of a screen: caption size in ink-2. */
export function Footnote({ children, testID }: { children?: ReactNode; testID?: string }) {
  const s = useThemedStyles(textStyles)
  return (
    <Text style={s.foot} testID={testID}>
      {children}
    </Text>
  )
}

const textStyles = (t: Theme) =>
  StyleSheet.create({
    lead: { ...t.type.body, color: t.colors.ink2 },
    foot: { ...t.type.caption, color: t.colors.ink2, paddingHorizontal: t.space.xxs }
  })

/** The state-only switch: ink track when on, ink-3 when off (3:1 against the surface either way). */
export function QuietSwitch({ value, disabled, onValueChange }: { value: boolean; disabled?: boolean; onValueChange?: () => void }) {
  const { colors: c } = useTheme()
  return (
    <Switch
      value={value}
      disabled={disabled}
      onValueChange={onValueChange}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      trackColor={{ true: c.primary, false: c.ink3 }}
      thumbColor={value ? c.canvas : c.float}
      ios_backgroundColor={c.ink3}
    />
  )
}

function RowText({ title, description, descriptionTone = 'quiet' }: { title: string; description?: string; descriptionTone?: 'quiet' | 'waiting' | 'risk' }) {
  const s = useThemedStyles(rowStyles)
  return (
    <View style={s.text}>
      <Text style={s.title}>{title}</Text>
      {description ? <Text style={[s.description, descriptionTone === 'waiting' && s.waiting, descriptionTone === 'risk' && s.risk]}>{description}</Text> : null}
    </View>
  )
}

/**
 * A setting that is on or off. The row is the control (role switch, the label, checked and
 * disabled states); `accessibilityLabel` defaults to the title.
 */
export function ToggleRow({
  title,
  description,
  value,
  onToggle,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  testID
}: {
  title: string
  description?: string
  value: boolean
  onToggle?: () => void
  disabled?: boolean
  accessibilityLabel?: string
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(rowStyles)
  return (
    <Pressable
      onPress={onToggle}
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ checked: value, disabled }}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && !disabled && s.pressed]}
    >
      <RowText title={title} description={description} />
      <QuietSwitch value={value} disabled={disabled} onValueChange={onToggle} />
    </Pressable>
  )
}

/** A setting with a value picked elsewhere (a sheet): the value trails, with a chevron. */
export function ValueRow({
  title,
  description,
  value,
  onPress,
  accessibilityLabel,
  accessibilityHint,
  testID
}: {
  title: string
  description?: string
  value: string
  onPress: () => void
  accessibilityLabel?: string
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(rowStyles)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? `${title}: ${value}`}
      accessibilityHint={accessibilityHint}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <RowText title={title} description={description} />
      <View style={s.trail}>
        <Text style={s.value}>{value}</Text>
        <Icon name="chevronRight" size="sm" color="ink2" />
      </View>
    </Pressable>
  )
}

/** A row that opens another screen or an outside setting. */
export function NavRow({
  title,
  description,
  descriptionTone,
  value,
  onPress,
  disabled = false,
  busy = false,
  accessibilityLabel,
  accessibilityHint,
  testID
}: {
  title: string
  description?: string
  descriptionTone?: 'quiet' | 'waiting' | 'risk'
  /** A short trailing word ("Change", "Show"). */
  value?: string
  onPress: () => void
  /** Not available right now: the press does nothing and TalkBack says so. */
  disabled?: boolean
  /** Work is running: same as disabled, plus a spinner in place of the chevron. */
  busy?: boolean
  accessibilityLabel?: string
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(rowStyles)
  const { colors } = useTheme()
  const blocked = disabled || busy
  return (
    <Pressable
      onPress={onPress}
      disabled={blocked}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: blocked, busy }}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && !blocked && s.pressed, disabled && s.disabled]}
    >
      <RowText title={title} description={description} descriptionTone={descriptionTone} />
      <View style={s.trail}>
        {value ? <Text style={s.value}>{value}</Text> : null}
        {busy ? <ActivityIndicator size="small" color={colors.ink2} /> : <Icon name="chevronRight" size="sm" color="ink2" />}
      </View>
    </Pressable>
  )
}

/** A read-only line in a group: a label over its value (Key, Device id, Paired). */
export function InfoRow({ label, value, mono = false, tone, testID }: { label: string; value: string; mono?: boolean; tone?: 'ok' | 'risk' | 'waiting'; testID?: string }) {
  const s = useThemedStyles(rowStyles)
  return (
    <View style={s.info} accessible accessibilityLabel={`${label}: ${value}`} testID={testID}>
      <Text style={s.infoLabel}>{label}</Text>
      <Text style={[mono ? s.mono : s.infoValue, tone === 'ok' && s.ok, tone === 'risk' && s.risk, tone === 'waiting' && s.waiting]} selectable>
        {value}
      </Text>
    </View>
  )
}

const rowStyles = (t: Theme) =>
  StyleSheet.create({
    row: {
      minHeight: t.size.primaryTap + t.space.md,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.sm,
      paddingVertical: t.space.sm,
      paddingHorizontal: t.space.sm,
      marginHorizontal: -t.space.sm,
      borderRadius: t.radius.inner
    },
    pressed: { backgroundColor: t.colors.secondary },
    disabled: { opacity: 0.6 },
    text: { flex: 1, gap: t.space.xxs },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    description: { ...t.type.callout, color: t.colors.ink2 },
    trail: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    value: { ...t.type.callout, color: t.colors.ink2 },
    info: { gap: 2, paddingVertical: t.space.xs },
    infoLabel: { ...t.type.caption, color: t.colors.ink2 },
    infoValue: { ...t.type.body, color: t.colors.ink },
    mono: { ...t.type.mono, color: t.colors.ink },
    ok: { color: t.colors.ok },
    risk: { color: t.colors.risk },
    waiting: { color: t.colors.waitingInk }
  })
