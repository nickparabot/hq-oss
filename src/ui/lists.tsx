/**
 * Lists and inputs (README §5.6, slice D1): no dividers anywhere, whitespace separates.
 *
 *  - SegmentedControl: a pill track (surface tone) with the selected segment raised to the float
 *    tone. 48 dp segments, a selection tick on change, tablist/tab semantics.
 *  - ChipTabs: D8.1, the same tablist as a horizontally scrolling row of filled pills, for filters
 *    whose labels do not fit a fixed track at 360 dp. Labels are never cut: the row scrolls.
 *  - SectionHeader: sentence case (never uppercased), with an optional trailing text action.
 *  - ListRow: leading slot (avatar, icon), title, optional subtitle, trailing meta or slot, an
 *    optional chevron. 56 dp minimum; the pressed state is a tonal step, not a line.
 *  - EmptyState: the calm "nothing here" block. Empty is its own state, never an error.
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { PillButton } from './buttons'
import { haptics } from './haptics'
import { Icon, type IconName } from './icon'
import { useThemedStyles, type Theme } from './theme'

export interface Segment<K extends string> {
  key: K
  label: string
  /** Shown after the label ("Blocked 3") and in the accessible name. */
  count?: number
}

export function SegmentedControl<K extends string>({
  segments,
  value,
  onChange,
  accessibilityLabel,
  testID
}: {
  segments: readonly Segment<K>[]
  value: K
  onChange: (key: K) => void
  /** Names the group ("Board view"). */
  accessibilityLabel?: string
  testID?: string
}) {
  const s = useThemedStyles(segmentStyles)
  return (
    <View style={s.track} accessibilityRole="tablist" accessibilityLabel={accessibilityLabel} testID={testID}>
      {segments.map((seg) => {
        const selected = seg.key === value
        const name = seg.count === undefined ? seg.label : `${seg.label}, ${seg.count}`
        return (
          <Pressable
            key={seg.key}
            onPress={() => {
              if (selected) return
              haptics.selection()
              onChange(seg.key)
            }}
            accessibilityRole="tab"
            accessibilityLabel={name}
            accessibilityState={{ selected }}
            testID={testID ? `${testID}-${seg.key}` : undefined}
            style={s.segment}
          >
            {({ pressed }) => (
              <View style={[s.pill, selected && s.selected, pressed && !selected && s.pressed]}>
                <Text style={[s.label, selected && s.labelSelected]} numberOfLines={1}>
                  {seg.label}
                  {seg.count === undefined ? null : <Text style={s.count}> {seg.count}</Text>}
                </Text>
              </View>
            )}
          </Pressable>
        )
      })}
    </View>
  )
}

const segmentStyles = (t: Theme) =>
  StyleSheet.create({
    track: { flexDirection: 'row', borderRadius: t.radius.pill, backgroundColor: t.colors.surface, paddingHorizontal: t.space.xxs },
    // The Pressable fills the 48 dp track height; the visible pill sits inside it.
    segment: { flex: 1, minHeight: t.size.tap, justifyContent: 'center' },
    pill: { minHeight: t.size.tap - t.space.xs, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.sm },
    selected: { backgroundColor: t.colors.float, ...(t.scheme === 'light' ? t.shadow.float : null) },
    pressed: { opacity: 0.7 },
    label: { ...t.type.calloutMedium, color: t.colors.ink2 },
    labelSelected: { color: t.colors.ink },
    count: { ...t.type.callout, color: t.colors.ink3 }
  })

/**
 * D8.1 (Nick's D8 QA): the kind filter as a scrolling chip row. Same semantics as
 * SegmentedControl (tablist, tabs named "<label>, <count>", a selection tick on change, the
 * `${testID}-${key}` ids), but every chip takes its natural width and the row scrolls, so no
 * label or count is ever ellipsized. Selected is the ink pill; the rest sit on the secondary tone.
 */
export function ChipTabs<K extends string>({
  segments,
  value,
  onChange,
  accessibilityLabel,
  testID
}: {
  segments: readonly Segment<K>[]
  value: K
  onChange: (key: K) => void
  accessibilityLabel?: string
  testID?: string
}) {
  const s = useThemedStyles(chipTabStyles)
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={s.strip}
      contentContainerStyle={s.row}
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
    >
      {segments.map((seg) => {
        const selected = seg.key === value
        const name = seg.count === undefined ? seg.label : `${seg.label}, ${seg.count}`
        return (
          <Pressable
            key={seg.key}
            onPress={() => {
              if (selected) return
              haptics.selection()
              onChange(seg.key)
            }}
            accessibilityRole="tab"
            accessibilityLabel={name}
            accessibilityState={{ selected }}
            testID={testID ? `${testID}-${seg.key}` : undefined}
            style={s.target}
          >
            {({ pressed }) => (
              <View style={[s.chip, selected && s.selected, pressed && !selected && s.pressed]}>
                <Text style={[s.label, selected && s.labelSelected]} testID={testID ? `${testID}-${seg.key}-label` : undefined}>
                  {seg.label}
                  {seg.count === undefined ? null : <Text style={[s.count, selected && s.countSelected]}> {seg.count}</Text>}
                </Text>
              </View>
            )}
          </Pressable>
        )
      })}
    </ScrollView>
  )
}

const chipTabStyles = (t: Theme) =>
  StyleSheet.create({
    // Bleed to the screen edges so the row visibly scrolls past the margin.
    strip: { marginHorizontal: -t.space.screen, flexGrow: 0 },
    row: { paddingHorizontal: t.space.screen, gap: t.space.xs },
    // The Pressable is the 48 dp target; the visible chip sits inside it.
    target: { minHeight: t.size.tap, minWidth: t.size.tap, justifyContent: 'center' },
    chip: { minHeight: t.size.tap - t.space.sm, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.md, backgroundColor: t.colors.secondary },
    selected: { backgroundColor: t.colors.primary },
    pressed: { opacity: 0.7 },
    label: { ...t.type.calloutMedium, color: t.colors.onSecondary },
    labelSelected: { color: t.colors.onPrimary },
    count: { ...t.type.callout, color: t.colors.ink2 },
    countSelected: { color: t.colors.onPrimary }
  })

export function SectionHeader({
  title,
  action,
  onAction,
  actionLabel,
  meta,
  metaTone = 'quiet',
  expanded,
  onToggle,
  leading,
  accessibilityLabel,
  testID
}: {
  title: string
  action?: string
  onAction?: () => void
  actionLabel?: string
  /** A short count after the title ("3 unread", "2 open"); collapsible headers only. */
  meta?: string
  /** `strong` sets the meta in ink (unread briefs); quiet is ink-2. */
  metaTone?: 'quiet' | 'strong'
  /** Collapsible (D5): the whole row toggles and carries a chevron and the expanded state. */
  expanded?: boolean
  onToggle?: () => void
  /** A face or icon before the title (the Board's By assignee groups). */
  leading?: ReactNode
  /** Defaults to "title, meta". */
  accessibilityLabel?: string
  testID?: string
}) {
  const s = useThemedStyles(sectionStyles)
  if (onToggle) {
    const open = expanded === true
    return (
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? (meta ? `${title}, ${meta}` : title)}
        accessibilityState={{ expanded: open }}
        testID={testID}
        style={({ pressed }) => [s.row, s.toggle, pressed && s.pressed]}
      >
        {leading}
        <Text style={[s.title, s.grow]} numberOfLines={1}>
          {title}
        </Text>
        {meta ? <Text style={metaTone === 'strong' ? s.metaStrong : s.meta}>{meta}</Text> : null}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color="ink2" />
      </Pressable>
    )
  }
  return (
    <View style={s.row}>
      <Text style={s.title} accessibilityRole="header" numberOfLines={1}>
        {title}
      </Text>
      {action && onAction ? (
        <Pressable onPress={onAction} accessibilityRole="button" accessibilityLabel={actionLabel ?? action} style={({ pressed }) => [s.action, pressed && s.pressed]}>
          <Text style={s.actionText}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

const sectionStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: t.size.tap, gap: t.space.sm },
    title: { ...t.type.bodyMedium, color: t.colors.ink, flexShrink: 1 },
    action: { minHeight: t.size.tap, justifyContent: 'center', paddingHorizontal: t.space.xs, marginRight: -t.space.xs },
    actionText: { ...t.type.callout, color: t.colors.ink2 },
    pressed: { opacity: 0.6 },
    toggle: { gap: t.space.xs },
    grow: { flex: 1 },
    meta: { ...t.type.callout, color: t.colors.ink2 },
    metaStrong: { ...t.type.calloutMedium, color: t.colors.ink }
  })

export function ListRow({
  title,
  subtitle,
  leading,
  meta,
  trailing,
  chevron = false,
  onPress,
  accessibilityLabel,
  accessibilityHint,
  testID
}: {
  title: string
  subtitle?: string
  /** An avatar or icon, 40 dp or smaller. */
  leading?: ReactNode
  /** A short trailing text ("2m", "3 open"). */
  meta?: string
  /** A trailing slot (a Chip, a count badge); drawn after `meta`. */
  trailing?: ReactNode
  chevron?: boolean
  onPress?: () => void
  /** Defaults to "title, subtitle, meta". */
  accessibilityLabel?: string
  accessibilityHint?: string
  testID?: string
}) {
  const s = useThemedStyles(rowStyles)
  const name = accessibilityLabel ?? [title, subtitle, meta].filter(Boolean).join(', ')
  const body = (
    <>
      {leading ? <View style={s.leading}>{leading}</View> : null}
      <View style={s.text}>
        <Text style={s.title} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={s.subtitle} numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {meta ? <Text style={s.meta}>{meta}</Text> : null}
      {trailing}
      {chevron ? <Icon name="chevronRight" color="ink3" /> : null}
    </>
  )
  if (!onPress) {
    return (
      <View style={s.row} accessible accessibilityLabel={name} testID={testID}>
        {body}
      </View>
    )
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityHint={accessibilityHint}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      {body}
    </Pressable>
  )
}

const rowStyles = (t: Theme) =>
  StyleSheet.create({
    row: {
      minHeight: t.size.primaryTap,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.sm,
      paddingVertical: t.space.xs,
      paddingHorizontal: t.space.sm,
      marginHorizontal: -t.space.sm,
      borderRadius: t.radius.inner
    },
    pressed: { backgroundColor: t.colors.surface },
    leading: { alignItems: 'center', justifyContent: 'center' },
    text: { flex: 1, gap: 2 },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    subtitle: { ...t.type.callout, color: t.colors.ink2 },
    meta: { ...t.type.caption, color: t.colors.ink3 }
  })

export function EmptyState({
  title,
  body,
  icon,
  action,
  onAction,
  testID
}: {
  title: string
  body?: string
  icon?: IconName
  action?: string
  onAction?: () => void
  testID?: string
}) {
  const s = useThemedStyles(emptyStyles)
  return (
    <View style={s.wrap} testID={testID}>
      {icon ? (
        <View style={s.icon}>
          <Icon name={icon} size="lg" color="ink2" />
        </View>
      ) : null}
      <Text style={s.title} accessibilityRole="header">
        {title}
      </Text>
      {body ? <Text style={s.body}>{body}</Text> : null}
      {action && onAction ? <PillButton title={action} onPress={onAction} kind="secondary" compact inline /> : null}
    </View>
  )
}

const emptyStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { alignItems: 'flex-start', gap: t.space.xs, paddingVertical: t.space.lg },
    icon: { width: t.size.tap, height: t.size.tap, borderRadius: t.radius.circle(t.size.tap), backgroundColor: t.colors.surface, alignItems: 'center', justifyContent: 'center', marginBottom: t.space.xxs },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    body: { ...t.type.callout, color: t.colors.ink2, marginBottom: t.space.xs }
  })
