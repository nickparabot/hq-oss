/**
 * A project (HQ v2 chats spec C.6, P-7, AC-P16; mockup prompt 12). Route:
 * /project/<backendId>/<prj_id>. A push screen: back returns to Home where it was (AC-76).
 *
 *   (<)  [mark] HQ                                   ( All agents v ) (...)
 *        14 chats · (faces) +n
 *   Waiting in this project                    <- a copy of the matching Needs you items (C-3)
 *     [compact card] ...                Review
 *   Conversations                              <- the project's Conversation members, newest first
 *     (face) D8 Conversations vs Automations    09:12
 *   (workflow) Automations · 3 this week · Cron: …   <- folded, opens Automations for the project
 *                                          (+)  <- New chat inside the project (AC-P17)
 *
 * Rows come from the connector (`GET projects/{id}/chats`), which reads each member in its own
 * profile's state.db at request time, so a member older than Home's 200-row window still shows.
 * Skeleton, empty (with New chat), load error with Retry (never shown as empty) and the offline
 * cached copy marked stale are separate states. A pinned device sees its own profile's chats only
 * and its menu offers New chat only (HQ-RS-13, AC-P3a).
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { FlatList, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { backendName, backendStore } from '../../../src/backends'
import { ago } from '../../../src/backends/registry'
import type { BackendRecord } from '../../../src/backends/store'
import { liveFor, useLinkStatus, type Live } from '../../../src/chat/runtime'
import { errorText } from '../../../src/chat/session'
import { ageText, SOURCE_LABEL, type InboxItem } from '../../../src/decisions/inbox'
import { useDecisions } from '../../../src/decisions/store'
import { classify, summarise, untitled, type ListedSession } from '../../../src/home/automations'
import { useChatMarks } from '../../../src/home/chat-marks'
import { AutomationsRow, ChatRow, ChatsSkeleton, FilterPill, FOLD_FACE, FOLD_FACE_RING, FOLD_FACE_STEP, GroupLabel } from '../../../src/home/home-view'
import { agoText } from '../../../src/home/model'
import { useHomeChats, type Snack } from '../../../src/home/use-home-chats'
import { facesOf, memberKey, PROJECT_ID, projectsStore, rowKey, useProjectsState, type Project, type ProjectChat } from '../../../src/projects'
import { folderMeta, planStart, putProjectStart } from '../../../src/projects/folders'
import { ProjectMark, useProjectSheets } from '../../../src/projects/project-view'
import { projectWaiting } from '../../../src/projects/waiting'
import { Notice, useNow } from '../../../src/ui'
import { AgentAvatar } from '../../../src/ui/agent-avatar'
import { Icon } from '../../../src/ui/icon'
import { FloatingHeader, IconCircle, PillButton, useFloatingHeaderInset } from '../../../src/ui/buttons'
import { DecisionAction, DecisionActions, DecisionCard } from '../../../src/ui/decision-card'
import { EmptyState, ListRow } from '../../../src/ui/lists'
import { SecureSurface } from '../../../src/ui/secure-surface'
import { Sheet, SheetRow } from '../../../src/ui/sheet'
import { space, useThemedStyles, type Theme } from '../../../src/ui/theme'
import { Toast } from '../../../src/ui/toast'

export default function ProjectScreen() {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const { backend, id } = useLocalSearchParams<{ backend: string; id: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    void backendStore.get(String(backend)).then((r) => alive && setRecord(r ?? null))
    return () => {
      alive = false
    }
  }, [backend])
  if (record === undefined) return <View style={s.screen} />
  if (!record || !PROJECT_ID.test(String(id))) {
    return (
      <View style={s.screen}>
        <Stack.Screen options={{ headerShown: false }} />
        <FloatingHeader leading="back" onLeading={() => router.back()} title="Project" />
        <View style={[s.margins, { paddingTop: top }]}>
          <EmptyState title={record ? 'This project is gone.' : 'This backend is no longer paired.'} testID="project-gone" />
        </View>
      </View>
    )
  }
  return <ProjectView record={record} live={liveFor(record)} projectId={String(id)} />
}

type Page = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; chats: ProjectChat[]; next: string | null; staleAt: number | null }

type Item = { t: 'label'; key: string; title: string; count: number } | { t: 'row'; key: string; row: ListedSession } | { t: 'auto'; key: string }

export function ProjectView({ record, live, projectId }: { record: BackendRecord; live: Live; projectId: string }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const link = useLinkStatus(live.conn)
  const now = useNow()
  const [snack, setSnack] = useState<Snack>({ text: '' })
  const toast = useCallback((text: string, undo?: () => void) => setSnack(undo ? { text, action: 'Undo', onAction: () => (setSnack({ text: '' }), undo()) } : { text }), [])
  const sheets = useProjectSheets(record, toast)
  const chats = useHomeChats(record, live, setSnack, { remember: false, fromCache: true })
  const marks = useChatMarks(record.id)
  const state = useProjectsState(record.id)
  const decisions = useDecisions()
  const pinned = !!record.profile
  const [page, setPage] = useState<Page>({ status: 'loading' })
  const [agent, setAgent] = useState('')
  const [menu, setMenu] = useState(false)
  const [pick, setPick] = useState<'agent' | 'new' | null>(null)
  const [actionsFor, setActionsFor] = useState<ListedSession | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  // D9b (AC-P18): the fresh folder check for New chat, and its failure sheet.
  const [checking, setChecking] = useState(false)
  const [checkFailed, setCheckFailed] = useState<{ profile: string; label: string } | null>(null)

  const project: Project | null = state.list?.projects.find((p) => p.id === projectId) ?? state.archived?.find((p) => p.id === projectId) ?? null

  // Fetch one page as a value; the caller sets it (so no effect sets state synchronously).
  const fetchPage = useCallback(async (): Promise<Page> => {
    try {
      const fresh = await projectsStore.chats(record, projectId)
      return { status: 'ready', chats: fresh.chats, next: fresh.next, staleAt: null }
    } catch (e) {
      // AC-P16: offline shows the cached copy marked stale; with none, an error with Retry.
      const cached = await projectsStore.cachedChats(record.id, projectId)
      return cached ? { status: 'ready', chats: cached.chats, next: null, staleAt: cached.at } : { status: 'error', error: errorText(e) }
    }
  }, [record, projectId])
  const load = useCallback(() => fetchPage().then(setPage), [fetchPage])

  const archivedLoaded = !!state.archived
  useEffect(() => {
    let alive = true
    void projectsStore.load(record)
    if (!archivedLoaded) void projectsStore.loadArchived(record)
    void fetchPage().then((p) => alive && setPage(p))
    return () => {
      alive = false
    }
    // Reload when the membership list changes (a Move here or on another screen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record, fetchPage, state.list?.members.length])

  const more = async () => {
    if (page.status !== 'ready' || !page.next || loadingMore) return
    setLoadingMore(true)
    try {
      const nxt = await projectsStore.chats(record, projectId, page.next)
      setPage({ ...page, chats: [...page.chats, ...nxt.chats.filter((c) => !page.chats.some((x) => x.id === c.id))], next: nxt.next })
    } catch {
      toast("Couldn't load more. Try again.")
    } finally {
      setLoadingMore(false)
    }
  }

  // Where each row is listed: the same classifier as Home (chat-kind.ts).
  const botChatIds = useMemo(() => new Set((chats.profiles ?? []).flatMap((x) => (x.botChat ? [x.botChat.id] : []))), [chats.profiles])
  const ctx = useMemo(() => ({ botChatIds, continued: new Set(marks.continued) }), [botChatIds, marks.continued])
  const allRows = useMemo(() => (page.status === 'ready' ? classify(page.chats, ctx, marks.pins) : []), [page, ctx, marks.pins])
  const rows = useMemo(() => (agent ? allRows.filter((r) => r.profile === agent) : allRows), [allRows, agent])
  const conversations = rows.filter((r) => r.kind === 'conversation').sort((a, b) => b.lastActive - a.lastActive)
  const auto = useMemo(() => summarise(rows, chats.status, now), [rows, chats.status, now])
  const { faces, more: moreFaces } = facesOf(allRows)

  // Waiting in this project: open requests of member sessions (C-3: a copy; Home keeps them all).
  const requests = useSyncExternalStore(
    (fn) => live.requests.subscribe(fn),
    () => live.requests.all()
  )
  const memberStored = useMemo(() => {
    const ids = new Set(allRows.map((r) => r.id))
    const mine = new Set((state.list?.members ?? []).filter((m) => m.projectId === projectId).map((m) => memberKey(m.profile, m.memberId)))
    for (const r of chats.everySession ?? []) if (mine.has(rowKey(r))) ids.add(r.id)
    return ids
  }, [allRows, state.list, projectId, chats.everySession])
  const waiting = useMemo(
    () =>
      projectWaiting({
        requests,
        liveToStored: new Map([...live.liveSessions.values()].map((x) => [x.id, x.storedId])),
        storedIds: memberStored,
        titles: new Map([...live.liveSessions.values()].map((x) => [x.id, x.title])),
        snoozes: decisions.snoozes,
        now
      }),
    [requests, live.liveSessions, memberStored, decisions.snoozes, now]
  )
  const waitingItems = [...waiting.high, ...waiting.other]

  const items: Item[] = [
    ...(conversations.length ? [{ t: 'label' as const, key: 'label-conv', title: 'Conversations', count: conversations.length }, ...conversations.map((r) => ({ t: 'row' as const, key: r.id, row: r }))] : []),
    ...(auto ? [{ t: 'auto' as const, key: 'auto' }] : [])
  ]

  const nameOf = (profile: string) => {
    const p = chats.profiles?.find((x) => x.name === profile)
    return p ? chats.labelOf(p) : profile
  }
  const go = (profile: string) =>
    router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: 'new', profile, project: projectId } })
  /**
   * D9b (HQ-RS-9, AC-P18). A project with a linked folder is re-read with a FRESH `GET projects`
   * on every New chat; only that record can give the new chat a `cwd` (folders.ts). The plan
   * (record, label, local notice) is handed to the chat screen in memory, never in the route.
   * A failed check starts nothing: Retry, or Start without folder.
   */
  const startChat = async (profile: string) => {
    const label = project?.folder?.label ?? ''
    if (!project?.folder) {
      putProjectStart(record.id, profile, projectId, planStart(null, backendName(record)))
      return go(profile)
    }
    setChecking(true)
    try {
      const fresh = await projectsStore.fresh(record, projectId)
      putProjectStart(record.id, profile, projectId, planStart(fresh, backendName(record)))
      go(profile)
    } catch {
      setCheckFailed({ profile, label })
    } finally {
      setChecking(false)
    }
  }
  const startWithoutFolder = (profile: string, label: string) => {
    setCheckFailed(null)
    putProjectStart(record.id, profile, projectId, { project: null, folderLabel: '', notice: `Started without the ${label} folder (couldn't check it on ${backendName(record)})` })
    go(profile)
  }
  const newChat = () => {
    if (link.state !== 'open') return toast('Not connected yet. Try again in a moment.')
    if (checking) return
    if (pinned) return void startChat(record.profile)
    setPick('new')
  }
  const offline = link.state !== 'open'
  // D9 QA polish 3: the meta counts what is listed (Conversations, then Automations), not raw members.
  const autoCount = rows.filter((r) => r.kind === 'automation').length
  const metaText =
    page.status === 'ready'
      ? [`${conversations.length} ${conversations.length === 1 ? 'chat' : 'chats'}`, autoCount ? `${autoCount} ${autoCount === 1 ? 'automation' : 'automations'}` : ''].filter(Boolean).join(' · ')
      : `${project?.memberCount ?? 0} ${(project?.memberCount ?? 0) === 1 ? 'chat' : 'chats'}`
  const folder = folderMeta(project)

  const header = (
    <View style={s.head}>
      <View style={s.titleRow}>
        {project ? <ProjectMark project={project} size={36} /> : null}
        <Text style={s.title} accessibilityRole="header" numberOfLines={2} testID="project-title">
          {project?.name ?? 'Project'}
        </Text>
      </View>
      <View style={s.metaRow}>
        <Text style={s.meta} testID="project-meta">
          {metaText}
        </Text>
        {faces.length ? (
          // D9 QA polish 4: overlapped like the folded Needs you faces (same step and canvas ring).
          <View style={s.faceLine} accessible accessibilityLabel={`Agents: ${faces.map(nameOf).join(', ')}${moreFaces ? ` and ${moreFaces} more` : ''}`}>
            <View style={[s.faces, { width: RINGED + (faces.length - 1) * FOLD_FACE_STEP }]} testID="project-faces">
              {faces.map((p, i) => (
                <View key={p} style={[s.face, { left: i * FOLD_FACE_STEP, zIndex: faces.length - i }]} testID="project-face">
                  <AgentAvatar profile={p} size={FOLD_FACE} decorative />
                </View>
              ))}
            </View>
            {moreFaces ? <Text style={s.meta}>+{moreFaces}</Text> : null}
          </View>
        ) : null}
        {folder ? (
          // C.5: the folder label when linked, or what's wrong with it (RC-C4, re-checked on read).
          <View style={s.folder} testID="project-folder" accessible accessibilityLabel={folder.ok ? `Linked folder ${folder.text}` : folder.text}>
            <Icon name="folder" size="sm" color={folder.ok ? 'ink2' : 'waiting'} />
            <Text style={s.meta} numberOfLines={1}>
              {folder.text}
            </Text>
          </View>
        ) : null}
        <View style={s.spacer} />
        {allRows.length && new Set(allRows.map((r) => r.profile)).size > 1 ? (
          <FilterPill label={agent ? nameOf(agent) : 'All agents'} onPress={() => setPick('agent')} testID="project-filter" />
        ) : null}
      </View>
      {project?.archived ? (
        <View style={s.block} testID="project-archived">
          <Notice>This project is archived. Its chats keep their place here.</Notice>
          {!pinned ? <PillButton title="Restore" kind="secondary" compact inline onPress={() => void projectsStore.update(record, project, { archived: false }).then(() => toast(`Restored ${project.name}.`)).catch(() => toast("Couldn't restore it."))} /> : null}
        </View>
      ) : null}
      {page.status === 'ready' && page.staleAt !== null ? (
        <View testID="project-stale">
          <Notice>
            Offline. Showing {backendName(record)} as of {ago(page.staleAt, now)}. It refreshes when HQ reconnects.
          </Notice>
        </View>
      ) : null}
      {waitingItems.length ? (
        <View style={s.block} testID="project-waiting">
          <GroupLabel title="Waiting in this project" count={waitingItems.length} />
          {waitingItems.map((it) => (
            <WaitingCard key={it.key} item={it} backendLabel={backendName(record)} now={now} onOpen={() => router.push({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: it.key } })} />
          ))}
        </View>
      ) : null}
    </View>
  )

  const empty =
    page.status === 'error' ? (
      <View style={s.block} testID="project-error">
        <Notice tone="error">
          Couldn&apos;t load this project from {backendName(record)}: {page.error}
        </Notice>
        <PillButton title="Retry" kind="secondary" compact inline onPress={() => (setPage({ status: 'loading' }), void load())} testID="project-retry" />
      </View>
    ) : page.status === 'loading' ? (
      <ChatsSkeleton />
    ) : (
      <EmptyState
        title="No chats here yet."
        body="Long-press any chat and choose Move to project, or start one here."
        action="New chat"
        onAction={newChat}
        testID="project-empty"
      />
    )

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false, title: project?.name ?? 'Project' }} />
      <FlatList
        data={items}
        keyExtractor={(x) => x.key}
        contentContainerStyle={[s.margins, { paddingTop: top, paddingBottom: bottom + top + space.xxl }]}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        onEndReached={() => void more()}
        ListFooterComponent={page.status === 'ready' && page.next ? <PillButton title="Show more" kind="secondary" busy={loadingMore} onPress={() => void more()} testID="project-more" /> : undefined}
        renderItem={({ item }) => {
          if (item.t === 'label') return <GroupLabel title={item.title} count={item.count} />
          if (item.t === 'auto' && auto)
            return (
              <AutomationsRow
                summary={auto}
                age={auto.latest ? agoText(auto.latest.lastActive, now) : ''}
                onPress={() => router.push({ pathname: '/automations/[backend]', params: { backend: record.id, profile: agent, project: projectId } })}
              />
            )
          if (item.t !== 'row') return null
          const row = item.row
          const st = chats.status.get(row.id)
          const live2 = st === 'waiting' ? 'waiting' : st && st !== 'idle' ? 'working' : null
          return (
            <ChatRow
              profile={row.profile}
              title={row.title || (row.kind === 'automation' ? untitled(row.label) : 'Untitled')}
              preview={row.preview || nameOf(row.profile)}
              right={agoText(row.lastActive, now)}
              live={live2}
              pinned={row.pinned}
              onPress={() => router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: row.id, profile: row.profile } })}
              onLong={() => setActionsFor(row)}
              testID={`project-chat-${row.id}`}
            />
          )
        }}
        refreshing={false}
        onRefresh={() => {
          void projectsStore.load(record)
          void load()
        }}
        testID="project-list"
      />
      <FloatingHeader
        leading="back"
        onLeading={() => router.back()}
        actions={[{ icon: 'more', accessibilityLabel: 'Project menu', onPress: () => setMenu(true), testID: 'project-menu' }]}
      />
      {!project?.archived ? (
        <View style={[s.fab, { bottom: bottom + space.lg }]}>
          <IconCircle icon="newChat" accessibilityLabel="New chat in this project" onPress={newChat} disabled={offline || checking} testID="project-new-chat" />
        </View>
      ) : null}

      <Sheet visible={menu} onClose={() => setMenu(false)} title={project?.name ?? 'Project'}>
        <SheetRow label="New chat" onPress={() => (setMenu(false), newChat())} disabled={!!project?.archived} />
        {!pinned && project ? (
          <>
            <SheetRow label="Edit" detail="Name, emoji, colour and folder" onPress={() => (setMenu(false), sheets.openEdit(project))} />
            <SheetRow
              label={project.archived ? 'Restore' : 'Archive'}
              detail={project.archived ? undefined : 'Hide it from the strip. Its chats stay where they are.'}
              onPress={() => {
                setMenu(false)
                void projectsStore
                  .update(record, project, { archived: !project.archived })
                  .then(() => toast(project.archived ? `Restored ${project.name}.` : `Archived ${project.name}.`))
                  .catch((e: unknown) => toast(e instanceof Error ? e.message : "Couldn't save."))
              }}
            />
            <SheetRow label="Delete" danger onPress={() => (setMenu(false), sheets.openDelete(project))} />
          </>
        ) : null}
      </Sheet>

      <Sheet visible={pick !== null} onClose={() => setPick(null)} title={pick === 'new' ? 'New chat with' : 'Show chats from'}>
        {pick === 'agent' ? <SheetRow label="All agents" selected={agent === ''} onPress={() => (setPick(null), setAgent(''))} /> : null}
        {(pick === 'agent' ? [...new Set(allRows.map((r) => r.profile))].map((name) => ({ name })) : (chats.profiles ?? [])).map((x) => (
          <ListRow
            key={x.name}
            title={nameOf(x.name)}
            leading={<AgentAvatar profile={x.name} size={32} decorative />}
            onPress={() => {
              setPick(null)
              if (pick === 'new') void startChat(x.name)
              else setAgent(x.name)
            }}
            accessibilityLabel={pick === 'new' ? `New chat with ${nameOf(x.name)} in this project` : `${nameOf(x.name)}${agent === x.name ? ', selected' : ''}`}
            testID={`project-${pick}-${x.name}`}
          />
        ))}
      </Sheet>

      <Sheet visible={!!actionsFor} onClose={() => setActionsFor(null)} title={actionsFor?.title || 'Chat'}>
        <SheetRow label="Open" onPress={() => actionsFor && (setActionsFor(null), router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: actionsFor.id, profile: actionsFor.profile } }))} />
        {actionsFor && !botChatIds.has(actionsFor.id) ? (
          <SheetRow
            label="Move to project…"
            onPress={() => {
              const it = actionsFor
              setActionsFor(null)
              if (it) sheets.openMove(it)
            }}
          />
        ) : null}
      </Sheet>

      <Sheet visible={!!checkFailed} onClose={() => setCheckFailed(null)} title="New chat">
        <View testID="project-folder-check-failed">
          <Notice tone="error">Couldn&apos;t check the {checkFailed?.label} folder.</Notice>
        </View>
        <SheetRow label="Retry" onPress={() => checkFailed && (setCheckFailed(null), void startChat(checkFailed.profile))} />
        <SheetRow label="Start without folder" detail="The agent starts in its usual folder" onPress={() => checkFailed && startWithoutFolder(checkFailed.profile, checkFailed.label)} />
      </Sheet>

      {sheets.element}

      <View style={[s.toastZone, { bottom: bottom + space.xxl + space.lg }]} pointerEvents="box-none">
        <Toast text={snack.text} action={snack.action} onAction={snack.onAction} onHide={() => setSnack({ text: '' })} ms={snack.action ? 6000 : 4000} />
      </View>
    </View>
  )
}

/** A compact copy of a Needs you item (C.6): it opens the same item, which keeps every T1 rule. */
function WaitingCard({ item, backendLabel, now, onOpen }: { item: InboxItem; backendLabel: string; now: number; onOpen: () => void }) {
  // AC-82: request rows render only on a secure window, here as on Home.
  return (
    <SecureSurface pending={null} compact>
      <DecisionCard
        highRisk={item.tier === 'T1'}
        profile={item.kanban?.assignee || undefined}
        source={`${SOURCE_LABEL[item.source]} · ${backendLabel}`}
        title={item.question}
        meta={item.context || undefined}
        age={ageText(item.at, now)}
        testID={`project-waiting-${item.key}`}
      >
        <DecisionActions>
          <DecisionAction label={item.tier === 'T1' ? 'Review' : 'Open'} primary onPress={onOpen} />
        </DecisionActions>
      </DecisionCard>
    </SecureSurface>
  )
}

const RINGED = FOLD_FACE + 2 * FOLD_FACE_RING

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    head: { gap: t.space.sm, paddingBottom: t.space.sm },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    title: { ...t.type.title, color: t.colors.ink, flex: 1 },
    metaRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, flexWrap: 'wrap', minHeight: t.size.tap },
    meta: { ...t.type.callout, color: t.colors.ink2 },
    faceLine: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    faces: { height: RINGED },
    face: { position: 'absolute', top: 0, borderRadius: RINGED / 2, borderWidth: FOLD_FACE_RING, borderColor: t.colors.canvas },
    folder: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, flexShrink: 1 },
    spacer: { flex: 1 },
    block: { gap: t.space.sm },
    fab: { position: 'absolute', right: t.space.screen },
    toastZone: { position: 'absolute', left: 0, right: 0, height: 0 }
  })
