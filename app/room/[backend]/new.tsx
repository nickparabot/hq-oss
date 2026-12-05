/**
 * Create a hosted room (HQ v2 chats spec Part B.2; Q-2, AC-RM6). Route: /room/<backendId>/new.
 *
 * Pick 2 to 6 agents of this backend and a name. The room id is minted on the phone, so a retried
 * Create never makes two rooms (idempotent). Only offered where `groups.capabilities` answers
 * `driver: true` and advertises `groups.create`: without the gate there is no room surface at all.
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { backendStore } from '../../../src/backends'
import type { BackendRecord } from '../../../src/backends/store'
import { listProfiles } from '../../../src/chat/api'
import { liveFor } from '../../../src/chat/runtime'
import { createRoom } from '../../../src/rooms/api'
import { newRoomId } from '../../../src/rooms/ids'
import { configureRooms, roomRpcFor } from '../../../src/rooms/runtime'
import { roomsStore, useRoomsState } from '../../../src/rooms/store'
import { RoomsUnsupported } from '../../../src/rooms/unsupported'
import { Notice } from '../../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../../src/ui/buttons'
import { EmptyState } from '../../../src/ui/lists'
import { Icon } from '../../../src/ui/icon'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'

const MIN_MEMBERS = 2
const MAX_MEMBERS = 6

export default function NewRoomScreen() {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const { backend } = useLocalSearchParams<{ backend: string }>()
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
        <FloatingHeader leading="back" onLeading={() => router.back()} title="New room" />
        <View style={[s.margins, { paddingTop: top }]}>
          <EmptyState title="This backend is no longer paired." testID="new-room-unpaired" />
        </View>
      </View>
    )
  }
  return <NewRoom record={record} />
}

function NewRoom({ record }: { record: BackendRecord }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const rooms = useRoomsState(record.id)
  const [name, setName] = useState('')
  const [profiles, setProfiles] = useState<string[] | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const roomId = useState(() => newRoomId())[0]

  // F2 (t_71144293): the capability alone is not enough — the store keeps the capability on the
  // `unsupported` state, so a flag-off backend would still render this screen and call groups.create.
  // Creating a room requires a READY surface, i.e. the whole conjunction passed at surface entry.
  const capable = rooms.status === 'ready' && rooms.capability !== null && rooms.capability.driver && rooms.capability.methods.includes('groups.create')

  useEffect(() => {
    void roomsStore.load(record)
  }, [record])

  useEffect(() => {
    if (!capable) return
    let live = true
    void listProfiles(liveFor(record).transport)
      .then((rows) => live && setProfiles(rows.map((p) => p.name)))
      .catch(() => live && setProfiles([]))
    return () => {
      live = false
    }
  }, [capable, record])

  const toggle = useCallback((profile: string) => {
    setPicked((cur) => (cur.includes(profile) ? cur.filter((p) => p !== profile) : cur.length >= MAX_MEMBERS ? cur : [...cur, profile]))
  }, [])

  const create = useCallback(async () => {
    const title = name.trim()
    if (!title || picked.length < MIN_MEMBERS || busy) return
    setBusy(true)
    setError('')
    try {
      const members = picked.map((profile) => ({ profile }))
      const room = await createRoom(roomRpcFor(record), record.profile, roomId, title, members)
      await roomsStore.load(record)
      router.replace({ pathname: '/room/[backend]/[room]', params: { backend: record.id, room: room?.roomId ?? roomId } })
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't create the room.")
    } finally {
      setBusy(false)
    }
  }, [busy, name, picked, record, roomId])

  if (rooms.status === 'idle' || rooms.status === 'loading') {
    return (
      <View style={s.screen}>
        <Stack.Screen options={{ headerShown: false }} />
        <FloatingHeader leading="back" onLeading={() => router.back()} title="New room" />
      </View>
    )
  }

  if (!capable) {
    return (
      <View style={s.screen}>
        <Stack.Screen options={{ headerShown: false }} />
        <RoomsUnsupported flag={rooms.flag} header="New room" onBack={() => router.back()} testID="new-room-unsupported" />
      </View>
    )
  }

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <ScrollView contentContainerStyle={[s.margins, { paddingTop: top, paddingBottom: 48 }]} keyboardShouldPersistTaps="handled">
        <Text style={s.label}>Room name</Text>
        <TextInput value={name} onChangeText={setName} placeholder="e.g. Launch planning" placeholderTextColor={s.placeholder.color} maxLength={80} style={s.input} testID="new-room-name" />
        <Text style={s.label}>Agents ({picked.length}/{MAX_MEMBERS})</Text>
        <Text style={s.hint}>Pick {MIN_MEMBERS} to {MAX_MEMBERS}. Removed members take no more turns; added members read recent history.</Text>
        {profiles === null ? (
          <Text style={s.hint}>Loading agents…</Text>
        ) : (
          profiles.map((p) => {
            const on = picked.includes(p)
            return (
              <Pressable
                key={p}
                onPress={() => toggle(p)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={p}
                style={[s.row, on && s.rowOn]}
                testID={`new-room-agent-${p}`}
              >
                <Icon name={on ? 'squareCheck' : 'square'} color={on ? 'waitingInk' : 'ink3'} />
                <Text style={[s.rowLabel, on && s.rowLabelOn]}>{p}</Text>
              </Pressable>
            )
          })
        )}
        {profiles !== null && profiles.length < MIN_MEMBERS ? <Notice>A room needs at least {MIN_MEMBERS} agents of this backend.</Notice> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <PillButton title="Create room" busy={busy} disabled={!name.trim() || picked.length < MIN_MEMBERS} onPress={() => void create()} testID="new-room-create" />
      </ScrollView>
      <FloatingHeader leading="back" onLeading={() => router.back()} title="New room" />
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen, gap: t.space.xs },
    label: { ...t.type.captionMedium, color: t.colors.ink2, marginTop: t.space.md },
    hint: { ...t.type.caption, color: t.colors.ink3 },
    input: { ...t.type.body, color: t.colors.ink, backgroundColor: t.colors.surface, borderRadius: t.radius.inner, paddingHorizontal: t.space.md, paddingVertical: t.space.sm },
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: 44, paddingVertical: t.space.sm, paddingHorizontal: t.space.md, borderRadius: t.radius.inner, backgroundColor: t.colors.surface },
    rowOn: { backgroundColor: t.colors.waitingTint },
    rowLabel: { ...t.type.body, color: t.colors.ink },
    rowLabelOn: { color: t.colors.waitingInk },
    placeholder: { color: t.colors.ink3 }
  })