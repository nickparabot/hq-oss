/**
 * NavCapsule (README §5.6, decision Q2): the floating, centred capsule that replaces the tab bar.
 * Home · Board · Briefs once D2 merges the tabs; until then it carries whatever tab routes exist.
 *
 *  - Every item is always present (README A9): a backend without Kanban or briefs shows that tab's
 *    empty state; the tab never appears or disappears, so the layout and muscle memory hold.
 *  - Active item: a grey pill behind icon + label. With more than three items only the active one
 *    shows its label (the capsule must fit a 360 dp phone); the accessible name is always there.
 *  - Selection tick (haptics.selection) on a change of tab, none on re-pressing the active tab.
 *  - It floats over a bottom canvas fade that covers the capsule's own zone only (safe area, lift
 *    and the capsule), never the content above it. Every scroll view under the capsule (Home, Board,
 *    Briefs) pads its content with `useNavCapsuleInset()`, so its last row clears the capsule.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { BottomTabBarProps } from 'expo-router/js-tabs'

import { CanvasFade } from './fade'
import { haptics } from './haptics'
import { Icon, type IconName } from './icon'
import { size, space, useThemedStyles, type Theme } from './theme'

export interface NavItem {
  key: string
  label: string
  icon: IconName
  /** Defaults to `label`. */
  accessibilityLabel?: string
  testID?: string
}

/** Track padding around the 48 dp items. */
const TRACK = space.xxs
export const NAV_CAPSULE_HEIGHT = size.tap + TRACK * 2
/** Gap between the capsule and the bottom safe area. */
const LIFT = space.sm

/** Height of the capsule's zone from the screen bottom: safe area, lift, capsule. The fade spans it. */
export function navCapsuleZone(safeBottom: number): number {
  return safeBottom + LIFT + NAV_CAPSULE_HEIGHT
}

/**
 * Bottom content inset that keeps the last line of scrolling content clear of a floating bottom
 * control's zone (the area its fade spans), plus a breath. Shared by the nav capsule and the
 * brief reader's Reply capsule (D6b).
 */
export function clearOfZone(zone: number): number {
  return zone + space.md
}

/** Bottom content inset that keeps the last row of a list clear of the capsule (plus a breath). */
export function navCapsuleInset(safeBottom: number): number {
  return clearOfZone(navCapsuleZone(safeBottom))
}

export function useNavCapsuleInset(): number {
  return navCapsuleInset(useSafeAreaInsets().bottom)
}

export function NavCapsule({
  items,
  activeKey,
  onSelect,
  onLongPress,
  safeBottom
}: {
  items: NavItem[]
  activeKey: string
  onSelect: (key: string) => void
  onLongPress?: (key: string) => void
  /** Bottom safe-area inset; defaults to the device's. */
  safeBottom?: number
}) {
  const s = useThemedStyles(styles)
  const device = useSafeAreaInsets().bottom
  const bottom = safeBottom ?? device
  const labels = items.length <= 3 ? 'all' : 'active'
  return (
    <View style={[s.zone, { paddingBottom: bottom + LIFT }]} testID="nav-capsule">
      <CanvasFade edge="bottom" height={navCapsuleZone(bottom)} />
      <View style={s.capsule} accessibilityRole="tablist" testID="nav-capsule-track">
        {items.map((item) => {
          const active = item.key === activeKey
          const showLabel = labels === 'all' || active
          return (
            <Pressable
              key={item.key}
              onPress={() => {
                if (!active) haptics.selection()
                onSelect(item.key)
              }}
              onLongPress={onLongPress ? () => onLongPress(item.key) : undefined}
              accessibilityRole="tab"
              accessibilityLabel={item.accessibilityLabel ?? item.label}
              accessibilityState={{ selected: active }}
              testID={item.testID ?? `nav-${item.key}`}
              style={({ pressed }) => [s.item, showLabel && s.itemLabelled, active && s.active, pressed && !active && s.pressed]}
            >
              <Icon name={item.icon} color={active ? 'ink' : 'ink2'} />
              {showLabel ? (
                <Text style={[s.label, active ? s.labelActive : null]} numberOfLines={1}>
                  {item.label}
                </Text>
              ) : null}
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    zone: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center' },
    capsule: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xxs,
      padding: TRACK,
      borderRadius: t.radius.pill,
      backgroundColor: t.colors.float,
      ...(t.scheme === 'light' ? t.shadow.float : null)
    },
    item: {
      minHeight: t.size.tap,
      minWidth: t.size.tap,
      borderRadius: t.radius.pill,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: t.space.xs,
      paddingHorizontal: t.space.sm
    },
    itemLabelled: { paddingHorizontal: t.space.md },
    active: { backgroundColor: t.colors.secondary },
    pressed: { opacity: 0.7 },
    label: { ...t.type.calloutMedium, color: t.colors.ink2 },
    labelActive: { color: t.colors.ink }
  })

/**
 * expo-router `Tabs` adapter: `tabBar={(p) => <NavCapsuleTabBar {...p} icons={...} />}`. Emits the
 * same `tabPress` / `tabLongPress` events as the stock tab bar, so per-tab listeners keep working,
 * and takes each tab's title and `tabBarAccessibilityLabel` from its screen options.
 */
export function NavCapsuleTabBar({ state, descriptors, emitter, navigateToTab, insets, icons }: BottomTabBarProps & { icons: Record<string, IconName> }) {
  const items: NavItem[] = state.routes
    .filter((r) => !(descriptors[r.key]?.options as { hidden?: boolean } | undefined)?.hidden)
    .map((r) => {
      const o = descriptors[r.key]?.options ?? {}
      return { key: r.key, label: o.title ?? r.name, icon: icons[r.name] ?? 'circle', accessibilityLabel: o.tabBarAccessibilityLabel, testID: `tab-${r.name}` }
    })
  const focused = state.routes[state.index]?.key ?? ''
  return (
    <NavCapsule
      items={items}
      activeKey={focused}
      safeBottom={insets.bottom}
      onSelect={(key) => {
        const event = emitter.emit({ type: 'tabPress', target: key, canPreventDefault: true })
        if (key !== focused && !event.defaultPrevented) navigateToTab(key)
      }}
      onLongPress={(key) => emitter.emit({ type: 'tabLongPress', target: key })}
    />
  )
}
