/**
 * Needs you: the data side of Home's top section (PRD v1.3 §4 and 8.1; the Inbox v1 logic moved
 * here unchanged from app/(tabs)/inbox.tsx, slice D2).
 *
 * Everything waiting on Kuda from the foreground backend: its approvals, clarify and read-only
 * sudo / secret prompts (server requests of every waiting session, re-attached on open and on every
 * reconnect) and its Kanban needs_input cards. Every other paired backend's open items are read over
 * REST (`GET inbox`) on open and refresh and merged into the same two groups (AC-21). A backend
 * without that route still shows its needs_input count with Switch.
 *
 * AC-21 order: High risk first, then the rest; oldest first in each. AC-22 actions are drawn by the
 * Home screen. AC-23a: today's high-risk approval count. AC-28: snooze per item, this phone only.
 * AC-42: the launcher badge is the open decisions across backends. AC-57: an unreachable backend's
 * last read still shows, marked stale. AC-41: a tapped notification for something gone lands here
 * with a note (the `notice` param).
 */
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

import { refreshBackends, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { HeldRequest } from '../chat/requests'
import type { Live } from '../chat/runtime'
import { buildInbox, combineInbox, type InboxEntry, type InboxItem } from '../decisions/inbox'
import { ApprovalLog } from '../decisions/local'
import { refreshRemote, useRemoteInboxes } from '../decisions/remote'
import { answerKanban, loadLocal, refreshKanban, refreshOffers, refreshQuestions, useDecisions } from '../decisions/store'
import { eventPath } from '../push/links'
import { refreshState as refreshPush, setOpenCount, usePushStatus } from '../push/runtime'
import { showNotifyCard } from '../ui/notify-card'
import { useRegistry } from '../ui/backend-switcher'

export function useLiveSessions(live: Live) {
  return useSyncExternalStore(
    (fn) => {
      live.syncListeners.add(fn)
      return () => live.syncListeners.delete(fn)
    },
    () => live.liveSessions
  )
}

export function useNeedsYou(record: BackendRecord, all: BackendRecord[], live: Live, toast: (text: string) => void) {
  const d = useDecisions()
  const requests = useSyncExternalStore(
    (fn) => live.requests.subscribe(fn),
    () => live.requests.all()
  )
  const sessions = useLiveSessions(live)
  const [now, setNow] = useState(() => Date.now())
  const params = useLocalSearchParams<{ notice?: string }>()
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null)
  const notice = typeof params.notice === 'string' && params.notice !== dismissedNotice ? params.notice.slice(0, 200) : ''
  const remotes = useRemoteInboxes()
  const push = usePushStatus()
  const reg = useRegistry()

  const refresh = useCallback(async () => {
    setNow(Date.now())
    await Promise.allSettled([loadLocal(), live.sync(), refreshKanban(record), refreshQuestions(record), refreshOffers(record), refreshBackends(), refreshRemote(all, record.id), refreshPush()])
    setNow(Date.now())
  }, [live, record, all])

  useFocusEffect(
    useCallback(() => {
      void refresh()
    }, [refresh])
  )
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  const titles = new Map([...sessions.values()].map((s) => [s.id, s.title]))
  const view = buildInbox({ requests, kanban: d.kanban, questions: d.questions, offers: d.offers, sessionTitles: titles, snoozes: d.snoozes, now })
  const today = ApprovalLog.today(d.approvals, now)
  // Backends whose REST inbox isn't available (older connector, route not on the edge allowlist)
  // still show their needs_input count from the registry, with Switch.
  const elsewhere = all.filter((b) => b.id !== record.id && b.status === 'active' && remotes[b.id]?.error !== null && (reg.get(b.id)?.waiting ?? 0) > 0)
  const unreachable = all.filter((b) => b.id !== record.id && b.status === 'active' && remotes[b.id]?.error === 'unreachable')
  // AC-57: an unreachable backend's last read still shows, marked stale (src/decisions/remote.ts).
  const shownRemotes = Object.fromEntries(Object.entries(remotes).filter(([id, r]) => (r.error === null || r.staleAt !== undefined) && all.some((b) => b.id === id && b.status === 'active')))
  const combined = combineInbox(view, shownRemotes)
  const byId = new Map(all.map((b) => [b.id, b]))

  // AC-42: the badge is the open decisions across backends (snoozed ones are still open).
  const localOpen = view.high.length + view.other.length + view.snoozed
  useEffect(() => {
    void setOpenCount(record.id, localOpen).catch(() => undefined)
  }, [record.id, localOpen])
  useEffect(() => {
    for (const [id, r] of Object.entries(shownRemotes)) void setOpenCount(id, r.items.length).catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remotes])

  const activeCount = all.filter((b) => b.status === 'active').length
  const card = showNotifyCard({ supported: push.support.ok, permission: push.permission, activeBackends: activeCount, dismissedAt: push.book?.promptDismissedAt ?? null, now })

  const open = (item: InboxItem) => router.push({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: item.key } })
  /** An offer's row and its Accept both open the offer's own screen (spec §7.2: no detail-first gate). */
  const openOffer = (item: InboxItem) => router.push({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: item.key } })
  const deny = async (r: HeldRequest) => {
    const out = await live.requests.refuse(r.id)
    if (out === 'delivered') toast(r.kind === 'approval' ? 'Denied.' : 'Cancelled.')
  }
  const quick = async (r: HeldRequest, choice: string) => {
    const qid = r.clarify?.questions[0]?.qid
    if (!qid) return
    const out = await live.requests.answerClarify(r.id, { [qid]: choice })
    if (out === 'delivered') toast('Answered.')
  }
  const quickKanban = async (item: InboxItem) => {
    if (!item.kanban || !item.recommended) return
    const r = await answerKanban(record, item.kanban, item.recommended)
    toast(r.status === 'delivered' ? 'Answered and unblocked.' : r.status === 'superseded' ? 'Already answered elsewhere. Nothing posted.' : 'Not delivered. Open it to retry.')
  }
  const openRemote = (backendId: string, entry: Extract<InboxEntry, { type: 'remote' }>) => {
    const it = entry.item
    selection.set(backendId)
    if (it.target.type === 'task') router.push({ pathname: '/card/[backend]/[board]/[task]', params: { backend: backendId, board: it.target.board || 'default', task: it.target.taskId } })
    else if (it.eventId) router.push(eventPath(backendId, it.eventId) as never)
  }

  /** What the greeting counts: every open item shown, plus the counts parked on other backends. */
  const count = combined.high.length + combined.other.length + elsewhere.reduce((n, b) => n + (reg.get(b.id)?.waiting ?? 0), 0)

  return {
    d,
    now,
    refresh,
    view,
    combined,
    today,
    elsewhere,
    unreachable,
    remotes,
    byId,
    reg,
    activeCount,
    card,
    notice,
    dismissNotice: () => setDismissedNotice(typeof params.notice === 'string' ? params.notice : null),
    sessions,
    count,
    open,
    openOffer,
    deny,
    quick,
    quickKanban,
    openRemote
  }
}

export type NeedsYouModel = ReturnType<typeof useNeedsYou>
