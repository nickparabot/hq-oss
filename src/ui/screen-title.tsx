/**
 * The large title of a tab root (D5; mockups 04 and 05): a display-size title and a grey subline
 * ("muchiround · 21 open cards"). The subline can be a button (the Board's board selector), with
 * its own accessible name and a 48 dp target.
 */
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { Icon } from './icon'
import { useThemedStyles, type Theme } from './theme'

export function ScreenTitle({
  title,
  subline,
  onSubline,
  sublineLabel,
  children
}: {
  title: string
  subline?: string
  /** Makes the subline a button (with a chevron). */
  onSubline?: () => void
  sublineLabel?: string
  /** Under the subline: a segmented control, an active-filter pill. */
  children?: ReactNode
}) {
  const s = useThemedStyles(styles)
  return (
    <View style={s.wrap}>
      <Text style={s.title} accessibilityRole="header" numberOfLines={1}>
        {title}
      </Text>
      {subline && onSubline ? (
        <Pressable onPress={onSubline} accessibilityRole="button" accessibilityLabel={sublineLabel ?? subline} style={({ pressed }) => [s.subRow, pressed && s.pressed]} testID="screen-subline">
          <Text style={s.subline} numberOfLines={1}>
            {subline}
          </Text>
          <Icon name="chevronDown" size="sm" color="ink2" />
        </Pressable>
      ) : subline ? (
        <View style={s.subRow}>
          <Text style={s.subline} numberOfLines={1} testID="screen-subline">
            {subline}
          </Text>
        </View>
      ) : null}
      {children}
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.xxs, paddingBottom: t.space.sm },
    title: { ...t.type.display, color: t.colors.ink },
    // 48 dp even when it is plain text, so the layout doesn't jump when it becomes a button.
    subRow: {
      minHeight: t.size.tap,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xxs,
      alignSelf: 'flex-start',
      marginTop: -t.space.xs
    },
    subline: { ...t.type.callout, color: t.colors.ink2, flexShrink: 1 },
    pressed: { opacity: 0.6 }
  })
