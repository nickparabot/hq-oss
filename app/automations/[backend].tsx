/**
 * Automations (HQ v2 chats spec A.5, slice D8; prompt 10). Route: /automations/<backendId>?profile=.
 * A push screen from Home's Automations row or a face's sheet: system back returns to Home where it
 * was (AC-C6, AC-76).
 *
 *   (<)            Automations             ( All agents v )   <- its own agent filter (opens with Home's)
 *   (All 27) (Webhook 20) (Cron 7) ->                         <- kind filter chips, scrolling (D8.1)
 *   (face) A6 push notifications progress            3 h ago
 *          [Webhook] Nick                           (Waiting)  <- source chip, amber pill (D8.1)
 *   ...                                                        <- pinned first, then newest
 *             ( Show older (41) )                              <- older loaded rows, in place
 *
 * Only where rows are listed changes here. Opening a row is the normal chat; Needs you, the faces
 * and push count these sessions exactly as before (C-3). Skeleton, empty, error (with Retry, never
 * shown as empty) and offline-stale are separate states (AC-C9).
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { FlatList, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { backendName, backendStore } from '../../src/backends'
import { ago } from '../../src/backends/registry'
import type { BackendRecord } from '../../src/backends/store'
import { liveFor, useLinkStatus, type Live } from '../../src/chat/runtime'
import { automationsView, classify, untitled, type ListedSession, type SegmentKey } from '../../src/home/automations'
import { useChatMarks } from '../../src/home/chat-marks'
import { ChatRow, ChatsSkeleton, FilterPill } from '../../src/home/home-view'
import { agoText, type HomeSession } from '../../src/home/model'
import { ProfilePicker } from '../../src/home/profile-picker'
import { useHomeChats, type Snack } from '../../src/home/use-home-chats'
import { memberKey, PROJECT_ID, projectsStore, rowKey, useProjectsState } from '../../src/projects'
import { useProjectSheets } from '../../src/projects/project-view'
import { Notice, useNow } from '../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../src/ui/buttons'
import { ChipTabs, EmptyState } from '../../src/ui/lists'
import { Sheet, SheetRow } from '../../src/ui/sheet'
import { space, useThemedStyles, type Theme } from '../../src/ui/theme'
import { Toast } from '../../src/ui/toast'

export default function AutomationsScreen() {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const { backend, profile, project } = useLocalSearchParams<{ backend: string; profile?: string; project?: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  useEffect(() => {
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
        <FloatingHeader leading="back" onLeading={() => router.back()} title="Automations" />
        <View style={[s.margins, { paddingTop: top }]}>
          <EmptyState title="This backend is no longer paired." testID="automations-unpaired" />
        </View>
      </View>
    )
  }
  return <Automations record={record} live={liveFor(record)} initialFilter={typeof profile === 'string' ? profile : ''} projectId={typeof project === 'string' && PROJECT_ID.test(project) ? project : undefined} />
}

export function Automations({ record, live, initialFilter, projectId }: { record: BackendRecord; live: Live; initialFilter: string; projectId?: string }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const link = useLinkStatus(live.conn)
  const [snack, setSnack] = useState<Snack>({ text: '' })
  const chats = useHomeChats(record, live, setSnack, { initialFilter, remember: false, fromCache: true })
  const marks = useChatMarks(record.id)
  const [segment, setSegment] = useState<SegmentKey>('all')
  const [showOlder, setShowOlder] = useState(false)
  const [actionsFor, setActionsFor] = useState<ListedSession | null>(null)
  const [picker, setPicker] = useState(false)
  const now = useNow()

  const ctx = useMemo(
    () => ({ botChatIds: new Set((chats.profiles ?? []).flatMap((x) => (x.botChat ? [x.botChat.id] : []))), continued: new Set(marks.continued) }),
    [chats.profiles, marks.continued]
  )
  // D9: opened from a project's folded Automations row, the list holds that project's members only.
  const projects = useProjectsState(record.id)
  const sheets = useProjectSheets(record, (text, undo) => setSnack(undo ? { text, action: 'Undo', onAction: () => (setSnack({ text: '' }), undo()) } : { text }))
  useEffect(() => {
    void projectsStore.load(record)
  }, [record])
  const inProject = useMemo(() => {
    if (!projectId) return null
    return new Set((projects.list?.members ?? []).filter((m) => m.projectId === projectId).map((m) => memberKey(m.profile, m.memberId)))
  }, [projectId, projects.list])
  const projectName = projectId ? (projects.list?.projects.find((p) => p.id === projectId)?.name ?? '') : ''
  const rows = useMemo(() => {
    const all = classify(chats.sessions ?? [], ctx, marks.pins)
    return inProject ? all.filter((r) => inProject.has(rowKey(r))) : all
  }, [chats.sessions, ctx, marks.pins, inProject])
  const view = useMemo(() => automationsView({ rows, segment, showOlder, nowMs: now }), [rows, segment, showOlder, now])
  const nameOf = (profile: string) => {
    const p = chats.profiles?.find((x) => x.name === profile)
    return p ? chats.labelOf(p) : profile || 'default'
  }

  const offline = link.state !== 'open'
  const stale = offline && chats.cachedAt !== null && chats.sessions !== null
  const header = (
    <View style={s.head}>
      {chats.profiles && chats.profiles.length > 1 ? (
        <View style={s.filterRow}>
          <FilterPill label={chats.current ? chats.labelOf(chats.current) : 'All agents'} onPress={() => setPicker(true)} what="automations" testID="automations-filter" />
        </View>
      ) : null}
      {projectId ? (
        <Text style={s.inProject} testID="automations-project">
          In {projectName || 'this project'}
        </Text>
      ) : null}
      {stale ? (
        <View testID="automations-stale">
          <Notice>
            Offline. Showing {backendName(record)} as of {ago(chats.cachedAt ?? now, now)}. It refreshes when HQ reconnects.
          </Notice>
        </View>
      ) : null}
      {chats.error && chats.sessions ? <Notice tone="error">Couldn&apos;t refresh: {chats.error}</Notice> : null}
      {chats.sessions !== null && view.counts.all + view.older > 0 ? (
        <ChipTabs segments={view.segments} value={view.segment} onChange={setSegment} accessibilityLabel="Automation kind" testID="automations-kind" />
      ) : null}
    </View>
  )

  const empty =
    chats.error && chats.sessions === null ? (
      <View style={s.stateBlock} testID="automations-error">
        <Notice tone="error">
          Couldn&apos;t reach {backendName(record)}: {chats.error}
        </Notice>
        <PillButton title="Retry" kind="secondary" compact inline onPress={() => void chats.load()} />
      </View>
    ) : chats.sessions === null ? (
      <ChatsSkeleton />
    ) : (
      <EmptyState title="No automations in the last 7 days." body={view.older ? undefined : 'Webhook, cron and other automated runs show up here.'} testID="automations-empty" />
    )

  const footer = view.older > 0 ? <PillButton title={`Show older (${view.older})`} kind="secondary" onPress={() => setShowOlder(true)} testID="automations-show-older" /> : null

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false, title: 'Automations' }} />
      <FlatList
        data={chats.sessions === null ? [] : view.rows}
        keyExtractor={(x) => x.id}
        contentContainerStyle={[s.margins, { paddingTop: top, paddingBottom: bottom + top }]}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={footer ? <View style={s.footer}>{footer}</View> : undefined}
        renderItem={({ item }) => {
          const st = chats.status.get(item.id)
          const live2 = st === 'waiting' ? 'waiting' : st && st !== 'idle' ? 'working' : null
          const title = item.title || untitled(item.label)
          const age = agoText(item.lastActive, now)
          // D8.1: drawn as [Webhook] Nick ... 3 h ago (the source a chip, the time on the right); read
          // exactly as before: "<title>. <Label> · <agent> · <age>. <state>", raw source included.
          const said = [item.label, nameOf(item.profile), age].filter(Boolean).join(' · ')
          const state = live2 === 'waiting' ? 'Waiting on you' : live2 === 'working' ? 'Working' : ''
          return (
            <ChatRow
              profile={item.profile}
              title={title}
              preview={nameOf(item.profile)}
              label={item.label}
              right={age}
              a11yLabel={`${title}. ${said}. ${state}`}
              live={live2}
              pinned={item.pinned}
              onPress={() => router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: item.id, profile: item.profile } })}
              onLong={() => setActionsFor(item)}
              testID={`automation-${item.id}`}
            />
          )
        }}
        testID="automations-list"
      />
      <FloatingHeader leading="back" onLeading={() => router.back()} title="Automations" />

      <Sheet visible={!!actionsFor} onClose={() => setActionsFor(null)} title={actionsFor?.title || untitled(actionsFor?.label ?? '')}>
        <SheetRow
          label={actionsFor?.pinned ? 'Unpin' : 'Pin'}
          detail={actionsFor?.pinned ? undefined : 'Keep it at the top of Chats on this phone.'}
          onPress={() => {
            const it = actionsFor
            setActionsFor(null)
            if (it) void chats.togglePin(it, it.pinned)
          }}
        />
        {projects.status === 'ready' && actionsFor && !ctx.botChatIds.has(actionsFor.id) ? (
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
            const it: HomeSession | null = actionsFor
            setActionsFor(null)
            if (it) void chats.archive(it)
          }}
        />
      </Sheet>

      <ProfilePicker chats={chats} mode={picker ? 'filter' : null} onClose={() => setPicker(false)} />
      {sheets.element}

      <View style={[s.toastZone, { bottom: bottom + space.lg }]} pointerEvents="box-none">
        <Toast text={snack.text} action={snack.action} onAction={snack.onAction} onHide={() => setSnack({ text: '' })} ms={snack.action ? 6000 : 4000} />
      </View>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    head: { gap: t.space.sm, paddingBottom: t.space.sm },
    stateBlock: { gap: t.space.sm, paddingTop: t.space.xs },
    footer: { paddingTop: t.space.md },
    filterRow: { flexDirection: 'row', justifyContent: 'flex-end' },
    inProject: { ...t.type.callout, color: t.colors.ink2 },
    toastZone: { position: 'absolute', left: 0, right: 0, height: 0 }
  })
