/**
 * More → Notifications (AC-40, AC-43, AC-77, AC-78). Per device:
 *
 *  - Status: whether this build has push, the Android permission (fix card when denied), and each
 *    backend's registration, with its mute (1 h, 8 h, until 08:00, until turned off).
 *  - Events: one switch per PRD 8.2 channel; hq.security can't be turned off here. Each row shows
 *    the channel's state in Android settings and opens it; a security channel switched off there
 *    shows a warning.
 *  - Quiet hours (default off): start and end, "Let urgent through" (default on).
 */
import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { backendName } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { ChannelSystemState, PermissionState, PushSupport } from '../platform/push'
import { CHANNELS, type ChannelId } from '../push/channels'
import { clock, isMuted, type MuteChoice, type NotifyPrefs, type QuietHours } from '../push/policy'
import type { PushState, RegState } from '../push/store'
import { PillButton } from './buttons'
import { DetailScreen, Footnote, Group, Lead, NavRow, ToggleRow } from './detail'
import { Icon } from './icon'
import { Button, Notice, useNow } from './index'
import { Sheet, SheetRow } from './sheet'
import { Toast } from './toast'
import { useThemedStyles, type Theme } from './theme'

export interface NotificationsActions {
  refresh: () => Promise<void>
  ask: () => Promise<unknown>
  openSettings: (channel?: ChannelId) => Promise<void>
  setChannel: (id: ChannelId, on: boolean) => Promise<void>
  setQuiet: (patch: Partial<QuietHours>) => Promise<void>
  mute: (backendId: string, choice: MuteChoice | 'unmute') => Promise<void>
  /** A6.1: open More → Notifications → Push diagnostics. */
  openDiagnostics?: () => void
}

export interface NotificationsProps {
  support: PushSupport
  permission: PermissionState | null
  channels: Record<string, ChannelSystemState>
  prefs: NotifyPrefs | null
  book: PushState | null
  backends: BackendRecord[]
  actions: NotificationsActions
  now?: number
}

export const REG_TEXT: Record<RegState | 'none', string> = {
  registered: 'Push on',
  relay_pending: "Registered. Waiting for this backend's push relay to be set up.",
  unavailable: "This backend can't take push registrations yet.",
  refused: 'This backend refused the registration. Check that this phone is still paired.',
  rate_limited: 'Too many tries. HQ tries again later.',
  error: "Couldn't register. HQ tries again when you next open the app.",
  none: 'Not registered yet.'
}

const START_CHOICES = [20, 21, 22, 23, 0].map((h) => h * 60)
const END_CHOICES = [6, 7, 8, 9].map((h) => h * 60)

function supportText(s: PushSupport): string {
  if (s.ok) return ''
  if (s.reason === 'not_configured') return "Push isn't set up in this build. The Inbox still updates whenever you open HQ."
  if (s.reason === 'ios_later') return 'Push on iPhone arrives in a later update. The Inbox still updates whenever you open HQ.'
  return "This device can't receive push."
}

function muteText(prefs: NotifyPrefs, id: string, now: number): string {
  if (!isMuted(prefs, id, now)) return ''
  const until = prefs.mutes[id]?.until
  if (until === null || until === undefined) return 'Muted until you turn it back on'
  const d = new Date(until)
  return `Muted until ${clock(d.getHours() * 60 + d.getMinutes())}`
}

export function NotificationsScreen(props: NotificationsProps) {
  const st = useThemedStyles(styles)
  const { support, permission, channels, prefs, book, backends, actions } = props
  const tick = useNow(30_000)
  const now = props.now ?? tick
  const [muting, setMuting] = useState<BackendRecord | null>(null)
  const [picking, setPicking] = useState<'start' | 'end' | null>(null)
  const [snack, setSnack] = useState('')

  useFocusEffect(
    useCallback(() => {
      void actions.refresh()
    }, [actions])
  )

  const guard = (fn: () => Promise<unknown>) => () => void fn().catch(() => setSnack("Couldn't save that. Nothing changed."))
  const active = backends.filter((b) => b.status === 'active')
  const pushOn = support.ok && permission?.status === 'granted'

  return (
    <>
      <DetailScreen title="Notifications" testID="notifications-screen">
        {!support.ok ? (
          <Notice>{supportText(support)}</Notice>
        ) : permission?.status === 'granted' ? null : permission && !permission.canAskAgain ? (
          <View style={st.stack} testID="notify-fix">
            <Notice>Notifications are off for HQ in Android settings. HQ can&apos;t tell you when an agent needs you.</Notice>
            <Button title="Open settings" onPress={() => void actions.openSettings()} />
          </View>
        ) : (
          <View style={st.stack}>
            <Lead>HQ tells you when an agent needs a decision. Notifications say what kind of thing is waiting and on which backend, never what it says.</Lead>
            <Button title="Turn on notifications" onPress={guard(actions.ask)} />
          </View>
        )}

        <Group title="Backends">
          {active.length === 0 ? <Text style={st.empty}>Pair a backend to get notifications from it.</Text> : null}
          {active.map((b) => {
            const reg = book?.backends[b.id]
            const muted = prefs ? muteText(prefs, b.id, now) : ''
            return (
              <View key={b.id} style={st.backend} testID={`notify-backend-${b.id}`}>
                <View style={st.text}>
                  <Text style={st.title} numberOfLines={1}>
                    {backendName(b)}
                  </Text>
                  <Text style={[st.detail, muted ? st.waiting : null]}>{muted || (pushOn ? REG_TEXT[reg?.state ?? 'none'] : 'Push is off on this phone.')}</Text>
                </View>
                <PillButton
                  title={muted ? 'Unmute' : 'Mute'}
                  kind="secondary"
                  compact
                  inline
                  onPress={() => (muted ? guard(() => actions.mute(b.id, 'unmute'))() : setMuting(b))}
                  accessibilityLabel={muted ? `Unmute ${backendName(b)}` : `Mute ${backendName(b)}`}
                />
              </View>
            )
          })}
        </Group>

        <Group title="What to tell you about">
          {CHANNELS.map((c) => {
            const on = c.mandatory || (prefs?.channels[c.id] ?? c.defaultOn)
            const system = channels[c.id]
            const blocked = system === 'blocked'
            return (
              <View key={c.id} style={st.channel} testID={`channel-${c.id}`}>
                <ToggleRow
                  title={c.name}
                  description={c.mandatory ? `${c.description} Always on.` : c.description}
                  value={on}
                  onToggle={c.mandatory ? undefined : guard(() => actions.setChannel(c.id, !on))}
                  disabled={c.mandatory || !prefs}
                  accessibilityHint={c.mandatory ? 'Always on. It can only be changed in Android settings.' : undefined}
                />
                {blocked && c.mandatory ? (
                  <Notice tone="error">Device security alerts are off in Android settings. You won&apos;t hear about a new or removed device.</Notice>
                ) : null}
                {support.ok ? (
                  <Pressable onPress={() => void actions.openSettings(c.id)} accessibilityRole="button" accessibilityLabel={`${c.name}: Android settings`} style={({ pressed }) => [st.sys, pressed && st.pressed]}>
                    <Text style={[st.sysText, blocked && st.risk]}>{blocked ? 'Off in Android settings' : system === 'on' ? 'On in Android settings' : 'Android settings'}</Text>
                    <View style={st.change}>
                      <Text style={st.changeText}>Change</Text>
                      <Icon name="chevronRight" size="sm" color="ink2" />
                    </View>
                  </Pressable>
                ) : null}
              </View>
            )
          })}
        </Group>

        {prefs ? (
          <Group title="Quiet hours">
            <ToggleRow
              title="Quiet hours"
              description={`${prefs.quiet.on ? `${clock(prefs.quiet.start)} to ${clock(prefs.quiet.end)}, this phone's time.` : 'Off.'} Android Do Not Disturb still applies.`}
              value={prefs.quiet.on}
              onToggle={guard(() => actions.setQuiet({ on: !prefs.quiet.on }))}
              testID="quiet-hours"
            />
            {prefs.quiet.on ? (
              <>
                <View style={st.times}>
                  <TimeButton label="From" value={clock(prefs.quiet.start)} onPress={() => setPicking('start')} />
                  <TimeButton label="To" value={clock(prefs.quiet.end)} onPress={() => setPicking('end')} />
                </View>
                <ToggleRow
                  title="Let urgent through"
                  description={prefs.quiet.letUrgentThrough ? 'Approvals, merges, deploys and device security still alert.' : 'Nothing alerts during quiet hours.'}
                  value={prefs.quiet.letUrgentThrough}
                  onToggle={guard(() => actions.setQuiet({ letUrgentThrough: !prefs.quiet.letUrgentThrough }))}
                  testID="let-urgent"
                />
              </>
            ) : null}
          </Group>
        ) : null}
        {actions.openDiagnostics ? (
          <Group>
            <NavRow
              title="Push diagnostics"
              description="Not getting notifications? See where a push stops, and send a test."
              onPress={actions.openDiagnostics}
              accessibilityHint="Shows the last pushes this phone handled and can post a test notification."
              testID="open-push-diagnostics"
            />
          </Group>
        ) : null}
        <Footnote>
          Notifications are built on this phone after it checks with your backend. They never show a command, a message or a card&apos;s text, and they never approve anything.
        </Footnote>
      </DetailScreen>

      <Sheet visible={!!muting} onClose={() => setMuting(null)} title={muting ? `Mute ${backendName(muting)}` : 'Mute'}>
        {(
          [
            ['1h', 'For 1 hour'],
            ['8h', 'For 8 hours'],
            ['morning', 'Until 08:00'],
            ['off', 'Until I turn it back on']
          ] as [MuteChoice, string][]
        ).map(([choice, label]) => (
          <SheetRow
            key={choice}
            label={label}
            onPress={() => {
              const b = muting
              setMuting(null)
              if (b) guard(() => actions.mute(b.id, choice).then(() => setSnack(`${backendName(b)} muted.`)))()
            }}
          />
        ))}
        <Text style={[st.empty, st.sheetFoot]}>Device security alerts still come through. The Inbox still lists everything.</Text>
      </Sheet>

      <Sheet visible={!!picking} onClose={() => setPicking(null)} title={picking === 'start' ? 'Quiet from' : 'Quiet until'}>
        {(picking === 'start' ? START_CHOICES : END_CHOICES).map((m) => (
          <SheetRow
            key={m}
            label={clock(m)}
            onPress={() => {
              const which = picking
              setPicking(null)
              if (which) guard(() => actions.setQuiet(which === 'start' ? { start: m } : { end: m }))()
            }}
          />
        ))}
      </Sheet>
      <Toast text={snack} onHide={() => setSnack('')} />
    </>
  )
}

function TimeButton({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  const st = useThemedStyles(styles)
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`${label} ${value}. Change`} style={({ pressed }) => [st.time, pressed && st.pressed]}>
      <Text style={st.timeLabel}>{label}</Text>
      <Text style={st.timeValue}>{value}</Text>
    </Pressable>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    stack: { gap: t.space.sm },
    empty: { ...t.type.callout, color: t.colors.ink2, paddingVertical: t.space.sm },
    sheetFoot: { paddingHorizontal: t.space.xxs },
    backend: { minHeight: t.size.primaryTap + t.space.md, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.sm },
    text: { flex: 1, gap: t.space.xxs },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    detail: { ...t.type.callout, color: t.colors.ink2 },
    waiting: { color: t.colors.waitingInk },
    risk: { color: t.colors.risk },
    channel: { gap: t.space.xxs, paddingBottom: t.space.xs },
    sys: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xs, borderRadius: t.radius.pill, backgroundColor: t.colors.canvas, paddingHorizontal: t.space.md },
    sysText: { ...t.type.callout, color: t.colors.ink2, flex: 1 },
    change: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    changeText: { ...t.type.calloutMedium, color: t.colors.ink },
    pressed: { opacity: 0.7 },
    times: { flexDirection: 'row', gap: t.space.xs, paddingBottom: t.space.xs },
    time: { flex: 1, minHeight: t.size.primaryTap, borderRadius: t.radius.inner, backgroundColor: t.colors.canvas, paddingHorizontal: t.space.md, justifyContent: 'center' },
    timeLabel: { ...t.type.caption, color: t.colors.ink2 },
    timeValue: { ...t.type.title, color: t.colors.ink }
  })
