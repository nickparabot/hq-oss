/**
 * Home (PRD v1.3 §4; redesign README §5, mockups 01 and 07; slice D2): the first tab. It merges
 * the Inbox and Chats tabs and takes over the More tab's entry point (the backends sheet).
 *
 *   FloatingHeader   backend capsule (status, name -> backends sheet) · Search · New chat
 *   Greeting         "N things need you · M agents working", then today's high-risk count (AC-23a)
 *   Pinned agents    one face per profile with its live state; tap opens its Bot Chat (AC-10)
 *   Needs you        the Inbox v1 behaviour, unchanged (AC-21, 22, 23a, 27, 28, 41, 42, 57, 82)
 *   Chats            all agents, newest first, agent filter, archive with Undo, Bot Chat pin (AC-20)
 *                    D8 (HQ v2 chats spec Part A): Bot Chat pin, pinned rows, the Automations
 *                    row, then Conversations; search shows both kinds in two labelled groups.
 *                    Long-press a face for its sheet. Needs you and the faces are never filtered.
 *                    D9 (spec Part C): the Projects strip between the pinned rows and the
 *                    Automations row, a project tag on filed Conversations, "Move to project…" on
 *                    a row's long-press, and a "Projects" group above the search results. Needs
 *                    you is never filtered by project (C-3, AC-P14).
 *
 * Behaviour is frozen (D2 is a re-skin and an IA merge): the rules live in src/home/use-needs-you.ts
 * and src/home/use-home-chats.ts, moved from the old tabs. Empty, offline, stale and error are
 * separate states (PRD 19). Request rows render only on a secure window (SecureSurface, AC-82).
 * AC-14: a backend outside the supported Hermes range gets no chat surface (no roster, no chats,
 * New chat off); its Needs you still works.
 */
import { router } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'

import { backendName, hostOf, selection } from '../../src/backends'
import type { BackendRecord } from '../../src/backends/store'
import { answerable } from '../../src/chat/requests'
import { liveFor, useLinkStatus, type Live } from '../../src/chat/runtime'
import { ageText, SOURCE_LABEL, remoteLabel, type InboxEntry, type InboxItem } from '../../src/decisions/inbox'
import { snoozeHour, snoozeMorning } from '../../src/decisions/local'
import { OFFLINE_DECISION, snooze } from '../../src/decisions/store'
import { ago } from '../../src/backends/registry'
import { AutomationsRow, ChatRow, ChatsHeader, ChatsSkeleton, Greeting, GroupLabel, NeedsYouHeader, NeedsYouSummary, OfferRow, OffersGroupRow, PinnedAgents, SearchField, ShowAllRow } from '../../src/home/home-view'
import { automationsByProfile, classify, homeLayout, untitled, type AutomationsSummary, type ListedSession } from '../../src/home/automations'
import { useChatMarks } from '../../src/home/chat-marks'
import type { ProfileSummary } from '../../src/chat/api'
import { NEEDS_YOU_CAP, useNeedsYouFold } from '../../src/home/needs-you-fold'
import { agoText, type HomeSession } from '../../src/home/model'
import { useHomeChats, type Snack } from '../../src/home/use-home-chats'
import { useNeedsYou, type NeedsYouModel } from '../../src/home/use-needs-you'
import { ProfilePicker } from '../../src/home/profile-picker'
import { roomMatches, roomRows, type RoomHomeRow } from '../../src/rooms/model'
import { configureRooms, watchRoomsGate } from '../../src/rooms/runtime'
import { roomsStore, useRoomsState } from '../../src/rooms/store'
import { RoomRow } from '../../src/rooms/view'
import { memberIndex, projectsStore, rowKey, searchProjects, stripChips, useProjectsState, type Project } from '../../src/projects'
import { ProjectMark, ProjectsStrip, ProjectTagMark, useProjectSheets } from '../../src/projects/project-view'
import { pushTransport } from '../../src/platform/push'
import { askPermission, dismissPrompt } from '../../src/push/runtime'
import { Notice } from '../../src/ui'
import { evidenceLine, parseOffer, type Offer } from '../../src/offers/offer'
import { BackendCapsule, BackendDot, useSelectedBackend } from '../../src/ui/backend-switcher'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../src/ui/buttons'
import { CompatMessage, useBackendCompat } from '../../src/ui/compat-gate'
import { DESKTOP_ONLY, StateLine } from '../../src/ui/decision'
import { DecisionAction, DecisionActions, DecisionCard } from '../../src/ui/decision-card'
import { EmptyState, ListRow } from '../../src/ui/lists'
import { useNavCapsuleInset } from '../../src/ui/nav-capsule'
import { NotifyCard } from '../../src/ui/notify-card'
import { SecureSurface } from '../../src/ui/secure-surface'
import { Sheet, SheetRow } from '../../src/ui/sheet'
import { space, useThemedStyles, type Theme } from '../../src/ui/theme'
import { Toast } from '../../src/ui/toast'

export default function HomeTab() {
  const s = useThemedStyles(styles)
  const { all, usable, record } = useSelectedBackend()
  const top = useFloatingHeaderInset()
  if (record === undefined) return <View style={s.screen} />
  if (!record) {
    return (
      <View style={[s.screen, s.margins, { paddingTop: top }]}>
        <FloatingHeader title="Home" />
        <EmptyState icon="inbox" title="No backend paired" body="Pair a backend to see what needs you." action="Pair a backend" onAction={() => router.push('/pair')} testID="home-unpaired" />
      </View>
    )
  }
  return <Home key={record.id} record={record} all={all} usable={usable} live={liveFor(record)} />
}

function Home({ record, all, usable, live }: { record: BackendRecord; all: BackendRecord[]; usable: BackendRecord[]; live: Live }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useNavCapsuleInset()
  const link = useLinkStatus(live.conn)
  const compat = useBackendCompat(record)
  const chatOff = compat.state === 'done' && !compat.compat.ok
  const [snack, setSnack] = useState<Snack>({ text: '' })
  const toast = useCallback((text: string) => setSnack({ text }), [])
  const needs = useNeedsYou(record, all, live, toast)
  const chats = useHomeChats(record, live, setSnack)
  const [refreshing, setRefreshing] = useState(false)
  const [searching, setSearching] = useState(false)
  const [snoozing, setSnoozing] = useState<InboxItem | null>(null)
  const [actionsFor, setActionsFor] = useState<(HomeSession & { pinned?: boolean }) | null>(null)
  const [picker, setPicker] = useState<'new' | 'filter' | null>(null)
  const [agentFor, setAgentFor] = useState<ProfileSummary | null>(null)
  const listRef = useRef<FlatList<HomeItem>>(null)
  const chatsY = useRef(0)
  const marks = useChatMarks(record.id)
  // D9: projects of this backend (cached copy first, then GET projects; hidden when unsupported).
  const projects = useProjectsState(record.id)
  const projectsOn = projects.status === 'ready' && !chatOff
  const sheets = useProjectSheets(record, (text, undo) => setSnack(undo ? { text, action: 'Undo', onAction: () => (setSnack({ text: '' }), undo()) } : { text }))
  useEffect(() => {
    if (!chatOff) void projectsStore.load(record)
  }, [record, chatOff])
  const filed = useMemo(() => memberIndex(projects.list), [projects.list])
  const chips = useMemo(
    () => (projectsOn ? stripChips(projects.list, chats.everySession ?? chats.sessions ?? [], chats.status, chats.filter) : []),
    [projectsOn, projects.list, chats.everySession, chats.sessions, chats.status, chats.filter]
  )
  const projectHits = useMemo(() => (projectsOn ? searchProjects(projects.list, chats.query) : []), [projectsOn, projects.list, chats.query])
  const openProject = (p: Project) => router.push({ pathname: '/project/[backend]/[id]', params: { backend: record.id, id: p.id } })

  // D8: where each row is listed (chat-kind.ts decides the kind; automations.ts the layout).
  const botChatIds = useMemo(() => new Set((chats.profiles ?? []).flatMap((x) => (x.botChat ? [x.botChat.id] : []))), [chats.profiles])
  const ctx = useMemo(() => ({ botChatIds, continued: new Set(marks.continued) }), [botChatIds, marks.continued])
  const rows = useMemo(() => classify(chats.sessions ?? [], ctx, marks.pins), [chats.sessions, ctx, marks.pins])
  const layout = useMemo(() => homeLayout({ rows, status: chats.status, query: chats.query, nowMs: needs.now }), [rows, chats.status, chats.query, needs.now])
  const perAgent = useMemo(() => automationsByProfile(classify(chats.everySession ?? chats.sessions ?? [], ctx, marks.pins)), [chats.everySession, chats.sessions, ctx, marks.pins])
  // B2 rooms (spec Part B.2; AC-RM1): a room is a Conversation. The whole surface is absent until
  // `groups.capabilities` answers `driver: true` and advertises the read methods (gate.ts).
  const rooms = useRoomsState(record.id)
  const roomsOn = rooms.status === 'ready' && !chatOff
  useEffect(() => {
    configureRooms()
    // F3 (t_71144293): on resume (`AppState === 'active'`) only the registry is refreshed, so the
    // store follows this backend's flag and re-runs `load` when it changes — a kill switch now
    // reaches an open screen, and a flag that arrives after the first load can turn rooms on.
    const stopWatching = watchRoomsGate(record)
    if (!chatOff) void roomsStore.load(record)
    return stopWatching
  }, [record, chatOff])
  const roomItems = useMemo(() => {
    if (!roomsOn) return [] as { t: 'room'; key: string; row: RoomHomeRow }[]
    return roomRows(rooms.rooms)
      .filter((r) => roomMatches(r, chats.query))
      .map((r) => ({ t: 'room' as const, key: `room-${r.roomId}`, row: r }))
  }, [roomsOn, rooms.rooms, chats.query])
  const items = useMemo(() => mergeRooms(homeItems(layout, chips.length > 0, projectHits), roomItems), [layout, chips.length, projectHits, roomItems])
  // D8.1: the pinned Bot Chat row shows its last message and time (from the loaded session lists);
  // "Say hello" only when that chat has no messages yet.
  const botId = chats.pinOwner?.botChat?.id
  const botLast = useMemo(() => {
    const row = botId ? (chats.everySession ?? chats.sessions ?? []).find((x) => x.id === botId) : undefined
    return row && (row.preview || row.messageCount > 0) ? row : null
  }, [botId, chats.everySession, chats.sessions])
  const openAutomations = (profile: string) => router.push({ pathname: '/automations/[backend]', params: { backend: record.id, profile } })

  const connected = link.state === 'open'
  const canChat = connected && !!chats.profiles && !chatOff

  const refresh = () => {
    setRefreshing(true)
    void Promise.allSettled([needs.refresh(), chatOff ? Promise.resolve() : chats.load(), chatOff ? Promise.resolve() : projectsStore.load(record), chatOff ? Promise.resolve() : roomsStore.load(record)]).finally(() => setRefreshing(false))
  }
  const closeSearch = () => {
    setSearching(false)
    chats.setQuery('')
  }

  const header = (
    <FloatingHeader
      start={<BackendCapsule record={record} all={all} link={link.state} />}
      actions={[
        searching
          ? { icon: 'close', accessibilityLabel: 'Close search', onPress: closeSearch, testID: 'home-search-close' }
          : { icon: 'search', accessibilityLabel: 'Search chats', onPress: () => setSearching(true), testID: 'home-search' },
        ...(roomsOn
          ? [{ icon: 'plus' as const, accessibilityLabel: 'New room', onPress: () => router.push({ pathname: '/room/[backend]/new', params: { backend: record.id } }), testID: 'home-new-room' }]
          : []),
        {
          icon: 'newChat',
          accessibilityLabel: 'New chat',
          onPress: () => (canChat ? setPicker('new') : setSnack({ text: chatOff ? 'Chat is off on this backend until it is updated.' : 'Not connected yet. Try again in a moment.' })),
          testID: 'home-new-chat'
        }
      ]}
    />
  )

  const listHeader = searching ? (
    <SearchField value={chats.query} onChange={chats.setQuery} />
  ) : (
    <View>
      {/* No operator name: the connector reports none today, so the greeting stays "Good morning"
          rather than guessing one (D2.1). Greeting takes `name` once a backend supplies it. */}
      <Greeting now={new Date(needs.now)} needs={needs.count} working={chatOff ? 0 : chats.working} approvalsToday={needs.today} />
      {chatOff ? null : (
        <PinnedAgents
          agents={
            chats.profiles?.map((x) => ({
              profile: x.name,
              label: chats.labelOf(x),
              state: chats.activity.get(x.name) ?? 'idle',
              waiting: chats.waiting.get(x.name) ?? 0,
              onPress: () => chats.openAgent(x),
              onMore: () => setAgentFor(x)
            })) ?? null
          }
        />
      )}
      <NeedsYou model={needs} record={record} all={all} live={live} onSnooze={setSnoozing} />
      {roomsOn && rooms.needs.length ? (
        <View style={s.stateBlock} testID="home-rooms-needs">
          {rooms.needs.slice(0, 3).map((n) => (
            <ListRow
              key={n.key}
              title={n.question}
              meta={n.tier}
              onPress={() => router.push({ pathname: '/room/[backend]/[room]', params: { backend: record.id, room: n.roomId } })}
              accessibilityLabel={`${n.question}, ${n.tier === 'T1' ? 'needs an approval' : 'open the room'}`}
              testID={`home-room-need-${n.key}`}
            />
          ))}
        </View>
      ) : null}
      <View onLayout={(e) => (chatsY.current = e.nativeEvent.layout.y)}>
        <ChatsHeader
          filterLabel={chats.current ? chats.labelOf(chats.current) : 'All agents'}
          onFilter={chats.profiles && chats.profiles.length > 1 && !chatOff ? () => setPicker('filter') : undefined}
        />
      </View>
      {compat.state === 'done' && compat.compat.ok && compat.compat.warning ? <CompatMessage compat={compat.compat} /> : null}
      {!chatOff && chats.pinOwner?.botChat && chats.sessions ? (
        <ChatRow
          profile={chats.pinOwner.name}
          title={chats.pinOwner.botChat.title}
          preview={botLast ? botLast.preview : 'Say hello'}
          right={botLast ? agoText(botLast.lastActive, needs.now) : ''}
          onPress={() => chats.pinOwner?.botChat && chats.open(chats.pinOwner.botChat.id, chats.pinOwner.name)}
          pinned
          testID="chat-pinned"
        />
      ) : null}
    </View>
  )

  const listEmpty = chatOff ? (
    <ChatOff record={record} usable={usable} />
  ) : chats.error && !chats.sessions ? (
    <View style={s.stateBlock}>
      <Notice tone="error">
        Couldn&apos;t reach {backendName(record)}: {chats.error}
      </Notice>
      <PillButton title="Retry" kind="secondary" compact inline onPress={() => void chats.load()} />
    </View>
  ) : chats.sessions === null ? (
    <ChatsSkeleton />
  ) : chats.query ? (
    <Text style={s.noMatch}>No chats match “{chats.query}”.</Text>
  ) : (
    <EmptyState title={chats.current ? `No chats with ${chats.current.displayName} yet.` : 'No chats yet.'} body="Start one with New chat, at the top." testID="chats-empty" />
  )

  return (
    <View style={s.screen}>
      <FlatList
        ref={listRef}
        data={chatOff || chats.sessions === null ? [] : items}
        keyExtractor={(x) => x.key}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[s.margins, { paddingTop: top, paddingBottom: bottom }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} progressViewOffset={top} />}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        renderItem={({ item }) => {
          if (item.t === 'label') return <GroupLabel title={item.title} count={item.count} />
          if (item.t === 'strip') return <ProjectsStrip chips={chips} onOpen={openProject} onAll={sheets.openAll} />
          if (item.t === 'project') {
            const p = item.project
            return (
              <ListRow
                title={p.name}
                leading={<ProjectMark project={p} size={32} />}
                meta={`${p.memberCount} ${p.memberCount === 1 ? 'chat' : 'chats'}`}
                onPress={() => openProject(p)}
                accessibilityLabel={`${p.name} project, ${p.memberCount} ${p.memberCount === 1 ? 'chat' : 'chats'}`}
                testID={`search-project-${p.id}`}
              />
            )
          }
          if (item.t === 'auto') return <AutomationsRow summary={item.summary} age={item.summary.latest ? agoText(item.summary.latest.lastActive, needs.now) : ''} onPress={() => openAutomations(chats.filter)} />
          if (item.t === 'room') {
            const r = item.row
            return (
              <RoomRow
                row={r}
                waiting={roomsStore.waiting(record.id, r.roomId)}
                now={needs.now}
                onPress={() => router.push({ pathname: '/room/[backend]/[room]', params: { backend: record.id, room: r.roomId } })}
                testID={`room-${r.roomId}`}
              />
            )
          }
          const row = item.row
          const st = chats.status.get(row.id)
          const live2 = st === 'waiting' ? 'waiting' : st && st !== 'idle' ? 'working' : null
          // AC-P13: a Conversation in an active project carries its tag; position is unchanged.
          const inProject = projectsOn && row.kind === 'conversation' ? filed.get(rowKey(row)) : undefined
          return (
            <ChatRow
              profile={row.profile}
              title={row.title || (row.kind === 'automation' ? untitled(row.label) : 'Untitled')}
              preview={row.preview}
              right={agoText(row.lastActive)}
              live={live2}
              label={row.label}
              pinned={row.pinned}
              onPress={() => chats.open(row.id, row.profile)}
              onLong={() => setActionsFor(row)}
              tag={inProject ? <ProjectTagMark project={inProject} /> : undefined}
              tagLabel={inProject?.name}
              testID={`chat-${row.id}`}
            />
          )
        }}
        testID="home-list"
      />
      {header}

      <Sheet visible={!!snoozing} onClose={() => setSnoozing(null)} title="Snooze on this phone">
        <SheetRow
          label="For 1 hour"
          onPress={() => {
            const it = snoozing
            setSnoozing(null)
            if (it) void snooze(it.key, it.version, snoozeHour(Date.now())).then(() => toast('Snoozed for 1 hour.'))
          }}
        />
        <SheetRow
          label="Until 08:00"
          onPress={() => {
            const it = snoozing
            setSnoozing(null)
            if (it) void snooze(it.key, it.version, snoozeMorning(Date.now())).then(() => toast('Snoozed until 08:00.'))
          }}
        />
        <Text style={s.sheetNote}>It comes back sooner if the item changes. The agent keeps waiting; approvals still expire on the backend.</Text>
      </Sheet>

      <Sheet visible={!!actionsFor} onClose={() => setActionsFor(null)} title={actionsFor?.title || 'Chat'}>
        <SheetRow label="Open" onPress={() => actionsFor && (setActionsFor(null), chats.open(actionsFor.id, actionsFor.profile))} />
        <SheetRow
          label={actionsFor?.pinned ? 'Unpin' : 'Pin'}
          detail={actionsFor?.pinned ? undefined : 'Keep it at the top of Chats on this phone.'}
          onPress={() => {
            const it = actionsFor
            setActionsFor(null)
            if (it) void chats.togglePin(it, !!it.pinned)
          }}
        />
        {projectsOn && actionsFor && !botChatIds.has(actionsFor.id) ? (
          <SheetRow
            label="Move to project…"
            onPress={() => {
              const it = actionsFor
              setActionsFor(null)
              if (it) sheets.openMove(it)
            }}
          />
        ) : null}
        <SheetRow
          label="Archive"
          detail="Hide from the list. Messages are kept."
          danger
          onPress={() => {
            const it = actionsFor
            setActionsFor(null)
            if (it) void chats.archive(it)
          }}
        />
      </Sheet>

      {/* D8 (C-6, AC-C16): long-press a face. */}
      <Sheet visible={!!agentFor} onClose={() => setAgentFor(null)} title={agentFor ? chats.labelOf(agentFor) : ''}>
        <SheetRow
          label="Bot Chat"
          onPress={() => {
            const a = agentFor
            setAgentFor(null)
            if (a) chats.openAgent(a)
          }}
        />
        <SheetRow
          label={`${agentFor?.displayName ?? ''}'s chats`}
          detail="Shows only this agent's chats here"
          onPress={() => {
            const a = agentFor
            setAgentFor(null)
            if (!a) return
            chats.setFilter(a.name)
            listRef.current?.scrollToOffset({ offset: chatsY.current, animated: true })
          }}
        />
        {(() => {
          const n = agentFor ? (perAgent.get(agentFor.name) ?? 0) : 0
          return (
            <SheetRow
              label={`${agentFor?.displayName ?? ''}'s automations (${n || 'none'})`}
              disabled={n === 0}
              onPress={() => {
                const a = agentFor
                setAgentFor(null)
                if (a) openAutomations(a.name)
              }}
            />
          )
        })()}
      </Sheet>

      <ProfilePicker
        chats={chats}
        mode={picker}
        onClose={() => setPicker(null)}
        extra={projectsOn && !record.profile ? { label: 'New project…', onPress: () => sheets.openNew((p) => setSnack({ text: `Made ${p.name}.` })) } : undefined}
      />
      {sheets.element}

      {/* The toast floats above the nav capsule, not under it. */}
      <View style={[s.toastZone, { bottom: bottom - space.screen }]} pointerEvents="box-none">
        <Toast text={snack.text} action={snack.action} onAction={snack.onAction} onHide={() => setSnack({ text: '' })} ms={snack.action ? 6000 : 4000} />
      </View>
    </View>
  )
}

/**
 * One entry of Home's chat list (D8): a chat row, the Automations row, or a search group label.
 * D9: the Projects strip, and a project in the search results.
 */
type HomeItem =
  | { t: 'row'; key: string; row: ListedSession }
  | { t: 'room'; key: string; row: RoomHomeRow }
  | { t: 'auto'; key: string; summary: AutomationsSummary }
  | { t: 'label'; key: string; title: string; count: number }
  | { t: 'strip'; key: string }
  | { t: 'project'; key: string; project: Project }

/**
 * AC-C2 order: pinned rows, the Automations row, Conversations. With a query, two labelled groups
 * (AC-C15). D9: the strip sits between the pins and the Automations row (P-6, AC-P12), and a
 * "Projects" group comes above the chat groups (AC-P21).
 */
function homeItems(layout: ReturnType<typeof homeLayout>, strip = false, projectHits: readonly Project[] = []): HomeItem[] {
  const row = (r: ListedSession): HomeItem => ({ t: 'row', key: r.id, row: r })
  if (layout.search) {
    const { conversations, automations } = layout.search
    return [
      ...(projectHits.length ? [{ t: 'label' as const, key: 'label-projects', title: 'Projects', count: projectHits.length }, ...projectHits.map((p) => ({ t: 'project' as const, key: `project-${p.id}`, project: p }))] : []),
      ...(conversations.length ? [{ t: 'label' as const, key: 'label-conversations', title: 'Conversations', count: conversations.length }, ...conversations.map(row)] : []),
      ...(automations.length ? [{ t: 'label' as const, key: 'label-automations', title: 'Automations', count: automations.length }, ...automations.map(row)] : [])
    ]
  }
  return [
    ...layout.pinned.map(row),
    ...(strip ? [{ t: 'strip' as const, key: 'projects-strip' }] : []),
    ...(layout.automations ? [{ t: 'auto' as const, key: 'automations', summary: layout.automations }] : []),
    ...layout.conversations.map(row)
  ]
}

/**
 * B2 rooms sit among Conversations (AC-RM1): sorted with them by their own last activity, never
 * above the pinned rows, the Projects strip or the Automations row. In search results they join
 * the Conversations group.
 */
function mergeRooms(base: HomeItem[], rooms: readonly { t: 'room'; key: string; row: RoomHomeRow }[]): HomeItem[] {
  if (!rooms.length) return base
  const labelIdx = base.findIndex((x) => x.t === 'label' && x.key === 'label-conversations')
  const start = labelIdx >= 0 ? labelIdx + 1 : base.findIndex((x) => x.t === 'row')
  if (start < 0) return [...base, ...rooms]
  let end = base.length
  for (let i = start; i < base.length; i += 1) {
    if (base[i].t !== 'row') {
      end = i
      break
    }
  }
  const conv = base
    .slice(start, end)
    .flatMap((x) => (x.t === 'row' ? [{ at: x.row.lastActive, item: x as HomeItem }] : []))
  const merged = [...conv, ...rooms.map((r) => ({ at: r.row.lastActive, item: r as HomeItem }))]
    .sort((a, b) => b.at - a.at)
    .map((x) => x.item)
  return [...base.slice(0, start), ...merged, ...base.slice(end)]
}

/** AC-14 inside Home: why chat is off, with the way out. Needs you above it keeps working. */
function ChatOff({ record, usable }: { record: BackendRecord; usable: BackendRecord[] }) {
  const s = useThemedStyles(styles)
  const compat = useBackendCompat(record)
  if (compat.state !== 'done' || compat.compat.ok) return null
  const host = hostOf(record.origin)
  return (
    <View style={s.stateBlock} testID="chat-off">
      <Notice tone="error">{compat.compat.message}</Notice>
      <Notice>Chat with {host} is off until it is updated. Other paired backends still work.</Notice>
      <PillButton title={`About ${host}`} kind="secondary" compact onPress={() => router.push({ pathname: '/backend/[id]', params: { id: record.id } })} />
      {usable
        .filter((b) => b.id !== record.id)
        .map((b) => (
          <PillButton key={b.id} title={`Switch to ${hostOf(b.origin)}`} kind="secondary" compact onPress={() => selection.set(b.id)} />
        ))}
    </View>
  )
}

/** Needs you: the Inbox, restyled. Every rule is in useNeedsYou; the actions follow AC-22. */
function NeedsYou({ model: m, record, all, live, onSnooze }: { model: NeedsYouModel; record: BackendRecord; all: BackendRecord[]; live: Live; onSnooze: (it: InboxItem) => void }) {
  const s = useThemedStyles(styles)
  const backendLabel = backendName(record)
  const link = useLinkStatus(live.conn)
  // Offers above three collapse to one row (AC-OF-3); a tap expands. Purely a view choice.
  const [offersOpen, setOffersOpen] = useState(false)

  const offerOf = (e: InboxEntry): Offer | null => (e.type === 'local' ? (e.item.offerPayload ?? null) : parseOffer(e.item.offer))
  const offerEntries = m.combined.offers
  const offersCollapsed = offerEntries.length > 3 && !offersOpen
  const openOfferEntry = (e: InboxEntry) => {
    if (e.type === 'local') return m.openOffer(e.item)
    router.push({ pathname: '/decision/[backend]/[key]', params: { backend: e.backendId, key: `offer:${(offerOf(e) ?? { id: '' }).id}` } })
  }

  const entry = (e: InboxEntry): ReactNode => {
    if (e.type === 'local') return localCard(e.item)
    const b = m.byId.get(e.backendId)
    if (!b) return null
    const it = e.item
    const label = remoteLabel(it)
    const other = backendName(b)
    const question = it.kind === 'needs_input' ? it.title || 'A card needs your answer' : it.tier === 'T1' ? `${label} waiting` : 'A question is waiting'
    return (
      <DecisionCard
        key={e.key}
        highRisk={it.tier === 'T1'}
        profile={it.profile || undefined}
        leading={<BackendDot record={b} all={all} size={10} />}
        source={`${label} · ${other}`}
        title={question}
        meta={it.profile ? `@${it.profile}` : undefined}
        age={ageText(it.at, m.now)}
        testID={`inbox-remote-${it.itemRef}`}
      >
        <DecisionActions>
          <DecisionAction label={it.tier === 'T1' ? 'Review' : 'Open'} hint={`Switches to ${other}`} primary onPress={() => m.openRemote(e.backendId, e)} />
        </DecisionActions>
      </DecisionCard>
    )
  }

  const localCard = (item: InboxItem): ReactNode => {
    const r = item.request
    const body = (
      <DecisionCard
        key={item.key}
        highRisk={item.tier === 'T1'}
        profile={item.kanban?.assignee || undefined}
        source={`${SOURCE_LABEL[item.source]} · ${backendLabel}`}
        title={item.question}
        meta={item.context || undefined}
        age={ageText(item.at, m.now)}
        onMore={() => onSnooze(item)}
        testID={`inbox-${item.key}`}
      >
        {r ? <StateLine req={r} /> : null}
        {r?.tier === 'RO' ? <Text style={s.cardNote}>{DESKTOP_ONLY}</Text> : null}
        {item.kanban && m.d.kanbanFailed[item.key] ? <Text style={s.cardError}>Not delivered. Open it to retry.</Text> : null}
        <DecisionActions>
          {r?.tier === 'T1' ? (
            <>
              <DecisionAction label="Deny" danger disabled={!answerable(r)} onPress={() => void m.deny(r)} />
              <DecisionAction label="Review" primary disabled={r.state === 'sending'} onPress={() => m.open(item)} />
            </>
          ) : r?.tier === 'RO' ? (
            <DecisionAction label={r.kind === 'sudo' ? 'Deny' : 'Cancel request'} danger disabled={!answerable(r)} onPress={() => void m.deny(r)} />
          ) : (
            <>
              <DecisionAction label={item.recommended ? 'Other options' : item.kanban ? 'Answer and unblock' : 'Answer'} primary={!item.recommended} onPress={() => m.open(item)} />
              {item.recommended ? (
                <DecisionAction
                  label={item.recommended}
                  primary
                  hint="Recommended"
                  disabled={r ? !answerable(r) : !!m.d.kanbanFailed[item.key]}
                  onPress={() => (r ? void m.quick(r, item.recommended as string) : void m.quickKanban(item))}
                />
              ) : null}
            </>
          )}
        </DecisionActions>
      </DecisionCard>
    )
    // AC-82: request rows (approval / clarify / sudo / secret) only render on a secure window.
    return r ? (
      <SecureSurface key={item.key} pending={null} compact>
        {body}
      </SecureSurface>
    ) : (
      body
    )
  }

  const empty = m.combined.high.length === 0 && m.combined.other.length === 0
  // D7c: the fold (this phone only; nothing is snoozed or hidden on a backend, counts unchanged).
  const cards = m.combined.high.length + m.combined.other.length
  const fold = useNeedsYouFold(
    record.id,
    m.combined.high.map((e) => e.key),
    cards
  )
  const foldable = cards > 0
  const folded = foldable && fold.folded
  const shownHigh = folded ? [] : m.combined.high.slice(0, fold.limit)
  const shownOther = folded ? [] : m.combined.other.slice(0, Math.max(0, fold.limit - shownHigh.length))
  const waitingFaces = [...m.combined.high, ...m.combined.other].map((e) => (e.type === 'local' ? (e.item.kanban?.assignee ?? '') : (e.item.profile ?? '')))
  return (
    <View testID="needs-you">
      <NeedsYouHeader open={m.count} expanded={foldable ? !folded : undefined} onToggle={foldable ? fold.toggle : undefined} />
      <View style={s.stack}>
        {m.notice ? (
          <Pressable onPress={m.dismissNotice} accessibilityRole="button" accessibilityLabel={`${m.notice} Dismiss`} testID="inbox-notice">
            <Notice>{m.notice}</Notice>
          </Pressable>
        ) : null}
        {m.card ? <NotifyCard mode={m.card} onAsk={() => void askPermission()} onSettings={() => void pushTransport.openChannelSettings()} onLater={() => void dismissPrompt()} /> : null}
        {link.state === 'revoked' || link.state === 'unauthorized' ? <Notice tone="error">This backend no longer accepts this phone. Pair it again.</Notice> : null}
        {folded ? <NeedsYouSummary waiting={m.count} high={m.combined.high.length} profiles={waitingFaces} onPress={fold.toggle} /> : null}
        {shownHigh.length ? <GroupLabel title="High risk" count={m.combined.high.length} /> : null}
        {shownHigh.map(entry)}
        {shownOther.length ? <GroupLabel title="Questions and requests" count={m.combined.other.length} /> : null}
        {shownOther.map(entry)}
        {/* Offers: the third group (spec O-1), never in the badge or the T1 count. */}
        {offerEntries.length > 0 && !folded ? (
          offersCollapsed ? (
            <OffersGroupRow count={offerEntries.length} subtitle={(offerOf(offerEntries[0]) ?? null)?.ask ?? ''} onPress={() => setOffersOpen(true)} />
          ) : (
            <>
              <GroupLabel title="Offers" count={offerEntries.length} />
              {offerEntries.map((e) => {
                const o = offerOf(e)
                if (!o) return null
                return (
                  <OfferRow
                    key={e.key}
                    profile={o.profile}
                    ask={o.ask}
                    why={o.why}
                    evidence={evidenceLine(o)}
                    snoozed={o.state === 'snoozed'}
                    onAccept={() => openOfferEntry(e)}
                    onOpen={() => openOfferEntry(e)}
                    testID={`offer-${o.id}`}
                  />
                )
              })}
            </>
          )
        ) : null}
        {!folded && cards > NEEDS_YOU_CAP ? <ShowAllRow total={cards} all={fold.showAll} onPress={() => fold.setShowAll(!fold.showAll)} /> : null}
        {empty ? (
          <EmptyState
            title={m.elsewhere.length ? `Nothing waiting on ${backendLabel}.` : 'Nothing needs you right now.'}
            body={`Approvals, questions and blocked Kanban cards from ${m.activeCount > 1 ? 'your backends' : backendLabel} show up here.`}
            testID="needs-you-empty"
          />
        ) : null}
        {m.d.kanbanStaleAt !== null && m.d.backendId === record.id ? (
          <View testID="inbox-stale">
            <Notice>
              Offline. Showing {backendLabel} as of {ago(m.d.kanbanStaleAt, m.now)}. {OFFLINE_DECISION}
            </Notice>
          </View>
        ) : null}
        {m.d.kanbanError ? <Notice>{m.d.kanbanError}</Notice> : null}
        {m.unreachable.map((b) => (
          <Notice key={`unreachable-${b.id}`}>
            {m.remotes[b.id]?.staleAt ? `Offline. ${backendName(b)} as of ${ago(m.remotes[b.id]?.staleAt ?? m.now, m.now)}. ${OFFLINE_DECISION}` : `Couldn't reach ${backendName(b)}. Pull to retry.`}
          </Notice>
        ))}
        {m.elsewhere.length && !folded ? <GroupLabel title="On other backends" count={m.elsewhere.length} /> : null}
        {(folded ? [] : m.elsewhere).map((b) => (
          <ListRow
            key={b.id}
            title={`${m.reg.get(b.id)?.waiting} waiting on ${backendName(b)}`}
            leading={<BackendDot record={b} all={all} />}
            meta="Switch"
            onPress={() => selection.set(b.id)}
            accessibilityLabel={`${m.reg.get(b.id)?.waiting} waiting on ${backendName(b)}. Switch to it`}
            testID={`elsewhere-${b.id}`}
          />
        ))}
        {m.view.snoozed ? <Text style={s.snoozed}>{m.view.snoozed} snoozed on this phone</Text> : null}
      </View>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    stack: { gap: t.space.sm },
    stateBlock: { gap: t.space.sm, paddingTop: t.space.xs },
    noMatch: { ...t.type.callout, color: t.colors.ink2, paddingVertical: t.space.lg },
    cardNote: { ...t.type.callout, color: t.colors.ink },
    cardError: { ...t.type.callout, color: t.colors.risk },
    snoozed: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center' },
    sheetNote: { ...t.type.caption, color: t.colors.ink2, paddingVertical: t.space.xs },
    toastZone: { position: 'absolute', left: 0, right: 0, height: 0 }
  })
