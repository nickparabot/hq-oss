/**
 * Chats and the pinned agent row: the data side of Home's lower half (PRD v1.3 §4, AC-10, AC-15,
 * AC-20; the Chats tab logic moved here from app/(tabs)/chats.tsx, slice D2).
 *
 *  - The roster (`profiles.list`) feeds the pinned agent row, with each profile's live state
 *    (activityOf) and how many of its sessions wait on you. `session.active_list` ignores
 *    `profile` and returns every live session of the gateway process, so it is read once per load
 *    and each live session is attributed to a profile by its stored id (model.ts attributeLive,
 *    D7b). That is why every profile's `session.list` is read even under the agent filter.
 *  - Chats lists the selected backend's sessions newest first, all agents by default; the agent
 *    filter narrows it to one profile (AC-20's per-profile list). The filter is remembered per
 *    backend for the app's lifetime, as the roster selection was.
 *  - Archive (with Undo) and the Bot Chat pin carry over unchanged.
 *  - D8 (HQ v2 chats spec Part A): every row keeps its `source`; `everySession` is the merged list
 *    of every profile (the face sheet's per-agent counts). Pins and the continued-by-you set are
 *    phone-local (chat-marks.ts); archive unpins and un-continues, and Undo puts both back. Where a
 *    row is listed is decided in automations.ts / chat-kind.ts, never here.
 *  - The Automations screen reuses this hook with its own filter (`remember: false`), so changing
 *    the filter there leaves Home's alone, and starts from the last loaded lists of this app run
 *    (memory only), shown as stale while the link is down (AC-C9, AC-57).
 */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { backendName, registry } from '../backends'
import { sharedProfileNames } from '../backends/identity'
import type { BackendRecord } from '../backends/store'
import { activityOf, isWorkingStatus, listProfiles, listSessions, liveStatuses, matchesQuery, type ProfileActivity, type ProfileSummary } from '../chat/api'
import type { Live } from '../chat/runtime'
import { errorText } from '../chat/session'
import { recordNote } from '../diagnostics'
import { useRegistry } from '../ui/backend-switcher'
import { chatMarks, PIN_MAX } from './chat-marks'
import { lastLoaded } from './loaded-cache'
import { attributeLive, mergeSessions, ownersOf, waitingCount, type HomeSession } from './model'

/** The agent filter per backend ('' = all agents). */
const rememberedFilter = new Map<string, string>()
/** The profile New chat offers first, per backend (AC-15: default is the last used). */
const lastNewChat = new Map<string, string>()
/** Unattributed live sessions already noted in the diagnostics ring this app run (note once). */
const notedUnattributed = new Set<string>()


export interface HomeChatsOptions {
  /** The agent filter to start with (the Automations screen opens with Home's). */
  initialFilter?: string
  /** Remember filter changes as Home's (default true). The Automations screen passes false. */
  remember?: boolean
  /** Start from this app run's last loaded lists, before the first load lands (default false). */
  fromCache?: boolean
}

/** stored id -> profile for the chats this phone created or opened in this app run (D7b fallback). */
function knownOwners(live: Live): Map<string, string> {
  const out = new Map<string, string>()
  for (const s of live.sessions?.values() ?? []) {
    const id = s.current.storedId
    if (id && s.profile) out.set(id, s.profile)
  }
  return out
}

export interface Snack {
  text: string
  action?: string
  onAction?: () => void
}

export function useHomeChats(record: BackendRecord, live: Live, setSnack: (s: Snack) => void, options: HomeChatsOptions = {}) {
  const remember = options.remember ?? true
  const cached = options.fromCache ? lastLoaded.get(record.id) : undefined
  const [profiles, setProfiles] = useState<ProfileSummary[] | null>(cached?.profiles ?? null)
  const [activity, setActivity] = useState<Map<string, ProfileActivity>>(new Map())
  const [waiting, setWaiting] = useState<Map<string, number>>(new Map())
  /** Profiles with a working live session (the greeting's "N agents working"). */
  const [workingCount, setWorking] = useState(0)
  const [filter, setFilterState] = useState(options.initialFilter ?? rememberedFilter.get(record.id) ?? '')
  const [lists, setLists] = useState<{ profile: string; rows: HomeSession[] }[] | null>(cached?.lists ?? null)
  const [status, setStatus] = useState<Map<string, string>>(cached?.status ?? new Map())
  /** When the lists shown were loaded: set while showing this run's earlier load (stale until fresh). */
  const [cachedAt, setCachedAt] = useState<number | null>(cached?.at ?? null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const reg = useRegistry()
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const ps = await listProfiles(live.transport)
      if (seq !== loadSeq.current) return
      setProfiles(ps)
      // AC-10: remember this backend's profile names, so a name another backend also has shows as
      // `profile · backend` (in memory, wiped with the backend).
      registry.patch(record.id, { profiles: ps.map((x) => x.name) })
      const chosen = filter && ps.some((x) => x.name === filter) ? filter : ''
      if (chosen !== filter) {
        setFilterState(chosen)
        if (remember) rememberedFilter.set(record.id, chosen)
      }
      // Every profile's stored ids, even under the filter: they attribute the live sessions. A
      // profile read only for attribution that fails costs its face, not the whole list.
      const readList = (name: string) =>
        listSessions(live.transport, name).catch((e: unknown) => {
          if (chosen && name !== chosen) return []
          throw e
        })
      const [read, statuses] = await Promise.all([
        Promise.all(ps.map((x) => readList(x.name).then((rows) => ({ profile: x.name, rows })))),
        liveStatuses(live.transport).catch(() => new Map<string, string>())
      ])
      if (seq !== loadSeq.current) return
      const lists = read.map((l) => ({ profile: l.profile, rows: l.rows.map((r) => ({ ...r, profile: l.profile })) }))
      for (const l of lists) chatMarks.rememberSources(record.id, l.rows)
      // A.7: a pin whose session is gone from a complete load is dropped quietly. Only an
      // unfiltered load reads every list for sure (a filtered one forgives other profiles' errors).
      if (!chosen) {
        const present = new Set(lists.flatMap((l) => l.rows.map((r) => r.id)))
        for (const p of ps) if (p.botChat) present.add(p.botChat.id)
        void chatMarks.prunePins(record.id, present)
      }
      const { byProfile, unattributed } = attributeLive(statuses, ownersOf(lists), knownOwners(live))
      const fresh = unattributed.filter((id) => !notedUnattributed.has(`${record.id}:${id}`))
      if (fresh.length) {
        for (const id of fresh) notedUnattributed.add(`${record.id}:${id}`)
        recordNote(record.id, 'unattributed_live', fresh.length)
      }
      setLists(lists)
      setCachedAt(null)
      lastLoaded.set(record.id, { profiles: ps, lists, status: statuses, at: Date.now() })
      setStatus(statuses)
      setActivity(new Map(ps.map((x) => [x.name, activityOf(byProfile.get(x.name) ?? [])])))
      setWaiting(new Map(ps.map((x) => [x.name, waitingCount(byProfile.get(x.name) ?? [])])))
      setWorking(ps.filter((x) => (byProfile.get(x.name) ?? []).some(isWorkingStatus)).length)
      setError('')
    } catch (e) {
      if (seq === loadSeq.current) setError(errorText(e))
    }
  }, [live, filter, record.id, remember])

  // Reload whenever the gateway (re)announces ready; focus covers the already-open case.
  useEffect(() => live.conn.onReady(() => void load()), [live, load])
  useFocusEffect(
    useCallback(() => {
      if (live.conn.isOpen) void load()
    }, [live, load])
  )

  const setFilter = (name: string) => {
    if (name === filter) return
    if (remember) rememberedFilter.set(record.id, name)
    setFilterState(name)
  }

  /** The list for the current filter (all agents by default), newest first. */
  const sessions = useMemo(() => (lists ? mergeSessions(filter ? lists.filter((l) => l.profile === filter) : lists) : null), [lists, filter])
  /** Every profile's rows, whatever the filter (the face sheet counts per agent). */
  const everySession = useMemo(() => (lists ? mergeSessions(lists) : null), [lists])
  const setSessions = (fn: (cur: HomeSession[] | null) => HomeSession[] | null) =>
    setLists((cur) => {
      if (!cur) return cur
      const keep = new Set((fn(mergeSessions(cur)) ?? []).map((s) => s.id))
      return cur.map((l) => ({ ...l, rows: l.rows.filter((r) => keep.has(r.id)) }))
    })

  const open = (id: string, profile: string) => router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: id, profile } })
  const newChat = (profile: string) => {
    lastNewChat.set(record.id, profile)
    router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: 'new', profile } })
  }
  /** Tapping a face opens that profile's canonical Bot Chat; with none yet, a new chat with it. */
  const openAgent = (x: ProfileSummary) => (x.botChat ? open(x.botChat.id, x.name) : newChat(x.name))

  const archive = async (s: HomeSession) => {
    const params = { session_id: s.id, archived: true, ...(s.profile ? { profile: s.profile } : {}) }
    try {
      await live.transport.request('session.archive', params)
      setSessions((cur) => (cur ? cur.filter((x) => x.id !== s.id) : cur))
      // A.7: archiving unpins the chat and drops it from the continued-by-you set; Undo restores both.
      const was = await chatMarks.forget(record.id, s.id)
      setSnack({
        text: `Archived “${s.title || 'Untitled'}”`,
        action: 'Undo',
        onAction: () => {
          setSnack({ text: '' })
          void live.transport
            .request('session.archive', { ...params, archived: false })
            .then(() => chatMarks.restore(record.id, s.id, was))
            .then(() => load())
            .catch((e) => setSnack({ text: `Couldn't undo: ${errorText(e)}` }))
        }
      })
    } catch (e) {
      setSnack({ text: `Couldn't archive: ${errorText(e)}` })
    }
  }

  /** C-4: pin or unpin on this phone. A 21st pin is refused with "Unpin one first". */
  const togglePin = async (s: Pick<HomeSession, 'id'>, pinned: boolean) => {
    if (pinned) {
      await chatMarks.unpin(record.id, s.id)
      setSnack({ text: 'Unpinned.' })
      return
    }
    const out = await chatMarks.pin(record.id, s.id)
    setSnack({ text: out === 'full' ? `Unpin one first. Up to ${PIN_MAX} chats can be pinned.` : 'Pinned on this phone.' })
  }

  // AC-10: `profile · backend` only for a profile name another paired backend also has.
  const shared = useMemo(() => sharedProfileNames(record.id, new Map([...reg].map(([id, h]) => [id, h.profiles]))), [reg, record.id])
  const labelOf = (x: ProfileSummary) => (shared.has(x.name) ? `${x.displayName} · ${backendName(record)}` : x.displayName)

  const current = profiles?.find((x) => x.name === filter) ?? null
  const fallback = profiles?.find((x) => x.isDefault) ?? profiles?.[0] ?? null
  /** The Bot Chat pin: the filtered agent's, or the default profile's under All agents. */
  const pinOwner = current ?? fallback
  const shown = useMemo(() => (sessions ?? []).filter((s) => matchesQuery(s, query)), [sessions, query])
  const working = profiles ? workingCount : null
  const newChatDefault = (() => {
    const last = lastNewChat.get(record.id)
    if (last && profiles?.some((x) => x.name === last)) return last
    return current?.name ?? fallback?.name ?? ''
  })()

  return {
    profiles,
    activity,
    waiting,
    filter,
    setFilter,
    current,
    pinOwner,
    sessions,
    everySession,
    cachedAt,
    togglePin,
    shown,
    status,
    error,
    query,
    setQuery,
    load,
    open,
    newChat,
    newChatDefault,
    openAgent,
    archive,
    labelOf,
    working
  }
}

export type HomeChatsModel = ReturnType<typeof useHomeChats>
