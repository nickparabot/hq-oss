/**
 * The rooms surface (HQ v2 chats spec Part B.2; AC-RM1, AC-RM2a, AC-RM4, AC-RM5, AC-RM9).
 *
 *   RoomRow        a room as a Conversation on Home: stacked member faces (3, then "+n"), the
 *                  name, the member count, the latest line and the time, with the amber waiting
 *                  badge while anything in the room needs you.
 *   RoomLine       one transcript line. The speaker is the name roster.ts resolved from the
 *                  event's server-owned actor id; an id not in the roster shows "Unknown member"
 *                  with a neutral face (RC-7). The body is text only (AC-RM9).
 *   RoomApprovalBar the T1 room approval: Deny and "Approve on Desktop". For the whole 0.22.2 era
 *                  there is no Approve control at all, because the payload carries no working
 *                  directory (HQ-RS-1, AC-RM5). The command is NOT rendered from here: approval
 *                  content lives in memory only (RC-8), and this bar only names who is waiting.
 *
 * Everything is presentational; every rule lives in gate.ts / roster.ts / log.ts / approve.ts /
 * model.ts and is unit tested there.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { AgentAvatar } from '../ui/agent-avatar'
import { Icon } from '../ui/icon'
import { PillButton } from '../ui/buttons'
import { useThemedStyles, type Theme } from '../ui/theme'
import { agoText } from '../home/model'
import { APPROVE_ON_DESKTOP, approveEnabled } from './approve'
import type { RoomHomeRow } from './model'
import { memberCountText } from './roster'
import type { SpeakerLine } from './roster'
import type { PendingRoomAction, RoomRosterMember } from './types'

/** Up to three faces, overlapping, then "+n" (spec B.2; AC-RM1). */
export function RoomFaces({ members, size = 26, extra = 0 }: { members: readonly RoomRosterMember[]; size?: number; extra?: number }) {
  const s = useThemedStyles(faceStyles)
  if (!members.length && !extra) return <View style={s.placeholder} />
  return (
    <View style={[s.stack, { width: size + (members.length - 1) * (size - 6) + (extra ? size - 6 : 0) }]}>
      {members.map((m, i) => (
        <View key={m.memberId || `${m.profile}-${i}`} style={[s.face, { marginLeft: i === 0 ? 0 : -(size - 6) }]}>
          <AgentAvatar profile={m.profile} size={size} decorative />
        </View>
      ))}
      {extra > 0 ? (
        <View style={[s.more, { marginLeft: -(size - 6), width: size, height: size, borderRadius: size / 2 }]}>
          <Text style={s.moreText}>+{extra}</Text>
        </View>
      ) : null}
    </View>
  )
}

/** One room as a Conversation (AC-RM1). */
export function RoomRow({ row, waiting = 0, now, onPress, onLong, testID }: { row: RoomHomeRow; waiting?: number; now?: number; onPress: () => void; onLong?: () => void; testID?: string }) {
  const s = useThemedStyles(rowStyles)
  const time = agoText(row.lastActive, now)
  const label = `${row.name}, ${memberCountText(row.memberCount)}, ${row.preview}${waiting > 0 ? `, waiting on you, ${waiting}` : ''}`
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLong}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <RoomFaces members={row.faces} extra={row.extra} />
      <View style={s.text}>
        <View style={s.top}>
          <Text style={s.name} numberOfLines={1}>
            {row.name}
          </Text>
          {time ? <Text style={s.time}>{time}</Text> : null}
        </View>
        <View style={s.bottom}>
          <Text style={s.preview} numberOfLines={1}>
            {row.preview}
          </Text>
          {waiting > 0 ? (
            <View style={s.badge} accessibilityLabel={`${waiting} waiting on you`}>
              <Text style={s.badgeText}>{waiting > 99 ? '99+' : waiting}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  )
}

/** A neutral face for a speaker the roster does not know (RC-7). */
function NeutralFace({ size = 32 }: { size?: number }) {
  const s = useThemedStyles(faceStyles)
  return (
    <View style={[s.neutral, { width: size, height: size, borderRadius: size / 2 }]}>
      <Text style={s.neutralText}>?</Text>
    </View>
  )
}

/** One transcript line: face, speaker, time and text (AC-RM2a, AC-RM9). */
export function RoomLine({ speaker, text, hasMediaRef, at, now, userId }: { speaker: SpeakerLine; text: string; hasMediaRef?: boolean; at: number; now?: number; userId?: string }) {
  const s = useThemedStyles(lineStyles)
  const time = agoText(at, now)
  const face =
    speaker.role === 'member' ? (
      <AgentAvatar profile={speaker.name} size={32} decorative />
    ) : speaker.role === 'user' ? (
      <AgentAvatar human={{ name: userId ?? 'You' }} size={32} decorative />
    ) : speaker.role === 'system' ? (
      <NeutralFace size={32} />
    ) : (
      <NeutralFace size={32} />
    )
  return (
    <View style={s.line} testID={`room-line-${at}`}>
      <View style={s.face}>{face}</View>
      <View style={s.body}>
        <View style={s.head}>
          <Text style={[s.speaker, speaker.role === 'unknown' && s.unknown]} numberOfLines={1}>
            {speaker.name}
          </Text>
          {time ? <Text style={s.time}>{time}</Text> : null}
        </View>
        <Text style={s.text} selectable>
          {text}
        </Text>
        {hasMediaRef ? <Text style={s.note}>File shared. Room files open on Desktop.</Text> : null}
      </View>
    </View>
  )
}

/**
 * The room approval bar (T1). In the 0.22.2 era it offers Deny and "Approve on Desktop" only: no
 * Approve control exists, and no command is shown (HQ-RS-1, AC-RM5, RC-8).
 */
export function RoomApprovalBar({ action, who, busy = false, onDeny, onApproveOnDesktop }: { action: Pick<PendingRoomAction, 'command' | 'cwd'>; who: string; busy?: boolean; onDeny: () => void; onApproveOnDesktop: () => void }) {
  const s = useThemedStyles(barStyles)
  const canApprove = approveEnabled(action)
  return (
    <View style={s.wrap} testID="room-approval">
      <Text style={s.title}>{who ? `${who} needs approval` : 'Approval needed'}</Text>
      <Text style={s.body}>
        A command is waiting on the backend. {canApprove ? 'Approve it here, or deny it.' : 'Approve it on Desktop; you can deny it here.'}
      </Text>
      <View style={s.actions}>
        {canApprove ? null : <PillButton title={APPROVE_ON_DESKTOP} kind="secondary" compact onPress={onApproveOnDesktop} testID="room-approval-desktop" />}
        <PillButton title="Deny" kind="danger" compact busy={busy} onPress={onDeny} testID="room-approval-deny" />
      </View>
    </View>
  )
}

/** Retry for a failed, indeterminate member task (AC-RM3): behind a confirmation that says the step may run twice. */
export function RoomRetryCard({ disabled = false, onRetry }: { disabled?: boolean; onRetry: () => void }) {
  const s = useThemedStyles(barStyles)
  return (
    <View style={s.wrap} testID="room-retry">
      <Text style={s.title}>A member&apos;s step failed</Text>
      <Text style={s.body}>The backend could not tell whether the step ran. Retrying may run it twice.</Text>
      <View style={s.actions}>
        <PillButton title="Retry" kind="secondary" compact disabled={disabled} onPress={onRetry} testID="room-retry-go" />
      </View>
    </View>
  )
}

/** A room's members, read-only until the gateway advertises a roster method (FU-B3, AC-RM6). */
export function RoomMemberList({ members, badgeOf }: { members: readonly RoomRosterMember[]; badgeOf?: (m: RoomRosterMember) => string | undefined }) {
  const s = useThemedStyles(memberStyles)
  return (
    <View>
      {members.map((m) => (
        <View key={m.memberId || m.profile} style={s.row}>
          <AgentAvatar profile={m.profile} size={32} decorative />
          <View style={s.text}>
            <Text style={s.name} numberOfLines={1}>
              {m.displayName || m.profile || 'Unknown member'}
            </Text>
            <Text style={s.meta} numberOfLines={1}>
              {[m.handle ? `@${m.handle}` : '', badgeOf?.(m) ?? ''].filter(Boolean).join(' · ') || m.profile || ''}
            </Text>
          </View>
        </View>
      ))}
      <View style={s.note}>
        <Icon name="info" size="sm" color="ink2" />
        <Text style={s.noteText}>Change members on Desktop.</Text>
      </View>
    </View>
  )
}

const faceStyles = (t: Theme) =>
  StyleSheet.create({
    stack: { flexDirection: 'row', alignItems: 'center', height: 30 },
    face: { borderWidth: 2, borderColor: t.colors.canvas, borderRadius: 999, backgroundColor: t.colors.canvas },
    more: { alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.secondary, borderWidth: 2, borderColor: t.colors.canvas },
    moreText: { ...t.type.captionMedium, color: t.colors.ink2 },
    placeholder: { width: 30, height: 30 },
    neutral: { alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.secondary },
    neutralText: { ...t.type.calloutMedium, color: t.colors.ink2 }
  })

const rowStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: t.size.row, paddingVertical: t.space.xs, paddingHorizontal: t.space.xs, borderRadius: t.radius.inner },
    pressed: { backgroundColor: t.colors.surface },
    text: { flex: 1, gap: 2 },
    top: { flexDirection: 'row', alignItems: 'baseline', gap: t.space.xs },
    bottom: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    name: { ...t.type.bodyMedium, color: t.colors.ink, flexShrink: 1 },
    time: { ...t.type.caption, color: t.colors.ink3, marginLeft: 'auto' },
    preview: { ...t.type.callout, color: t.colors.ink2, flex: 1 },
    badge: { minWidth: 20, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.waiting },
    badgeText: { ...t.type.captionMedium, color: '#FFFFFF' }
  })

const lineStyles = (t: Theme) =>
  StyleSheet.create({
    line: { flexDirection: 'row', gap: t.space.sm, paddingVertical: t.space.xs },
    face: { width: 32 },
    body: { flex: 1, gap: 2 },
    head: { flexDirection: 'row', alignItems: 'baseline', gap: t.space.xs },
    speaker: { ...t.type.captionMedium, color: t.colors.ink },
    unknown: { color: t.colors.ink2, fontStyle: 'italic' },
    time: { ...t.type.caption, color: t.colors.ink3 },
    text: { ...t.type.body, color: t.colors.ink },
    note: { ...t.type.caption, color: t.colors.ink3 }
  })

const barStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.xs, padding: t.space.md, borderRadius: t.radius.card, backgroundColor: t.colors.waitingTint },
    title: { ...t.type.bodyMedium, color: t.colors.waitingInk },
    body: { ...t.type.callout, color: t.colors.waitingInk },
    actions: { flexDirection: 'row', gap: t.space.xs, flexWrap: 'wrap', marginTop: t.space.xxs }
  })

const memberStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs },
    text: { flex: 1 },
    name: { ...t.type.bodyMedium, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink3 },
    note: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingTop: t.space.sm },
    noteText: { ...t.type.callout, color: t.colors.ink2, flex: 1 }
  })