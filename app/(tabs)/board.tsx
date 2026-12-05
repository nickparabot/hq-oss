/**
 * Board (PRD 8.3, AC-46, AC-47, AC-50; redesign slice D5, mockup 04): Kanban for the selected
 * backend.
 *
 *   FloatingHeader   backend capsule · (sliders) views and boards
 *   Board            large title
 *   muchiround · 21 open cards                  <- board name; a button when there are several boards
 *   [Blocked 3 | Running 6 | Ready 12 | Done 40]  <- By status (AC-46 default); open segments add up
 *   cards                                          to the subline, Done stays out of it (PRD 8.3)
 *
 * By assignee and Stuck (AC-46, AC-47) and the board selector live in the filter sheet behind the
 * sliders circle. Read-only apart from the card detail's Comment and Unblock with comment (AC-49):
 * no create, assign, archive, link or re-prioritise (AC-50).
 *
 * Skeleton on first load; empty, load error and offline are different screens (PRD 19.3). A failed
 * refresh keeps the last board on screen, marked stale (AC-57). The tab is always in the NavCapsule
 * (README A9): a backend without Kanban gets the "no board" empty state, not an error.
 */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement } from 'react'
import { FlatList, Pressable, RefreshControl, ScrollView, SectionList, StyleSheet, Text, View } from 'react-native'

import { backendName } from '../../src/backends'
import { ago } from '../../src/backends/registry'
import type { BackendRecord } from '../../src/backends/store'
import { byAssignee, cardCount, type CardSummary, type Section, type StuckItem } from '../../src/board/board'
import { agentName, BoardCard, BoardSkeleton, StuckCard } from '../../src/board/board-view'
import { bySegment, defaultSegment, openCount, SEGMENT_KEYS, SEGMENT_TITLE, type SegmentKey } from '../../src/board/segments'
import { isKanbanOff, loadBoard, loadBoardList, loadErrorText, loadStuckView, selectBoard, useBoards } from '../../src/board/store'
import { Notice, useNow } from '../../src/ui'
import { AgentAvatar } from '../../src/ui/agent-avatar'
import { TabRootHeader, useSelectedBackend } from '../../src/ui/backend-switcher'
import { PillButton } from '../../src/ui/buttons'
import { Icon } from '../../src/ui/icon'
import { EmptyState, SectionHeader, SegmentedControl } from '../../src/ui/lists'
import { useNavCapsuleInset } from '../../src/ui/nav-capsule'
import { ScreenTitle } from '../../src/ui/screen-title'
import { Sheet, SheetRow } from '../../src/ui/sheet'
import { useThemedStyles, type Theme } from '../../src/ui/theme'

type View3 = 'status' | 'assignee' | 'stuck'
const VIEWS: { key: View3; label: string; detail?: string }[] = [
  { key: 'status', label: 'By status' },
  { key: 'assignee', label: 'By assignee', detail: 'Open cards per agent' },
  {
    key: 'stuck',
    label: 'Stuck',
    detail: 'Blocked cards, and cards waiting on a stuck parent'
  }
]

const EMPTY_SEGMENT: Record<SegmentKey, string> = {
  blocked: 'Nothing is blocked.',
  running: 'Nothing is running.',
  ready: 'Nothing is waiting to start.',
  done: 'Nothing is done yet.'
}

export default function BoardTab() {
  const s = useThemedStyles(styles)
  const { all, record } = useSelectedBackend()
  if (record === undefined) return <View style={s.screen} />
  if (!record) {
    return (
      <View style={s.screen}>
        <TabRootHeader title="Board" />
        <View style={s.margins}>
          <ScreenTitle title="Board" />
          <EmptyState icon="kanban" title="No backend paired" body="Pair a backend to see its board." action="Pair a backend" onAction={() => router.push('/pair')} testID="board-unpaired" />
        </View>
      </View>
    )
  }
  return <BackendBoard key={record.id} record={record} all={all} />
}

function BackendBoard({ record, all }: { record: BackendRecord; all: BackendRecord[] }) {
  const s = useThemedStyles(styles)
  const cache = useBoards(record.id)
  const name = backendName(record)
  const [view, setView] = useState<View3>('status')
  const [segment, setSegment] = useState<SegmentKey | null>(null)
  const [error, setError] = useState('')
  // README A9: a 404 from the board list means this backend has no Kanban (empty, not an error).
  const [off, setOff] = useState(false)
  const [stuckError, setStuckError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const seq = useRef(0)
  const nowMs = useNow()
  // D2.1: the list scrolls under the floating NavCapsule; its last row clears it.
  const navInset = useNavCapsuleInset()

  const slug = cache.selected
  const boards = cache.boards?.value ?? null
  const read = slug ? cache.data[slug] : undefined
  const stuck = slug ? cache.stuck[slug] : undefined
  const boardName = boards?.find((b) => b.slug === slug)?.name ?? slug

  const load = useCallback(
    async (withStuck: boolean) => {
      const n = ++seq.current
      try {
        const chosen = await loadBoardList(record)
        if (chosen) await loadBoard(record, chosen)
        if (n === seq.current) {
          setError('')
          setOff(false)
        }
        if (chosen && withStuck) {
          try {
            await loadStuckView(record, chosen)
            if (n === seq.current) setStuckError('')
          } catch (e) {
            if (n === seq.current) setStuckError(loadErrorText(e, name))
          }
        }
      } catch (e) {
        if (n === seq.current) {
          setError(loadErrorText(e, name))
          setOff(isKanbanOff(e))
        }
      }
    },
    [record, name]
  )

  useFocusEffect(
    useCallback(() => {
      void load(view === 'stuck')
      // Focus only: switching views must not re-read the whole board.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [load])
  )
  // Stuck reads card details: only when that view is opened (and not cached for this board).
  useEffect(() => {
    if (view !== 'stuck' || !read || stuck) return
    loadStuckView(record, slug)
      .then(() => setStuckError(''))
      .catch((e: unknown) => setStuckError(loadErrorText(e, name)))
  }, [view, read, stuck, record, slug, name])

  const refresh = async () => {
    setRefreshing(true)
    await load(view === 'stuck')
    setRefreshing(false)
  }

  const pick = (b: string) => {
    setSheet(false)
    if (b === slug) return
    selectBoard(record, b)
    setExpanded({})
    setSegment(null)
    loadBoard(record, b)
      .then(() => setError(''))
      .catch((e: unknown) => setError(loadErrorText(e, name)))
  }

  const choose = (v: View3) => {
    setSheet(false)
    setView(v)
  }

  const segs = useMemo(() => (read ? bySegment(read.value) : null), [read])
  const assignees: Section[] = useMemo(() => (read && view === 'assignee' ? byAssignee(read.value) : []), [read, view])
  const current: SegmentKey = segment ?? (segs ? defaultSegment(segs) : 'blocked')
  const open = segs ? openCount(segs) : 0

  const openCard = (id: string) =>
    router.push({
      pathname: '/card/[backend]/[board]/[task]',
      params: { backend: record.id, board: slug, task: id }
    })
  const isOpen = (x: Section) => expanded[x.key] ?? !x.collapsed
  const now = read?.value.now ?? Math.floor(nowMs / 1000)
  const several = !!boards && boards.length > 1
  const viewLabel = VIEWS.find((v) => v.key === view)?.label ?? ''

  const title = (
    <ScreenTitle
      title="Board"
      subline={read ? `${boardName} · ${open} open card${open === 1 ? '' : 's'}` : undefined}
      onSubline={several ? () => setSheet(true) : undefined}
      sublineLabel={`Board ${boardName}. Choose board`}
    >
      {read && segs && view === 'status' ? (
        <SegmentedControl
          segments={SEGMENT_KEYS.map((k) => ({
            key: k,
            label: SEGMENT_TITLE[k],
            count: segs[k].length
          }))}
          value={current}
          onChange={setSegment}
          accessibilityLabel="Cards by status"
          testID="board-segments"
        />
      ) : read && view !== 'status' ? (
        <Pressable onPress={() => setView('status')} accessibilityRole="button" accessibilityLabel={`Showing ${viewLabel}. Show by status`} style={s.filterHit} testID="board-view-pill">
          {({ pressed }) => (
            <View style={[s.filterPill, pressed && s.pressed]}>
              <Text style={s.filterText}>{viewLabel}</Text>
              <Icon name="close" size="sm" color="ink2" />
            </View>
          )}
        </Pressable>
      ) : null}
      {error && read ? (
        <View style={s.stale}>
          <Notice>
            {error} Showing the board from {ago(read.at, nowMs)}.
          </Notice>
        </View>
      ) : null}
    </ScreenTitle>
  )

  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
  const contentStyle = [s.margins, { paddingBottom: navInset }]
  const totalCards = segs ? open + segs.done.length : 0

  let body
  if (!read) {
    body = (
      <View style={s.margins}>
        {title}
        {error && off ? (
          <EmptyState icon="kanban" title="No board on this backend" body={error} action="Check again" onAction={() => void load(view === 'stuck')} testID="board-off" />
        ) : error ? (
          <View style={s.stateBlock}>
            <Notice tone="error">{error}</Notice>
            <PillButton title="Retry" kind="secondary" compact inline onPress={() => void load(view === 'stuck')} />
          </View>
        ) : (
          <BoardSkeleton />
        )}
      </View>
    )
  } else if (view === 'stuck') {
    body = (
      <StuckList
        header={title}
        items={stuck?.value.items ?? null}
        partial={stuck?.value.partial ?? false}
        error={stuckError}
        now={now}
        refreshControl={refreshControl}
        contentStyle={contentStyle}
        onRetry={() => void refresh()}
        onOpen={openCard}
      />
    )
  } else if (view === 'assignee') {
    body = (
      <SectionList
        sections={assignees.map((x) => ({
          ...x,
          data: isOpen(x) ? x.cards : []
        }))}
        keyExtractor={(c) => c.id}
        stickySectionHeadersEnabled={false}
        refreshControl={refreshControl}
        contentContainerStyle={contentStyle}
        testID="board-list"
        ListHeaderComponent={title}
        renderSectionHeader={({ section }) => {
          const who = section.key.slice(1)
          return (
            <SectionHeader
              title={who ? agentName(who) : 'Unassigned'}
              meta={String(section.cards.length)}
              leading={who ? <AgentAvatar profile={who} size={28} decorative /> : undefined}
              expanded={isOpen(section)}
              onToggle={() =>
                setExpanded((cur) => ({
                  ...cur,
                  [section.key]: !isOpen(section)
                }))
              }
              accessibilityLabel={`${section.title}, ${cardCount(section.cards.length)}`}
            />
          )
        }}
        renderItem={({ item }) => (
          <View style={s.gapBelow}>
            <BoardCard card={item} now={now} onPress={() => openCard(item.id)} />
          </View>
        )}
        ListEmptyComponent={
          <EmptyState title={totalCards ? 'No open cards.' : `No cards on ${boardName} yet.`} body="Cards are created on Desktop or by the agents. They show up here." testID="board-empty" />
        }
        ListFooterComponent={read.value.truncated ? <Text style={s.foot}>Showing the first {read.value.total} cards.</Text> : undefined}
      />
    )
  } else {
    const cards: CardSummary[] = segs ? segs[current] : []
    body = (
      <FlatList
        data={cards}
        keyExtractor={(c) => c.id}
        refreshControl={refreshControl}
        contentContainerStyle={contentStyle}
        testID="board-list"
        ListHeaderComponent={title}
        ItemSeparatorComponent={Gap}
        renderItem={({ item }) => <BoardCard card={item} now={now} onPress={() => openCard(item.id)} />}
        ListEmptyComponent={
          <EmptyState
            title={totalCards ? EMPTY_SEGMENT[current] : `No cards on ${boardName} yet.`}
            body={totalCards ? undefined : 'Cards are created on Desktop or by the agents. They show up here.'}
            testID="board-empty"
          />
        }
        ListFooterComponent={read.value.truncated ? <Text style={s.foot}>Showing the first {read.value.total} cards.</Text> : undefined}
      />
    )
  }

  return (
    <View style={s.screen}>
      <TabRootHeader
        record={record}
        all={all}
        link={null}
        title="Board"
        actions={
          read || boards
            ? [
                {
                  icon: 'sliders',
                  accessibilityLabel: 'Views and boards',
                  onPress: () => setSheet(true),
                  testID: 'board-filters'
                }
              ]
            : undefined
        }
      />
      {body}
      <Sheet visible={sheet} onClose={() => setSheet(false)} title="Views and boards" scroll={false}>
        <ScrollView style={s.sheetScroll}>
          <SectionHeader title="Show" />
          {VIEWS.map((v) => (
            <SheetRow key={v.key} label={v.label} detail={v.detail} selected={v.key === view} onPress={() => choose(v.key)} />
          ))}
          {several ? (
            <>
              <SectionHeader title="Board" />
              {(boards ?? []).map((b) => (
                <SheetRow
                  key={b.slug}
                  label={b.name}
                  detail={`${cardCount(b.total)}${b.counts.blocked ? `, ${b.counts.blocked} blocked` : ''}`}
                  selected={b.slug === slug}
                  onPress={() => pick(b.slug)}
                />
              ))}
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </View>
  )
}

function Gap() {
  const s = useThemedStyles(styles)
  return <View style={s.gap} />
}

function StuckList({
  header,
  items,
  partial,
  error,
  now,
  refreshControl,
  contentStyle,
  onRetry,
  onOpen
}: {
  header: ReactElement
  items: StuckItem[] | null
  partial: boolean
  error: string
  now: number
  refreshControl: ReactElement<ComponentProps<typeof RefreshControl>>
  contentStyle: object
  onRetry: () => void
  onOpen: (id: string) => void
}) {
  const s = useThemedStyles(styles)
  if (!items) {
    return (
      <View style={contentStyle}>
        {header}
        {error ? (
          <View style={s.stateBlock}>
            <Notice tone="error">{error}</Notice>
            <PillButton title="Retry" kind="secondary" compact inline onPress={onRetry} />
          </View>
        ) : (
          <BoardSkeleton />
        )}
      </View>
    )
  }
  return (
    <FlatList
      data={items}
      keyExtractor={(i) => `${i.why}:${i.card.id}`}
      refreshControl={refreshControl}
      contentContainerStyle={contentStyle}
      testID="board-stuck-list"
      ItemSeparatorComponent={Gap}
      ListHeaderComponent={
        <View>
          {header}
          <Text style={s.lead}>Blocked cards, oldest first, and todo cards whose parent has been stuck for more than a day.</Text>
        </View>
      }
      renderItem={({ item }) => <StuckCard item={item} now={now} onPress={() => onOpen(item.card.id)} />}
      ListEmptyComponent={<EmptyState title="Nothing is stuck." body="Blocked cards and cards waiting on a stuck parent show up here." testID="board-stuck-empty" />}
      ListFooterComponent={partial ? <Text style={s.foot}>Some cards weren&apos;t checked to keep data use low. Pull to refresh to check again.</Text> : undefined}
    />
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    stateBlock: { gap: t.space.sm, paddingTop: t.space.xs },
    stale: { paddingTop: t.space.sm },
    gap: { height: t.space.sm },
    gapBelow: { paddingBottom: t.space.sm },
    lead: {
      ...t.type.callout,
      color: t.colors.ink2,
      paddingBottom: t.space.sm
    },
    foot: {
      ...t.type.caption,
      color: t.colors.ink2,
      textAlign: 'center',
      paddingVertical: t.space.md
    },
    filterHit: {
      minHeight: t.size.tap,
      justifyContent: 'center',
      alignSelf: 'flex-start'
    },
    filterPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      minHeight: t.size.tap - t.space.xs,
      paddingHorizontal: t.space.md,
      borderRadius: t.radius.pill,
      backgroundColor: t.colors.secondary
    },
    filterText: { ...t.type.calloutMedium, color: t.colors.onSecondary },
    pressed: { opacity: 0.7 },
    sheetScroll: { flexGrow: 0 }
  })
