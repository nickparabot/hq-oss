/**
 * One hosted room (HQ v2 chats spec Part B.2). Route: /room/<backendId>/<roomId>.
 *
 *   (<)   Room name   (·)                      <- back, name, member count, the room's sheet
 *   [New since you were here]                  <- the stored seq this device had shown (AC-RM2)
 *   (face) Linus  2 min ago
 *          The transcript is one arrival-order log from `groups.log`, speaker by roster id
 *          (RC-7), the body text only (AC-RM9).
 *   ( approval ) Deny · Approve on Desktop      <- T1 room approval (HQ-RS-1, AC-RM5)
 *   [ message…                        (send) ]  <- the same composer; Stop while a turn runs
 *
 * Opening pages `groups.log` from the stored seq; Home never does (AC-RM8). Offline, the cached
 * log is read-only and marked stale, and nothing is queued (AC-RM7). Leave the room and its
 * pending-approval data is dropped from memory (RC-8).
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, StyleSheet, Text, TextInput, View } from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'

import { backendStore } from '../../../src/backends'
import type { BackendRecord } from '../../../src/backends/store'
import { liveFor, useLinkStatus } from '../../../src/chat/runtime'
import { roomRpcFor, configureRooms } from '../../../src/rooms/runtime'
import { approveRoom, disbandRoom, renameRoom, retryRoom, sendRoomMessage, stopRoom } from '../../../src/rooms/api'
import { buildGroupsApprove } from '../../../src/rooms/approve'
import { dividerIndex } from '../../../src/rooms/log'
import { roomLineText } from '../../../src/rooms/media'
import { newEventId } from '../../../src/rooms/ids'
import { roomSendPayload } from '../../../src/rooms/mentions'
import { memberCountText, speakerFor } from '../../../src/rooms/roster'
import { roomsStore, useRoomOpenState, useRoomsState } from '../../../src/rooms/store'
import type { PendingRoomAction, RoomEventView } from '../../../src/rooms/types'
import { RoomsUnsupported } from '../../../src/rooms/unsupported'
import { RoomApprovalBar, RoomLine, RoomMemberList, RoomRetryCard } from '../../../src/rooms/view'
import { Notice, useNow } from '../../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../../src/ui/buttons'
import { EmptyState } from '../../../src/ui/lists'
import { Sheet, SheetRow } from '../../../src/ui/sheet'
import { showDialog } from '../../../src/ui/dialog-store'
import { Toast } from '../../../src/ui/toast'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'

type Item = { t: 'line'; key: string; event: RoomEventView } | { t: 'divider'; key: string } | { t: 'earlier'; key: string }

export default function RoomScreen() {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const { backend, room } = useLocalSearchParams<{ backend: string; room: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  useEffect(() => {
    configureRooms()
    let live = true
    void backendStore.get(String(backend)).then((r) => live && setRecord(r ?? null))
    return () => {
      live = false
    }
  }, [backend])
  if (record === undefined) return <View style={s.screen} />
  if (!record) {
    return (
      <View style={s.screen}>
        <Stack.Screen options={{ headerShown: false }} />
        <FloatingHeader leading="back" onLeading={() => router.back()} title="Room" />
        <View style={[s.margins, { paddingTop: top }]}>
          <EmptyState title="This backend is no longer paired." testID="room-unpaired" />
        </View>
      </View>
    )
  }
  return <Room record={record} roomId={String(room)} />
}

function Room({ record, roomId }: { record: BackendRecord; roomId: string }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const now = useNow()
  const link = useLinkStatus(liveFor(record).conn)
  const online = link.state === 'open'
  const list = useRoomsState(record.id)
  const open = useRoomOpenState(record.id, roomId)
  const room = useMemo(() => list.rooms.find((r) => r.roomId === roomId) ?? null, [list.rooms, roomId])
  const roster = room?.members ?? []
  const [text, setText] = useState('')
  const [busySend, setBusySend] = useState(false)
  const [busyStop, setBusyStop] = useState(false)
  const [busyApprove, setBusyApprove] = useState(false)
  const [snack, setSnack] = useState('')
  const [sheet, setSheet] = useState<'room' | 'members' | 'rename' | null>(null)
  const [name, setName] = useState('')
  // AC-RM3: one client event id per composed message, reused by a retry so a resend never duplicates.
  const pendingEvent = useRef<{ text: string; eventId: string } | null>(null)

  useEffect(() => {
    if (!online) return
    let live = true
    // F2 (t_71144293): `openRoom` is only issued once `load` has resolved the gate, so a deep link
    // or a stale screen cannot page `groups.state`/`groups.log` on a backend the flag turns off.
    void (async () => {
      if (!list.rooms.length) await roomsStore.load(record).catch(() => undefined)
      if (!live) return
      await roomsStore.openRoom(record, roomId)
    })()
    return () => {
      live = false
      roomsStore.closeRoom(record.id, roomId)
    }
    // The room is reopened when the connection comes back: the log is paged from the stored seq.
  }, [record, roomId, online, list.rooms.length])

  const log = open.log
  const events = useMemo(() => log?.events ?? [], [log])
  const dividerAt = useMemo(() => (log && open.openedFrom ? dividerIndex(events, open.openedFrom) : -1), [events, log, open.openedFrom])
  const items = useMemo<Item[]>(() => {
    const out: Item[] = []
    if (log?.hasMore) out.push({ t: 'earlier', key: 'earlier' })
    events.forEach((e, i) => {
      if (i === dividerAt) out.push({ t: 'divider', key: 'divider' })
      out.push({ t: 'line', key: e.eventId || `seq-${e.seq}`, event: e })
    })
    return out
  }, [events, log?.hasMore, dividerAt])

  const approvals = open.approvals
  const retries = (open.driverStatus?.pendingActions ?? []).filter((a) => a.kind === 'retry' || a.taskId.startsWith('prepare:'))
  const working = open.driverStatus?.running === true || open.driverStatus?.working === true

  const send = useCallback(async () => {
    const body = text.trim()
    if (!body || busySend || !online) return
    setBusySend(true)
    try {
      const eventId = pendingEvent.current?.text === body ? pendingEvent.current.eventId : newEventId()
      pendingEvent.current = { text: body, eventId }
      await sendRoomMessage(roomRpcFor(record), record.profile, roomId, eventId, roomSendPayload(body))
      pendingEvent.current = null
      setText('')
      await roomsStore.openRoom(record, roomId)
    } catch (e) {
      setSnack(e instanceof Error ? `Couldn't send: ${e.message}` : "Couldn't send. Try again.")
    } finally {
      setBusySend(false)
    }
  }, [busySend, online, record, roomId, text])

  const stop = useCallback(async () => {
    setBusyStop(true)
    try {
      await stopRoom(roomRpcFor(record), record.profile, roomId)
      await roomsStore.openRoom(record, roomId)
    } catch {
      setSnack("Couldn't stop the room.")
    } finally {
      setBusyStop(false)
    }
  }, [record, roomId])

  const deny = useCallback(
    async (action: PendingRoomAction) => {
      setBusyApprove(true)
      try {
        buildGroupsApprove(action, 'deny')
        await approveRoom(roomRpcFor(record), record.profile, action, 'deny')
        await roomsStore.openRoom(record, roomId)
      } catch {
        setSnack("Couldn't deny it. Try again.")
      } finally {
        setBusyApprove(false)
      }
    },
    [record, roomId]
  )

  const retry = useCallback(
    (action: PendingRoomAction) => {
      showDialog('Retry this step?', 'This step may run again. If it already ran, it will run twice.', [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Retry',
          style: 'destructive',
          onPress: () => {
            void retryRoom(roomRpcFor(record), record.profile, roomId, action.taskId)
              .then(() => roomsStore.openRoom(record, roomId))
              .catch(() => setSnack("Couldn't retry it."))
          }
        }
      ])
    },
    [record, roomId]
  )

  const saveName = useCallback(async () => {
    const next = name.trim()
    if (!next) return
    try {
      await renameRoom(roomRpcFor(record), record.profile, roomId, newEventId(), next)
      setSheet(null)
      await roomsStore.load(record)
      await roomsStore.openRoom(record, roomId)
    } catch (e) {
      setSnack(e instanceof Error ? e.message : "Couldn't rename the room.")
    }
  }, [name, record, roomId])

  const disband = useCallback(() => {
    const label = room?.name || 'this room'
    showDialog(`Disband ${label}?`, 'This removes the room for everyone, on every device. History is not kept.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disband',
        style: 'destructive',
        onPress: () => {
          void disbandRoom(roomRpcFor(record), record.profile, roomId)
            .then(() => roomsStore.load(record))
            .then(() => router.back())
            .catch(() => setSnack("Couldn't disband the room."))
        }
      }
    ])
  }, [record, roomId, room?.name])

  // F2 (t_71144293): a gated-off surface must not draw an empty transcript with a composer that
  // cannot send. Same component as the new-room screen's unsupported state, and the copy comes from
  // the flag the store kept (copy.ts) — a gap (`unreadable`, an undeclared literal) must not read as
  // "this backend does not host rooms yet".
  if (list.status === 'unsupported') {
    return (
      <View style={s.screen}>
        <Stack.Screen options={{ headerShown: false }} />
        <RoomsUnsupported flag={list.flag} header="Room" onBack={() => router.back()} testID="room-unsupported" />
      </View>
    )
  }

  const firstApproval = approvals[0]
  const who = firstApproval ? roster.find((m) => m.memberId === firstApproval.memberId)?.displayName ?? '' : ''

  const header = (
    <FloatingHeader
      leading="back"
      onLeading={() => router.back()}
      title={room?.name || 'Room'}
      actions={[{ icon: 'more', accessibilityLabel: 'Room actions', onPress: () => setSheet('room'), testID: 'room-actions' }]}
    />
  )

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoidingView behavior="padding" style={s.screen}>
        <FlatList
          data={items}
          keyExtractor={(x) => x.key}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[s.margins, { paddingTop: top, paddingBottom: 12 }]}
          ListHeaderComponent={
            <View style={s.head}>
              <Text style={s.members}>{memberCountText(roster.length)}</Text>
              {!online ? <Notice>You&apos;re offline. This room is read-only until the connection is back.</Notice> : null}
              {open.staleAt && online ? <Notice>Showing what was saved on this phone. Pull to refresh.</Notice> : null}
            </View>
          }
          ListEmptyComponent={
            open.status === 'loading' ? (
              <ActivityIndicator style={s.loading} />
            ) : open.status === 'error' ? (
              <EmptyState title="Couldn't open this room." body={open.error || undefined} action="Retry" onAction={() => void roomsStore.openRoom(record, roomId)} testID="room-error" />
            ) : (
              <EmptyState title="Nothing here yet." body="Send the first message to start the room." testID="room-empty" />
            )
          }
          renderItem={({ item }) => {
            if (item.t === 'earlier') return <Text style={s.earlier}>Older history opens on Desktop.</Text>
            if (item.t === 'divider') return <Text style={s.divider}>New since you were here</Text>
            const { text: body, hasMediaRef } = roomLineText(item.event)
            const speaker = speakerFor(item.event, roster)
            return <RoomLine speaker={speaker} text={body} hasMediaRef={hasMediaRef} at={item.event.createdAt} now={now} />
          }}
          testID="room-transcript"
        />

        {retries.length ? <RoomRetryCard disabled={!online} onRetry={() => retry(retries[0])} /> : null}
        {firstApproval ? (
          <RoomApprovalBar action={firstApproval} who={who} busy={busyApprove} onDeny={() => void deny(firstApproval)} onApproveOnDesktop={() => showDialog('Approve on Desktop', 'A room approval needs a full command and a working directory, and this gateway does not send the working directory yet. Open the room on Desktop to approve it.')} />
        ) : null}

        <View style={s.composer}>
          {!online ? (
            <Notice>You&apos;re offline — messages need a connection.</Notice>
          ) : (
            <View style={s.composerRow}>
              <TextInput
                value={text}
                onChangeText={setText}
                placeholder={`Message ${room?.name || 'the room'}`}
                placeholderTextColor={s.placeholder.color}
                multiline
                maxLength={4000}
                style={s.input}
                testID="room-input"
              />
              {working ? (
                <PillButton title="Stop" kind="secondary" compact busy={busyStop} onPress={() => void stop()} testID="room-stop" />
              ) : (
                <PillButton title="Send" compact busy={busySend} disabled={!text.trim()} onPress={() => void send()} testID="room-send" />
              )}
            </View>
          )}
        </View>
      </KeyboardAvoidingView>

      {header}

      <Sheet visible={sheet === 'room'} onClose={() => setSheet(null)} title={room?.name || 'Room'}>
        <SheetRow label="Members" detail={memberCountText(roster.length)} onPress={() => setSheet('members')} />
        <SheetRow
          label="Rename"
          detail="The name everyone sees."
          onPress={() => {
            setName(room?.name ?? '')
            setSheet('rename')
          }}
        />
        <SheetRow label="Disband room" detail="Removes it for everyone. History is not kept." danger onPress={() => (setSheet(null), disband())} />
      </Sheet>

      <Sheet visible={sheet === 'members'} onClose={() => setSheet(null)} title="Members">
        <RoomMemberList members={roster} />
      </Sheet>

      <Sheet visible={sheet === 'rename'} onClose={() => setSheet(null)} title="Rename room">
        <TextInput value={name} onChangeText={setName} placeholder="Room name" placeholderTextColor={s.placeholder.color} maxLength={80} style={s.renameInput} testID="room-rename-input" />
        <PillButton title="Save" compact disabled={!name.trim()} onPress={() => void saveName()} testID="room-rename-save" />
      </Sheet>

      <View style={s.toast} pointerEvents="box-none">
        <Toast text={snack} onHide={() => setSnack('')} />
      </View>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    head: { gap: t.space.sm, paddingBottom: t.space.sm },
    members: { ...t.type.caption, color: t.colors.ink3 },
    loading: { marginTop: t.space.xl },
    earlier: { ...t.type.caption, color: t.colors.ink3, textAlign: 'center', paddingVertical: t.space.sm },
    divider: { ...t.type.captionMedium, color: t.colors.ink2, textAlign: 'center', paddingVertical: t.space.sm },
    composer: { paddingHorizontal: t.space.screen, paddingBottom: t.space.sm, paddingTop: t.space.xs, gap: t.space.xs },
    composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: t.space.xs },
    input: { flex: 1, ...t.type.body, color: t.colors.ink, backgroundColor: t.colors.surface, borderRadius: t.radius.inner, paddingHorizontal: t.space.md, paddingVertical: t.space.sm, maxHeight: 132 },
    placeholder: { color: t.colors.ink3 },
    renameInput: { ...t.type.body, color: t.colors.ink, backgroundColor: t.colors.surface, borderRadius: t.radius.inner, paddingHorizontal: t.space.md, paddingVertical: t.space.sm, marginBottom: t.space.sm },
    toast: { position: 'absolute', left: 0, right: 0, bottom: 96 }
  })