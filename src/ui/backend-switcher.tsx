/**
 * The backend capsule and the backends sheet (PRD v1.3 §4, AC-8; redesign README §5.6, slice D2).
 *
 *  - BackendCapsule sits at the left of the FloatingHeader on Home, Board and Briefs. It shows the
 *    selected backend's status dot and name, with a chevron. The status is always in its accessible
 *    name, so it never rests on colour alone. It replaces the BackendBar that sat at the top of
 *    three tabs (README A7) and keeps that bar's accessible name.
 *  - Tapping it opens the backends sheet, which replaces the More tab: every paired backend with
 *    one dot in its colour, its name, its status as one line of text (connected, reconnecting,
 *    offline with last seen, revoked) and how many items wait there. The selected backend shows
 *    the ink check and opens its details on tap; every other row has a details circle (devices,
 *    remove). A removed or revoked row is de-emphasised. Rows sit on the sheet's surface grey,
 *    not on white cards (D2.1). Then Pair another; then This phone
 *    (Notifications, Settings, App lock, Devices, Diagnostics, About and licences). Every screen
 *    More linked to stays a route; only the entry point moved. Opening the sheet refreshes the
 *    other backends over REST (AC-9).
 */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { APP_NAME, appVersion } from '../app-info'
import { backendName, backendStore, colorOf, refreshBackends, registry, selection } from '../backends'
import { colorHex } from '../backends/identity'
import { displayStatus, roomsFlagOf, type BackendHealth, type DisplayState } from '../backends/registry'
import type { BackendRecord } from '../backends/store'
import { roomsLine, type RoomsTone } from '../rooms/copy'
import { FloatingHeader, IconCircle, PillButton, useFloatingHeaderInset, type HeaderAction } from './buttons'
import { Icon, type IconName } from './icon'
import { useNow, type Palette } from './index'
import { ListRow } from './lists'
import { Sheet } from './sheet'
import { useScheme, useThemedStyles, type Theme } from './theme'

export function useRegistry(): ReadonlyMap<string, BackendHealth> {
  return useSyncExternalStore(
    (fn) => registry.subscribe(fn),
    () => registry.snapshot()
  )
}

export function useSelectedId(): string {
  return useSyncExternalStore(
    (fn) => selection.subscribe(fn),
    () => selection.current()
  )
}

/**
 * Paired backends (re-read on focus) and the selected one among the usable (active) ones.
 * `record` is undefined while loading and null when nothing usable is paired.
 */
export function useSelectedBackend(): { all: BackendRecord[]; usable: BackendRecord[]; record: BackendRecord | null | undefined; reload: () => void } {
  const [all, setAll] = useState<BackendRecord[] | null>(null)
  const selected = useSelectedId()
  const reload = useCallback(() => {
    Promise.all([backendStore.list(), selection.load()])
      .then(([list]) => setAll(list))
      .catch(() => setAll([]))
  }, [])
  useFocusEffect(reload)
  const usable = (all ?? []).filter((b) => b.status === 'active')
  useEffect(() => {
    if (all) selection.resolve(usable)
  })
  const record = all === null ? undefined : (usable.find((b) => b.id === selected) ?? usable[0] ?? null)
  return { all: all ?? [], usable, record, reload }
}

export function stateColor(p: Palette, state: DisplayState): string {
  return state === 'connected' ? p.good : state === 'revoked' ? p.danger : p.warnText
}

/** The status dot's tone: ok when connected, risk when revoked, waiting (amber) otherwise. */
export type StatusTone = 'ok' | 'risk' | 'waiting'
export function statusTone(state: DisplayState): StatusTone {
  return state === 'connected' ? 'ok' : state === 'revoked' ? 'risk' : 'waiting'
}

export function BackendDot({ record, all, size = 12 }: { record: BackendRecord; all: readonly BackendRecord[]; size?: number }) {
  const dark = useScheme() === 'dark'
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colorHex(colorOf(record, all), dark) }} />
}

/**
 * The capsule. `link` is the foreground socket's state when this screen holds one (Home); Board
 * and Briefs pass null and show the REST view. It owns the backends sheet.
 */
export function BackendCapsule({ record, all, link }: { record: BackendRecord; all: readonly BackendRecord[]; link: string | null }) {
  const s = useThemedStyles(capsuleStyles)
  const reg = useRegistry()
  const [open, setOpen] = useState(false)
  const now = useNow()
  const status = displayStatus(record, reg.get(record.id) ?? registry.get(record.id), link, now)
  const name = backendName(record)
  const switchable = all.length > 1
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={`Backend ${name}, ${status.text}. ${switchable ? 'Switch backend' : 'Backends'}`}
        testID="backend-capsule"
        style={({ pressed }) => [s.capsule, pressed && s.pressed]}
      >
        <View style={[s.dot, s[statusTone(status.state)]]} testID={`backend-capsule-${status.state}`} />
        <Text style={s.name} numberOfLines={1}>
          {name}
        </Text>
        <Icon name="chevronDown" size="sm" color="ink2" />
      </Pressable>
      <BackendsSheet visible={open} onClose={() => setOpen(false)} selected={record} link={link} />
    </>
  )
}

const capsuleStyles = (t: Theme) =>
  StyleSheet.create({
    capsule: {
      minHeight: t.size.tap,
      maxWidth: '100%',
      flexShrink: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      paddingLeft: t.space.md,
      paddingRight: t.space.sm,
      borderRadius: t.radius.pill,
      backgroundColor: t.colors.float,
      ...(t.scheme === 'light' ? t.shadow.float : null)
    },
    dot: { width: t.space.xs, height: t.space.xs, borderRadius: t.space.xxs },
    ok: { backgroundColor: t.colors.ok },
    risk: { backgroundColor: t.colors.risk },
    waiting: { backgroundColor: t.colors.waiting },
    name: { ...t.type.calloutMedium, color: t.colors.ink, flexShrink: 1 },
    pressed: { opacity: 0.8 }
  })

/** This phone: the screens More linked to, plus App lock and Devices (PRD v1.3 §4). */
export function phoneLinks(selectedId: string): { label: string; icon: IconName; go: () => void }[] {
  return [
    { label: 'Notifications', icon: 'bell', go: () => router.push('/notifications') },
    { label: 'Settings', icon: 'settings', go: () => router.push('/settings') },
    // The app lock switch (fingerprint on open, AC-56) lives on the Settings screen.
    { label: 'App lock', icon: 'lock', go: () => router.push('/settings') },
    { label: 'Devices', icon: 'smartphone', go: () => router.push({ pathname: '/backend/[id]/devices', params: { id: selectedId } }) },
    { label: 'Diagnostics', icon: 'activity', go: () => router.push('/diagnostics') },
    { label: 'About and licences', icon: 'info', go: () => router.push('/about') }
  ]
}

/**
 * The rooms line's ink per tone. `gap` is the app's "couldn't be read / may still be waiting" ink
 * (amber), never the calm or the off ink (D0 tokens): an unreadable rooms flag is a silence, and
 * reading it as "off" would be a claim the phone cannot make (C-6). The sentence says the state, so
 * the colour never carries the whole meaning.
 */
const ROOMS_TONE_STYLE: Record<RoomsTone, 'roomsOk' | 'roomsOff' | 'roomsGap'> = {
  ok: 'roomsOk',
  off: 'roomsOff',
  gap: 'roomsGap'
}

export function BackendsSheet({ visible, onClose, selected, link }: { visible: boolean; onClose: () => void; selected: BackendRecord; link: string | null }) {
  const s = useThemedStyles(sheetStyles)
  const reg = useRegistry()
  const [all, setAll] = useState<BackendRecord[]>([])
  useEffect(() => {
    if (!visible) return
    let live = true
    void backendStore.list().then((list) => live && setAll(list))
    void refreshBackends()
    return () => {
      live = false
    }
  }, [visible])
  const now = useNow(5_000)
  const go = (fn: () => void) => () => {
    onClose()
    fn()
  }
  return (
    <Sheet visible={visible} onClose={onClose} title="Backends" scroll={false}>
      {/* AC-8: ten or more backends scroll inside the sheet, with This phone under them. */}
      <ScrollView style={s.scroll} contentContainerStyle={s.content} testID="backend-list">
        {all.map((b) => {
          const h = reg.get(b.id) ?? registry.get(b.id)
          const st = displayStatus(b, h, b.id === selected.id ? link : null, now)
          const rooms = roomsLine(roomsFlagOf(h))
          const isSelected = b.id === selected.id
          const waiting = b.id !== selected.id && h.waiting ? `${h.waiting} waiting` : ''
          const usable = b.status === 'active'
          const name = backendName(b)
          const details = () => router.push({ pathname: '/backend/[id]', params: { id: b.id } })
          return (
            <Pressable
              key={b.id}
              // The whole card is the row: the name, the status and the rooms line all take the
              // tap. The details circle is its own button nested inside (it wins the touch).
              onPress={go(() => {
                if (usable && !isSelected) selection.set(b.id)
                else details()
              })}
              accessibilityHint={isSelected || !usable ? 'Opens its details: devices and remove' : undefined}
              accessibilityRole="button"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={`${name}, ${st.text}${waiting ? `, ${waiting}` : ''}${isSelected ? ', selected' : ''}`}
              /*
                t_db99fa14. The Pressable is `accessible` by default (RN groups its children into
                one element, iOS), so the details circle nested below never announces its own name
                there. On a row whose own tap SELECTS — a usable, unselected one — the circle is the
                only path to details, so the row carries details as an ACTION: the RN shape for a
                nested control, the same one HighRiskSheet uses for its hold. Where the tap already
                opens details (the selected row, a revoked one) the hint above says so, and no
                action is needed. Touch is unchanged: the card takes the tap, the circle wins inside
                it.
              */
              accessibilityActions={usable && !isSelected ? [{ name: 'details', label: 'Open details: devices and remove' }] : undefined}
              onAccessibilityAction={(e) => {
                if (e.nativeEvent.actionName === 'details') go(details)()
              }}
              testID={`switch-${b.id}`}
              style={({ pressed }) => [s.card, pressed && s.pressed]}
            >
              <View style={s.head}>
                <View style={s.top}>
                  {/* One dot per row: the backend's colour. Its status is the text beside it. */}
                  <BackendDot record={b} all={all} size={14} />
                  <View style={s.text}>
                    <Text style={[s.name, !usable && s.faded]} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={[s.status, !usable && s.faded]} numberOfLines={1} testID={`backend-status-${b.id}`}>
                      {st.text}
                    </Text>
                  </View>
                  {waiting ? (
                    <View style={s.count}>
                      <Text style={s.countText}>{waiting}</Text>
                    </View>
                  ) : null}
                  {isSelected ? (
                    <View style={s.check} testID={`backend-selected-${b.id}`}>
                      <Icon name="check" color="ink" />
                    </View>
                  ) : null}
                </View>
                {isSelected ? null : (
                  <IconCircle icon="chevronRight" variant="secondary" accessibilityLabel={`${name} details: devices and remove`} onPress={go(details)} testID={`backend-detail-${b.id}`} />
                )}
              </View>
              {/*
                C-6: the rooms line, ALWAYS present (on or off). It is the launch-day diagnostic
                that tells "no rooms here yet" apart from "rooms are off here". It is NOT a sibling
                of the count pill and the details circle: it spans the card's content width (left
                edge at the text column, right edge at the card's right padding) and gets two
                lines — 266 dp per line at 360 dp, against the 248 dp the longest sentence needs
                to wrap in two (measured in the bundled font). Tone-aware, but never rests on
                colour alone: the sentence says the state.
              */}
              <Text style={[s.rooms, s[ROOMS_TONE_STYLE[rooms.tone]], !usable && s.faded]} numberOfLines={2} testID={`backend-rooms-${b.id}`}>
                {rooms.text}
              </Text>
            </Pressable>
          )
        })}
        <PillButton title="Pair another backend" kind="secondary" compact icon="plus" onPress={go(() => router.push('/pair'))} testID="pair-another" />

        <Text style={s.section} accessibilityRole="header">
          This phone
        </Text>
        <View>
          {phoneLinks(selected.id).map((l) => (
            <ListRow key={l.label} title={l.label} leading={<Icon name={l.icon} color="ink2" />} chevron onPress={go(l.go)} accessibilityLabel={l.label} testID={`phone-${l.label}`} />
          ))}
        </View>
        <Text style={s.footer}>
          {APP_NAME} {appVersion()} · paired as {selected.label}
        </Text>
      </ScrollView>
    </Sheet>
  )
}

const sheetStyles = (t: Theme) =>
  StyleSheet.create({
    scroll: { flexGrow: 0, flexShrink: 1 },
    content: { gap: t.space.xs, paddingBottom: t.space.xs },
    // Rows sit on the sheet's surface grey (D2.1), not on white cards. The card IS the row
    // pressable, so its box spans the sheet's content width; `head` holds what the details
    // circle and the count pill share, and the rooms line below spans the whole card.
    card: {
      minHeight: t.size.primaryTap + t.space.xs,
      paddingLeft: t.space.md,
      paddingRight: t.space.sm,
      paddingVertical: t.space.xs,
      borderRadius: t.radius.card,
      backgroundColor: t.colors.surface
    },
    head: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    // The name / status / count line. Its own gap is the row's 12, so the dot, the text and the
    // count pill keep the spacing they had before the rooms line was lifted out of this column.
    top: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    pressed: { opacity: 0.7 },
    text: { flex: 1, gap: 2 },
    name: { ...t.type.bodyMedium, color: t.colors.ink },
    status: { ...t.type.callout, color: t.colors.ink2, flexShrink: 1 },
    // C-6: the rooms line, smaller than the status, always present. Tone picks the ink.
    // `marginLeft` = the dot (14) + the row's 12, so it starts at the text column and its box runs
    // to the card's right padding: 266 dp at 360 dp, 226 dp at 320 dp, over two lines.
    rooms: { ...t.type.caption, flexShrink: 1, marginTop: 2, marginLeft: 14 + t.space.sm },
    roomsOk: { color: t.colors.ok },
    roomsOff: { color: t.colors.ink2 },
    roomsGap: { color: t.colors.waitingInk },
    // A removed or revoked backend: present, but quieter than the ones in use.
    faded: { color: t.colors.ink3 },
    // Keeps the check in the same column as the other rows' details circle.
    check: { width: t.size.tap, height: t.size.tap, alignItems: 'center', justifyContent: 'center' },
    count: { borderRadius: t.radius.pill, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs, backgroundColor: t.colors.waitingTint },
    countText: { ...t.type.captionMedium, color: t.colors.waitingInk },
    section: { ...t.type.callout, color: t.colors.ink2, marginTop: t.space.md },
    footer: { ...t.type.caption, color: t.colors.ink3, textAlign: 'center', marginTop: t.space.sm }
  })

/**
 * The header of a tab root whose body is not restyled yet (Board, Briefs until D5): the floating
 * header with the backend capsule, plus a spacer of its height so the body starts below it.
 * Without a usable backend it shows `title` instead of the capsule.
 */
export function TabRootHeader({ record, all, link, title, actions }: { record?: BackendRecord | null; all?: readonly BackendRecord[]; link?: string | null; title: string; actions?: HeaderAction[] }) {
  const top = useFloatingHeaderInset()
  return (
    <>
      <View style={{ height: top }} />
      <FloatingHeader start={record ? <BackendCapsule record={record} all={all ?? []} link={link ?? null} /> : undefined} title={record ? undefined : title} actions={actions} fade={false} />
    </>
  )
}
