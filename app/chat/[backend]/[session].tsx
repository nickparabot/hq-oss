/**
 * One chat (PRD F2). Route: /chat/<backendId>/<storedSessionId | "new">?profile=<name>.
 *
 * One primary action, the black circle (composer v2, slice D3c): Send, Steer while a turn runs
 * and there is text (AC-17), Stop while it runs and the field is empty. Queue (AC-18) is a
 * long-press on Steer plus a visible chip; Stop keeps a chip whenever the circle is Steer.
 * Android back (AC-76): an open sheet closes first (Modal onRequestClose), then an expanded row
 * collapses, then the screen pops. The draft is saved as you type, so back never discards it
 * (AC-20e).
 *
 * The list renders ChatRows over displayRows(placeMedia(...)): tool runs collapse into activity
 * groups and agent-delivered files sit on the message that delivered them (PRD F11). A tap on a
 * file opens the viewer (app/media/...), which hands "Go to message" back to this screen.
 */
import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, BackHandler, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'

import { AttachmentError, MAX_ATTACHMENTS, type Attachment } from '../../../src/attachments/attachments'
import { discard, fileIo, pickFile, pickPhoto, takePhoto } from '../../../src/attachments/local'
import { backendStore, clientFor, confirmWithBiometric, registry } from '../../../src/backends'
import type { BackendRecord } from '../../../src/backends/store'
import { listProfiles, modelChoices, slashCatalog, type ModelChoice, type ProfileSummary } from '../../../src/chat/api'
import { DRAFT_MAX_CHARS, newChatKey } from '../../../src/chat/drafts'
import type { HeldRequest } from '../../../src/chat/requests'
import { chatFor, drafts, liveFor, useChatView, useHeldRequests, useLinkStatus } from '../../../src/chat/runtime'
import { OFFLINE_MESSAGES, errorText } from '../../../src/chat/session'
import { EMPTY_CATALOG, filterEntries, isSlash, sendSlash, type HighRisk, type SlashCatalog, type SlashEntry } from '../../../src/chat/slash'
import { displayRows, placeMedia, type DisplayRow } from '../../../src/chat/display'
import { visibleWindow, type SubagentEntry } from '../../../src/chat/transcript'
import { audioSource, chatMedia, mediaAudio } from '../../../src/media/app'
import { isLocal, type ChatMedia } from '../../../src/media/model'
import { closeViewer, openViewer, takeGoTo, viewerKey, type ViewerEntry } from '../../../src/media/viewer'
import { backendName, hostOf } from '../../../src/backends/identity'
import { createLogger } from '../../../src/log'
import { readAloudSetting } from '../../../src/voice/setting'
import { useReadAloud } from '../../../src/settings/read-aloud'
import { mergeDraft, takeHandoff } from '../../../src/share'
import { AgentCapsule, Button, FloatingHeader, IconCircle, Notice, styles as ui, useFloatingHeaderInset } from '../../../src/ui'
import { agentIdentity } from '../../../src/ui/agent-identity'
import type { AvatarState } from '../../../src/ui/agent-avatar'
import { Icon } from '../../../src/ui/icon'
import { AutonomyBanner, ChatRow, ContextMeter, QueueStrip, SubagentStrip, TodoStrip } from '../../../src/ui/chat'
import { AttachmentTray, RecordingBar, SpeakingPill } from '../../../src/ui/composer'
import { composerMode, RunningChips, SendCircle } from '../../../src/ui/composer-v2'
import { MentionPicker } from '../../../src/ui/mentions'
import { haptics } from '../../../src/ui/haptics'
import { MediaGroup } from '../../../src/ui/media'
import { isQuestion, QuestionCard } from '../../../src/ui/question-card'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'
import { copyText } from '../../../src/ui/clipboard'
import { showDialog } from '../../../src/ui/dialog-store'
import { LinkBanner } from '../../../src/ui/link-banner'
import { ago } from '../../../src/backends/registry'
import { PermissionCard, PermissionNeeded, type PermissionKind } from '../../../src/ui/permission'
import { speech, useDictation, useSpeechState } from '../../../src/voice'
import { RequestCard } from '../../../src/ui/decision'
import { ReadOnlyBar, ViewOnlyComposer } from '../../../src/ui/visa-pair'
import { canActOn, canSend as roleCanSend, decidesText } from '../../../src/backends/role'
import { HighRiskSheet, Sheet, SheetRow, openExternal } from '../../../src/ui/sheet'
import { SelectTextReader, type SelectTextTarget } from '../../../src/ui/select-text'
import { stripMediaTags } from '../../../src/media/tags'
import { Toast } from '../../../src/ui/toast'
import { CompatGate } from '../../../src/ui/compat-gate'
import { chatMarks } from '../../../src/home/chat-marks'
import { lastLoaded } from '../../../src/home/loaded-cache'
import {
  buildMentionRoster,
  composeMentioned,
  filterMentions,
  insertMention,
  mentionQuery,
  reconcileMentions,
  shiftMentions,
  type MentionBackend,
  type MentionCandidate,
  type MentionProfile,
  type MentionToken
} from '../../../src/chat/mentions'
import { useKindChip } from '../../../src/home/use-kind-chip'
import { takeProjectStart } from '../../../src/projects/folders'

const log = createLogger('chat-screen')

export default function ChatScreen() {
  const params = useLocalSearchParams<{ backend: string; session: string; profile?: string; project?: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)

  useEffect(() => {
    backendStore
      .get(String(params.backend))
      .then((r) => setRecord(r ?? null))
      .catch(() => setRecord(null))
  }, [params.backend])

  if (record === undefined) return <ActivityIndicator style={screenStyles.spinner} />
  if (!record || record.status !== 'active') {
    return (
      <SafeAreaView style={screenStyles.gone} edges={['bottom', 'left', 'right']}>
        <Notice tone="error">This backend is not paired on this phone any more.</Notice>
      </SafeAreaView>
    )
  }
  const stored = params.session && params.session !== 'new' ? String(params.session) : null
  return (
    <CompatGate record={record}>
      <Chat record={record} profile={String(params.profile ?? '')} storedId={stored} projectId={!stored && typeof params.project === 'string' ? params.project : undefined} />
    </CompatGate>
  )
}

function Chat({ record, profile, storedId, projectId }: { record: BackendRecord; profile: string; storedId: string | null; projectId?: string }) {
  const s = useThemedStyles(chatStyles)
  const headerInset = useFloatingHeaderInset()
  const session = useMemo(
    () =>
      chatFor(
        record,
        profile,
        storedId,
        (stored) => {
          // A new chat's draft lives under the deterministic new-<profile> key until it has an id.
          void drafts.move(record.id, newChatKey(profile), stored)
          router.setParams({ session: stored })
        },
        // D9 (AC-P17): started from a project screen, so it is filed there before the first prompt.
        projectId,
        // D9b (HQ-RS-9): the folder plan the project screen made from a FRESH GET projects, taken
        // once from memory (never from route params or a cache).
        projectId ? takeProjectStart(record.id, profile, projectId) : null
      ),
    // A route param change after creation must not build a second session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [record.id, profile]
  )
  const live = liveFor(record)
  const view = useChatView(session)
  const link = useLinkStatus(live.conn)
  const held = useHeldRequests(live.requests, view.liveId)
  const t = view.transcript
  // Draft key follows the session: new-<profile> until session.create returns the stored id.
  const draftKey = view.storedId ?? newChatKey(profile)
  // D8 (AC-C11): an Automation chat says what started it, one line under the header.
  const kindChipText = useKindChip(record.id, live.transport, link.state === 'open', profile, view.storedId)

  const [text, setText] = useState('')
  const [pages, setPages] = useState(1)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [snack, setSnack] = useState<{ text: string; action?: string; onAction?: () => void }>({ text: '' })
  const [sheet, setSheet] = useState<'none' | 'menu' | 'model' | 'rename' | 'attach'>('none')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const [permission, setPermission] = useState<{ kind: PermissionKind; canAskAgain: boolean; retry: () => void } | null>(null)
  const holdToTalk = useRef(false)
  const [renameText, setRenameText] = useState('')
  const [renameError, setRenameError] = useState('')
  const [models, setModels] = useState<ModelChoice[] | null>(null)
  const [slash, setSlash] = useState<{ entries: SlashEntry[]; catalog: SlashCatalog } | null>(null)
  // B1 @mentions (spec Part B.1): tokens bound at pick time, this backend's profiles, paired backends.
  const [mentions, setMentions] = useState<MentionToken[]>([])
  const [profilesHere, setProfilesHere] = useState<MentionProfile[] | null>(null)
  const [paired, setPaired] = useState<BackendRecord[]>([])
  const [risk, setRisk] = useState<HighRisk | null>(null)
  const riskResolve = useRef<((ok: boolean) => void) | null>(null)
  const [autonomyBusy, setAutonomyBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Drafts: restore once, then save as you type (debounced).
  const restored = useRef(false)
  useEffect(() => {
    let cancelled = false
    // AC-37: an item shared into HQ arrives as a draft for a new chat (never sent by itself).
    const handoff = storedId ? null : takeHandoff(record.id, profile)
    void drafts.get(record.id, draftKey).then((d) => {
      if (cancelled || restored.current) return
      restored.current = true
      if (handoff?.attachments.length) setAttachments(handoff.attachments)
      if (handoff) {
        setText(mergeDraft(d, handoff.text, DRAFT_MAX_CHARS))
        setSnack({ text: 'Shared item added as a draft. Nothing is sent until you tap Send.' })
      } else if (d) {
        setText(d)
        setSnack({ text: 'Restored your unsent message' })
      }
    })
    return () => {
      cancelled = true
    }
    // Restore runs once per screen; later key changes (new → stored) carry the draft via move().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.id])
  useEffect(() => {
    if (!restored.current) return
    const h = setTimeout(() => void drafts.set(record.id, draftKey, text).catch(() => log.warn('draft save failed')), 400)
    return () => clearTimeout(h)
  }, [text, record.id, draftKey])

  // Session toasts → snackbar, from the session's own change callback (not a render effect).
  useEffect(
    () =>
      session.subscribe(() => {
        const toast = session.current.toast
        if (!toast) return
        session.clearToast()
        setSnack({ text: toast })
      }),
    [session]
  )

  // ── A5 voice: dictation into the composer (AC-31), replies read aloud (AC-32) ──
  const dictation = useDictation({
    client: () => clientFor(record),
    profile,
    onTranscript: (said) => {
      if (!said) {
        setSnack({ text: "Didn't catch anything. Try again." })
        return
      }
      // Into the composer for review, never sent by itself.
      setText((cur) => mergeDraft(cur, said, 20000))
    },
    onError: (message) => setSnack({ text: message })
  })
  const askPermission = (e: unknown, retry: () => void): boolean => {
    if (!(e instanceof PermissionNeeded)) return false
    setPermission({ kind: e.kind, canAskAgain: e.canAskAgain, retry })
    return true
  }
  const startDictation = async () => {
    try {
      setPermission(null)
      await dictation.start()
    } catch (e) {
      if (!askPermission(e, () => void startDictation())) setSnack({ text: `Couldn't start recording: ${errorText(e)}` })
    }
  }
  const readAloud = useReadAloud(readAloudSetting)
  const speechState = useSpeechState()
  const spokenFor = useRef<string | null>(null)
  useEffect(() => {
    if (t.running) return
    const last = [...t.items].reverse().find((i) => i.kind === 'assistant')
    if (!last || last.kind !== 'assistant' || last.streaming || !last.text.trim()) return
    // The first look at a chat only records where it is: history is never read out.
    if (spokenFor.current === null) {
      spokenFor.current = last.id
      return
    }
    if (spokenFor.current === last.id) return
    spokenFor.current = last.id
    if (!readAloud || last.end === 'interrupted') return
    speech.speak(clientFor(record), profile, last.text).catch((e) => setSnack({ text: `Couldn't read it aloud: ${errorText(e)}` }))
  }, [t.running, t.items, readAloud, record, profile])
  useEffect(
    () => () => {
      void speech.stop()
    },
    []
  )

  // Subagent elapsed time ticks only while some run.
  useEffect(() => {
    if (!t.subagents.length) return
    const h = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(h)
  }, [t.subagents.length])

  // AC-76: back collapses an expanded row before leaving. Sheets handle back themselves.
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (expandedId) {
          setExpandedId(null)
          return true
        }
        return false
      })
      return () => sub.remove()
    }, [expandedId])
  )

  // Slash catalog, fetched once per chat when the user first types "/".
  const typingSlash = text.startsWith('/') && !text.includes('\n')
  useEffect(() => {
    if (!typingSlash || slash !== null || !live.conn.isOpen) return
    slashCatalog(session.transport, profile, view.liveId)
      .then(setSlash)
      .catch(() => setSlash({ entries: [], catalog: EMPTY_CATALOG }))
  }, [typingSlash, slash, live.conn.isOpen, session, profile, view.liveId])
  const suggestions = typingSlash && slash ? filterEntries(slash.entries, text) : []

  // ── B1 @mentions ────────────────────────────────────────────────────────────────────────────────
  // The roster is what is already on the phone: this backend's `profiles.list` (asked for once,
  // over the socket this chat already has) plus every other paired backend's cached list. Nothing
  // here ever calls another backend: a mention is context, not routing (AC-MN3).
  useEffect(() => {
    let alive = true
    void backendStore
      .list()
      .then((list) => alive && setPaired(list))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])
  const mentionHit = mentionQuery(text)
  const typingMention = mentionHit !== null
  useEffect(() => {
    if (!typingMention || profilesHere !== null || !live.conn.isOpen) return
    listProfiles(session.transport)
      .then((ps: ProfileSummary[]) => setProfilesHere(ps.map((x) => ({ name: x.name, displayName: x.displayName, isDefault: x.isDefault }))))
      .catch(() => setProfilesHere([]))
  }, [typingMention, profilesHere, live.conn.isOpen, session])
  const mentionBackends: MentionBackend[] = useMemo(
    () =>
      paired.map((b) => ({
        id: b.id,
        host: hostOf(b.origin),
        name: backendName(b),
        profiles:
          b.id === record.id
            ? (profilesHere ?? [])
            : (lastLoaded.get(b.id)?.profiles ?? registry.get(b.id).profiles.map((name) => ({ name, displayName: name })))
      })),
    [paired, record.id, profilesHere]
  )
  const roster = useMemo(() => (mentionBackends.length ? buildMentionRoster(mentionBackends, record.id) : []), [mentionBackends, record.id])
  const mentionMatches = mentionHit ? filterMentions(roster, mentionHit.typed) : []
  const pickMention = (c: MentionCandidate) => {
    if (!mentionHit) return
    const picked = insertMention(text, mentionHit, c)
    setText(picked.text)
    setMentions((cur) => reconcileMentions([...cur, picked.token], picked.text))
    haptics.tick()
  }
  // Typing inside a picked handle turns it into plain text and drops its token (RC-4). An edit
  // anywhere else only moves the handle's span, so a mention survives an earlier insertion.
  const onComposerChange = (v: string) => {
    setText(v)
    setMentions((cur) => reconcileMentions(shiftMentions(cur, text, v), v))
  }

  // High-risk confirm sheet (R-A3-1): resolves false on Cancel / back / leaving the screen.
  useEffect(
    () => () => {
      riskResolve.current?.(false)
      riskResolve.current = null
    },
    []
  )
  const holdToConfirm = (r: HighRisk) =>
    new Promise<boolean>((resolve) => {
      riskResolve.current?.(false)
      riskResolve.current = resolve
      setRisk(r)
    })
  const settleRisk = (ok: boolean) => {
    const resolve = riskResolve.current
    riskResolve.current = null
    setRisk(null)
    resolve?.(ok)
  }

  const runSlashCommand = async (body: string) => {
    session.notice(body)
    const out = await sendSlash(body, {
      rpc: session.transport,
      profile,
      catalog: async () => {
        if (slash && slash.catalog !== EMPTY_CATALOG) return slash.catalog
        try {
          const fresh = await slashCatalog(session.transport, profile, view.liveId)
          setSlash(fresh)
          return fresh.catalog
        } catch {
          return EMPTY_CATALOG
        }
      },
      autonomy: () => session.current.transcript.autonomy,
      sessionId: () => session.liveSession(),
      hasApprovalKey: record.approvalKey,
      holdToConfirm,
      biometric: (r) => confirmWithBiometric(record, `slash:${r.action}`, r.title, 'Confirm with your fingerprint or face')
    })
    if (out.kind === 'cancelled') {
      session.notice(`${body}: cancelled. Nothing was sent.`)
      setText(body)
      return
    }
    if (out.kind === 'output' && out.autonomy) session.applyAutonomy(out.autonomy)
    if (out.kind === 'send') await session.send(out.text)
    else if (out.kind === 'prefill') setText(out.text)
    else session.notice(out.text, out.kind === 'error' ? 'error' : 'info')
  }

  const turnOffAutonomy = async () => {
    setAutonomyBusy(true)
    try {
      if (await session.autonomyOff()) setSnack({ text: 'Autonomy off: commands ask again' })
    } finally {
      setAutonomyBusy(false)
    }
  }

  // ── PRD F11: the chat's agent files (M1 manifest), placed on the messages that delivered them ──
  const media = useMemo(() => (view.storedId ? chatMedia(record, profile, view.storedId) : null), [record, profile, view.storedId])
  const mediaVersion = useSyncExternalStore(
    (fn) => (media ? media.subscribe(fn) : () => undefined),
    () => media?.snapshot ?? 0
  )
  useEffect(() => {
    if (!media) return
    void media.refresh()
    return () => media.dispose()
  }, [media])
  // AC-M24: a turn that ends may have delivered files; re-read the manifest.
  const wasRunning = useRef(t.running)
  useEffect(() => {
    if (wasRunning.current && !t.running) void media?.turnEnded()
    wasRunning.current = t.running
  }, [t.running, media])
  const agentName = agentIdentity(profile).name || 'Agent'
  const backendLabel = backendName(record)

  const onCopy = useCallback((value: string) => {
    copyText(value, () => setSnack({ text: 'Copied' })).catch(() => setSnack({ text: "Couldn't copy" }))
  }, [])
  const onToggle = useCallback((id: string) => setExpandedId((cur) => (cur === id ? null : id)), [])
  const onToggleGroup = useCallback(
    (id: string) =>
      setOpenGroups((cur) => {
        const next = new Set(cur)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }),
    []
  )

  const win = visibleWindow(t.items, pages)
  const rows = useMemo(
    () => displayRows(win.items, placeMedia(win.items, media?.all ?? [])),
    // mediaVersion: the controller's manifest changed (same controller object).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [win.items, media, mediaVersion]
  )
  const data = useMemo(() => [...rows].reverse(), [rows])

  // The viewer gets every file the list shows, in order, and starts at the one tapped (AC-M7).
  const viewerSid = view.storedId ?? 'new'
  const openMedia = useCallback(
    (m: ChatMedia, key: string) => {
      const entries: ViewerEntry[] = []
      for (const r of rows) {
        const list: readonly ChatMedia[] = r.kind === 'assistant' || r.kind === 'media' ? r.media : r.kind === 'user' ? (r.item.attachments ?? []) : []
        for (const x of list) if (isLocal(x) || x.available) entries.push({ media: x, anchorId: r.id })
      }
      if (!entries.length) entries.push({ media: m, anchorId: '' })
      const start = Math.max(0, entries.findIndex((e) => viewerKey(e.media) === key))
      openViewer({ backendId: record.id, storedId: viewerSid, profile, sender: agentName, entries, start })
      router.push({ pathname: '/media/[backend]/[session]', params: { backend: record.id, session: viewerSid, profile } })
    },
    [rows, record.id, viewerSid, profile, agentName]
  )
  const renderMedia = useCallback(
    (list: ChatMedia[], side: 'agent' | 'user') => (
      <MediaGroup
        media={list}
        side={side}
        sender={side === 'user' ? 'You' : agentName}
        backendLabel={backendLabel}
        controller={media}
        onOpen={openMedia}
        audio={mediaAudio}
        openAudio={(m, k) => audioSource(media, m, k)}
      />
    ),
    [agentName, backendLabel, media, openMedia]
  )
  // D7c: the full-screen "Select text" reader, and the long-press menu of the user's own message.
  const [reader, setReader] = useState<SelectTextTarget | null>(null)
  const [userMenu, setUserMenu] = useState<string | null>(null)
  const handlers = useMemo(
    () => ({ onLink: openExternal, onCopy, expandedId, onToggle, openGroups, onToggleGroup, renderMedia, onSelectText: setReader, onUserMessage: setUserMenu }),
    [onCopy, expandedId, onToggle, openGroups, onToggleGroup, renderMedia, setReader, setUserMenu]
  )

  // "Go to message" from the viewer: scroll to the row once this screen is back in focus.
  const listRef = useRef<FlatList<DisplayRow>>(null)
  useFocusEffect(
    useCallback(() => {
      const id = takeGoTo(record.id, viewerSid)
      if (!id) return
      const i = data.findIndex((r) => r.id === id)
      if (i < 0) return
      const h = setTimeout(() => listRef.current?.scrollToIndex({ index: i, viewPosition: 0.5, animated: true }), 50)
      return () => clearTimeout(h)
    }, [record.id, viewerSid, data])
  )
  useEffect(() => () => closeViewer(), [])

  // Sent attachments stay on disk while this chat is open: the user's bubbles show them (AC-M17).
  const sentRef = useRef<Attachment[]>([])
  useEffect(() => {
    const sent = sentRef.current
    return () => {
      for (const a of sent) discard(a)
    }
  }, [])
  const connected = link.state === 'open'
  const running = t.running

  const clearComposer = () => {
    setText('')
    setMentions([])
    void drafts.set(record.id, draftKey, '')
  }

  const removeAttachment = (id: string) => {
    setAttachments((cur) => {
      const gone = cur.find((a) => a.id === id)
      if (gone) discard(gone)
      return cur.filter((a) => a.id !== id)
    })
  }

  const addAttachment = async (source: 'camera' | 'photo' | 'file') => {
    setSheet('none')
    if (attachments.length >= MAX_ATTACHMENTS) {
      setSnack({ text: `Up to ${MAX_ATTACHMENTS} attachments per message.` })
      return
    }
    try {
      setPermission(null)
      const a = source === 'camera' ? await takePhoto() : source === 'photo' ? await pickPhoto() : await pickFile()
      if (a) setAttachments((cur) => [...cur, a])
    } catch (e) {
      if (askPermission(e, () => void addAttachment(source))) return
      setSnack({ text: e instanceof AttachmentError ? e.message : `Couldn't attach that: ${errorText(e)}` })
    }
  }

  /** AC-35/36/38: upload, then send. A failure keeps the draft and the attachments, with Retry. */
  const sendAttachments = async () => {
    const body = text.trim()
    if (!attachments.length || !connected || sending || running) return
    if (isSlash(body)) {
      setSnack({ text: 'Slash commands go without attachments. Remove them first.' })
      return
    }
    // B1: the note goes with the text, not with the files.
    const wire = composeMentioned(text, mentions)
    setSending(true)
    haptics.tick()
    const batch = attachments.map((a) => ({ ...a, status: 'ready' as const, error: undefined }))
    setAttachments(batch)
    try {
      const r = await session.sendWithAttachments(wire, batch, {
        io: fileIo,
        onStatus: (id, status, error) => setAttachments((cur) => cur.map((a) => (a.id === id ? { ...a, status, error } : a)))
      })
      if (r.ok) {
        // Discarded when the chat closes, not now: the sent bubble still shows them.
        sentRef.current.push(...batch)
        setAttachments([])
        clearComposer()
      } else {
        setAttachments((cur) => cur.map((a) => (a.status === 'done' || a.status === 'uploading' ? { ...a, status: 'ready' } : a)))
        setSnack({ text: r.message, action: 'Retry', onAction: () => void sendAttachments() })
      }
    } finally {
      setSending(false)
    }
  }

  const send = async () => {
    if (attachments.length && !running) {
      await sendAttachments()
      return
    }
    const body = text.trim()
    if (!body || !connected) return
    if (isSlash(body)) {
      clearComposer()
      await runSlashCommand(body)
      return
    }
    haptics.tick()
    // B1 (spec Part B.1): the text goes to the CURRENT agent, with one identification note at the
    // end when something was picked. Nothing is sent to the mentioned agent.
    const wire = composeMentioned(text, mentions)
    const picked = mentions
    clearComposer()
    if (running) {
      const outcome = await session.steer(wire)
      if (outcome === 'rejected') {
        setText(body)
        setMentions(picked)
      }
    } else {
      const ok = await session.send(wire)
      if (!ok) {
        setText(body)
        setMentions(picked)
      }
    }
  }

  const queue = () => {
    const body = text.trim()
    if (!body) return
    if (isSlash(body)) {
      setSnack({ text: 'Slash commands run right away. Send it instead.' })
      return
    }
    session.enqueue(composeMentioned(text, mentions))
    clearComposer()
  }

  const stop = () => void session.interrupt()

  // AC-19: inline cards follow the Inbox's rules. Deny / Cancel is one tap; Review opens the
  // decision screen (approve = hold + Class 3 there, never here).
  const requestActions = {
    onRefuse: (r: HeldRequest) => {
      void live.requests.refuse(r.id).then((out) => out === 'delivered' && setSnack({ text: r.kind === 'approval' ? 'Denied.' : 'Cancelled.' }))
    },
    // `agent` only names the asker on the decision screen (D4); it changes nothing that can be answered.
    onReview: (r: HeldRequest) => router.push({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: `req:${r.id}`, ...(profile ? { agent: profile } : {}) } }),
    onQuick: (r: HeldRequest, choice: string) => {
      const qid = r.clarify?.questions[0]?.qid
      if (qid) void live.requests.answerClarify(r.id, { [qid]: choice }).then((out) => out === 'delivered' && setSnack({ text: 'Answered.' }))
    }
  }

  const stopSubagent = (s: SubagentEntry) => {
    showDialog('Stop this subagent?', s.goal, [
      { text: 'Keep running', style: 'cancel' },
      {
        text: 'Stop',
        style: 'destructive',
        onPress: () =>
          void session
            .stopSubagent(s.id)
            .then((found) => setSnack({ text: found ? 'Subagent stopped' : 'That subagent already finished' }))
            .catch((e) => setSnack({ text: errorText(e) }))
      }
    ])
  }

  const openModels = () => {
    setSheet('model')
    setModels(null)
    modelChoices(session.transport, profile, view.liveId)
      .then(setModels)
      .catch((e) => {
        setModels([])
        setSnack({ text: `Couldn't load models: ${errorText(e)}` })
      })
  }

  const pickModel = async (m: ModelChoice, confirmed = false) => {
    try {
      const r = await session.setModel(m.provider, m.model, confirmed)
      if (r.confirm) {
        showDialog('Switch model?', r.confirm, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Switch', onPress: () => void pickModel(m, true) }
        ])
        return
      }
      setSheet('none')
      setSnack({ text: r.deferred ? `${m.model} applies from the next turn` : r.warning || `This chat now uses ${m.model}` })
    } catch (e) {
      setSnack({ text: `Couldn't switch: ${errorText(e)}` })
    }
  }

  const doRename = async () => {
    const r = await session.rename(renameText)
    if (r.ok) {
      setSheet('none')
      setRenameError('')
    } else setRenameError(r.message)
  }

  const doBranch = async () => {
    setSheet('none')
    try {
      const id = await session.branch()
      router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: id, profile } })
    } catch (e) {
      setSnack({ text: `Couldn't branch: ${errorText(e)}` })
    }
  }

  const doArchive = async () => {
    setSheet('none')
    try {
      await session.setArchived(true)
      // A.7: archiving unpins the chat and drops it from the continued-by-you set.
      if (view.storedId) void chatMarks.forget(record.id, view.storedId)
      router.back()
    } catch (e) {
      setSnack({ text: `Couldn't archive: ${errorText(e)}` })
    }
  }

  const canSend = connected && !sending && dictation.state === 'idle' && (running ? !!text.trim() : !!text.trim() || attachments.length > 0)
  const mode = composerMode(running, !!text.trim())
  const title = t.title || (view.storedId ? 'Chat' : 'New chat')
  const waiting = held.length > 0
  const avatarState: AvatarState = waiting ? 'waiting' : running ? 'working' : 'idle'
  const capsuleStatus = [waiting ? 'Waiting on you' : running ? 'Working' : '', title].filter(Boolean).join(' · ')
  const recording = dictation.state === 'recording'
  const openRename = () => {
    if (!view.liveId) return
    setRenameText(t.title)
    setRenameError('')
    setSheet('rename')
  }
  return (
    <SafeAreaView style={s.screen} edges={['bottom', 'left', 'right']}>
      <Stack.Screen options={{ title, headerShown: false }} />
      <KeyboardAvoidingView behavior="padding" automaticOffset style={[s.flex, { paddingTop: headerInset }]}>
        <View style={[s.meterRow, kindChipText || view.folderLabel ? s.meterRowChip : null]}>
          {kindChipText ? (
            <View style={s.kindChip} testID="chat-kind-chip">
              <Text style={s.kindChipText} numberOfLines={1}>
                {kindChipText}
              </Text>
            </View>
          ) : view.folderLabel ? (
            // D9b (C.5 folder chip): this chat started in the project's linked folder.
            <View style={[s.kindChip, s.folderChip]} testID="chat-folder-chip" accessible accessibilityLabel={`Working in the ${view.folderLabel} folder`}>
              <Icon name="folder" size="sm" color="ink2" />
              <Text style={s.kindChipText} numberOfLines={1}>
                {view.folderLabel}
              </Text>
            </View>
          ) : null}
          <ContextMeter usage={t.usage} />
        </View>
        {view.folderNotice ? (
          // AC-P18 / RC-C6: shown here only; never part of a prompt or any request.
          <View style={s.folderNotice} testID="chat-folder-notice">
            <Notice>{view.folderNotice}</Notice>
          </View>
        ) : null}
        {link.state !== 'open' && link.state !== 'idle' ? <LinkBanner status={link} onRetry={() => live.conn.resume()} /> : null}
        <AutonomyBanner yolo={t.autonomy.yolo} approvalMode={t.autonomy.approvalMode} profile={profile} busy={autonomyBusy || !connected} onTurnOff={() => void turnOffAutonomy()} />
        {view.cachedAt ? <Notice>Offline copy from {ago(view.cachedAt, now)}: the last {OFFLINE_MESSAGES} messages, read-only until HQ reconnects.</Notice> : null}
        {view.loadError ? (
          <View style={s.loadError}>
            <Notice tone="error">Couldn&apos;t open this chat: {view.loadError}</Notice>
            <Button title="Retry" onPress={() => void session.open()} />
          </View>
        ) : null}
        {view.loading && !t.items.length ? (
          <TranscriptSkeleton />
        ) : (
          <View style={s.flex}>
            <FlatList
              inverted
              ref={listRef}
              data={data}
              keyExtractor={(r: DisplayRow) => r.id}
              renderItem={({ item }) => <ChatRow row={item} h={handlers} />}
              contentContainerStyle={s.list}
              keyboardShouldPersistTaps="handled"
              onScrollToIndexFailed={(e) => listRef.current?.scrollToOffset({ offset: e.averageItemLength * e.index, animated: true })}
              ListFooterComponent={
                win.hiddenBefore > 0 ? (
                  <Pressable onPress={() => setPages(pages + 1)} accessibilityRole="button" accessibilityLabel="Show earlier messages" style={s.earlier}>
                    <Text style={s.earlierText}>Show earlier ({win.hiddenBefore})</Text>
                  </Pressable>
                ) : undefined
              }
            />
            {/* A.8: outside the inverted list, not a child of it. RN inverts the list with a 180°
                rotation on Android (scale: -1) and the empty state's own counter-flip replaced it,
                so the text came out mirrored left-to-right (Kuda, 2026-11-13). */}
            {!view.loading && !data.length ? (
              <View style={s.empty} pointerEvents="none" testID="chat-empty">
                <Text style={s.emptyTitle}>Start a chat with {profile || 'the default profile'}</Text>
                <Text style={s.emptyBody}>Type below. Start with / for commands.</Text>
              </View>
            ) : null}
          </View>
        )}

        {held.map((r) =>
          isQuestion(r) ? (
            <QuestionCard
              key={r.id}
              req={r}
              actions={requestActions}
              profile={profile}
              backendLabel={backendLabel}
              readOnlyText={canActOn(record, r.kind, r.tier) ? undefined : decidesText(record)}
            />
          ) : (
            <RequestCard key={r.id} req={r} actions={requestActions} readOnlyText={canActOn(record, r.kind, r.tier) ? undefined : decidesText(record)} />
          )
        )}
        <SubagentStrip subagents={t.subagents} now={now} onStop={stopSubagent} />
        <TodoStrip todos={t.todos} />
        <QueueStrip queue={view.queue} serverQueued={t.serverQueued} onDelete={(id) => session.removeQueued(id)} />
        {t.status ? <Text style={s.status}>{t.status}</Text> : null}

        {mentionMatches.length ? <MentionPicker rows={mentionMatches} onPick={pickMention} /> : null}

        {suggestions.length ? (
          <View style={s.suggest}>
            {suggestions.map((x) => (
              <Pressable key={x.name} onPress={() => setText(`/${x.name} `)} accessibilityRole="button" accessibilityLabel={`/${x.name}: ${x.description}`} style={s.suggestRow}>
                <Text style={s.suggestName}>/{x.name}</Text>
                <Text style={s.suggestBody} numberOfLines={1}>
                  {x.description}
                  {x.disposition === 'advanced' ? ' · advanced' : ''}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {speechState !== 'idle' ? <SpeakingPill loading={speechState === 'loading'} onStop={() => void speech.stop()} /> : null}
        {permission ? (
          <PermissionCard
            kind={permission.kind}
            canAskAgain={permission.canAskAgain}
            onAsk={() => {
              const retry = permission.retry
              setPermission(null)
              retry()
            }}
            onClose={() => setPermission(null)}
          />
        ) : null}
        {/* HQ D11 (spec Flow 4, SR-45): a viewer reads; the connector refuses everything else. */}
        {roleCanSend(record) ? null : (
          <View style={s.readOnly}>
            <ReadOnlyBar />
          </View>
        )}
        <View style={s.composer}>
          {roleCanSend(record) ? (
            <>
          <AttachmentTray items={attachments} onRemove={removeAttachment} disabled={sending} />
          {running && attachments.length ? <Text style={s.note}>Attachments go with your next message, when the agent is idle.</Text> : null}
          <RecordingBar state={dictation.state} elapsedMs={dictation.elapsedMs} onStop={() => void dictation.stop()} onCancel={() => void dictation.cancel()} />
          <RunningChips mode={mode} onQueue={queue} onStop={stop} />
          <View style={s.composerRow}>
            <IconCircle icon="plus" variant="secondary" onPress={() => setSheet('attach')} disabled={sending || dictation.state !== 'idle'} accessibilityLabel="Attach a photo or file" testID="attach" />
            <View style={s.pill}>
              <TextInput
                value={text}
                onChangeText={onComposerChange}
                placeholder={running ? 'Steer the agent, or queue a message' : 'Message'}
                placeholderTextColor={s.placeholder.color}
                multiline
                style={s.input}
                accessibilityLabel="Message"
                maxLength={20000}
              />
              <Pressable
                onPress={() => {
                  if (holdToTalk.current) return
                  if (dictation.state === 'recording') void dictation.stop()
                  else if (dictation.state === 'idle') void startDictation()
                }}
                onLongPress={() => {
                  if (dictation.state !== 'idle') return
                  holdToTalk.current = true
                  void startDictation()
                }}
                onPressOut={() => {
                  if (!holdToTalk.current) return
                  holdToTalk.current = false
                  void dictation.stop()
                }}
                delayLongPress={350}
                disabled={dictation.state === 'transcribing' || sending}
                accessibilityRole="button"
                accessibilityLabel={recording ? 'Stop dictation' : 'Dictate. Tap to start and stop, or hold to talk'}
                accessibilityState={{ selected: recording }}
                style={[s.mic, recording && s.micOn]}
                testID="dictate"
              >
                {recording ? <Icon name="stop" color="onPrimary" filled size="sm" /> : <Icon name="mic" color="ink2" />}
              </Pressable>
            </View>
            <SendCircle mode={mode} disabled={mode === 'stop' ? false : !canSend} busy={sending} onPress={mode === 'stop' ? stop : () => void send()} onQueue={queue} />
          </View>
            </>
          ) : (
            <ViewOnlyComposer />
          )}
        </View>
      </KeyboardAvoidingView>

      <FloatingHeader
        leading="back"
        onLeading={() => router.back()}
        center={
          <Pressable onPress={openRename} accessibilityRole="button" accessibilityLabel={`${title}. Rename`} style={s.capsuleHit} testID="chat-title">
            <AgentCapsule profile={profile} name={agentName} status={capsuleStatus} state={avatarState} />
          </Pressable>
        }
        actions={[{ icon: 'more', accessibilityLabel: 'Chat options', onPress: () => setSheet('menu'), testID: 'chat-options' }]}
      />

      <Toast text={snack.text} action={snack.action} onAction={snack.onAction} onHide={() => setSnack({ text: '' })} />

      <Sheet visible={sheet === 'menu'} onClose={() => setSheet('none')} title="Chat options">
        <SheetRow label="Model" detail={t.model ? `${t.model} (this chat only)` : 'This chat only'} onPress={openModels} />
        <SheetRow
          label="Rename"
          onPress={() => {
            setRenameText(t.title)
            setRenameError('')
            setSheet('rename')
          }}
        />
        <SheetRow label="Branch" detail="Copy this chat into a new one" onPress={() => void doBranch()} />
        {view.storedId ? <SheetRow label="Archive" detail="Hide from the list. Messages are kept." onPress={() => void doArchive()} danger /> : null}
      </Sheet>

      <Sheet visible={sheet === 'attach'} onClose={() => setSheet('none')} title="Attach">
        <SheetRow label="Take photo" detail="Camera" onPress={() => void addAttachment('camera')} />
        <SheetRow label="Choose photo" detail="From your gallery" onPress={() => void addAttachment('photo')} />
        <SheetRow label="Choose file" detail="PDF up to 50 MB, other files up to 25 MB" onPress={() => void addAttachment('file')} />
      </Sheet>

      <Sheet visible={sheet === 'model'} onClose={() => setSheet('none')} title="Model for this chat" scroll={false}>
        {models === null ? <ActivityIndicator style={s.sheetSpinner} /> : null}
        {models && !models.length ? <Text style={s.sheetEmpty}>No models available.</Text> : null}
        <FlatList
          data={models ?? []}
          keyExtractor={(m) => `${m.provider}/${m.model}`}
          renderItem={({ item }) => <SheetRow label={item.model} detail={item.providerName} selected={item.model === t.model || item.current} onPress={() => void pickModel(item)} />}
        />
      </Sheet>

      <Sheet visible={sheet === 'rename'} onClose={() => setSheet('none')} title="Rename chat">
        <TextInput
          value={renameText}
          onChangeText={(v) => {
            setRenameText(v)
            setRenameError('')
          }}
          autoFocus
          placeholder="Title"
          placeholderTextColor={s.placeholder.color}
          style={[ui.input, s.renameInput, renameError ? s.renameInputError : null]}
          accessibilityLabel="Chat title"
          maxLength={120}
          onSubmitEditing={() => void doRename()}
        />
        {renameError ? (
          <Text style={s.renameError} accessibilityRole="alert">
            {renameError}
          </Text>
        ) : null}
        <View style={s.gap} />
        <Button title="Save" onPress={() => void doRename()} disabled={!renameText.trim()} />
      </Sheet>
      <Sheet visible={userMenu !== null} onClose={() => setUserMenu(null)} title="Message">
        <SheetRow
          label="Copy"
          onPress={() => {
            const v = userMenu
            setUserMenu(null)
            if (v) onCopy(stripMediaTags(v))
          }}
        />
        <SheetRow
          label="Select text"
          detail="Pick any part of the message"
          onPress={() => {
            const v = userMenu
            setUserMenu(null)
            if (v) setReader({ text: v, markdown: false })
          }}
        />
      </Sheet>
      <SelectTextReader target={reader} onClose={() => setReader(null)} />
      {risk ? <HighRiskSheet title={risk.title} effect={risk.effect} onConfirm={() => settleRisk(true)} onCancel={() => settleRisk(false)} /> : null}
    </SafeAreaView>
  )
}

function TranscriptSkeleton() {
  const s = useThemedStyles(chatStyles)
  return (
    <View style={s.skeleton} accessibilityLabel="Loading the chat" accessible>
      {[0.55, 0.8, 0.4, 0.7].map((w, i) => (
        <View key={i} style={[s.skeletonBubble, { alignSelf: i % 2 ? 'flex-start' : 'flex-end', width: `${w * 100}%` }]} />
      ))}
    </View>
  )
}

const screenStyles = StyleSheet.create({
  spinner: { marginTop: 48 },
  gone: { flex: 1, padding: 20 }
})

const chatStyles = (t: Theme) =>
  StyleSheet.create({
    screen: { ...ui.screen, backgroundColor: t.colors.canvas },
    flex: { flex: 1 },
    meterRow: { flexDirection: 'row', justifyContent: 'flex-end', paddingHorizontal: t.space.md },
    meterRowChip: { justifyContent: 'space-between', alignItems: 'center', gap: t.space.sm },
    kindChip: { flexShrink: 1, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs, borderRadius: t.radius.pill, backgroundColor: t.colors.surface },
    kindChipText: { ...t.type.caption, color: t.colors.ink2 },
    folderChip: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    folderNotice: { paddingHorizontal: t.space.md },
    loadError: { padding: t.space.md, gap: t.space.sm },
    list: { paddingHorizontal: t.space.sm, paddingVertical: t.space.xs },
    // A.8: an overlay under the list, never a child of the inverted list (that is what mirrored it).
    empty: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: t.space.lg, gap: t.space.xs },
    emptyTitle: { ...t.type.bodyMedium, color: t.colors.ink },
    emptyBody: { ...t.type.callout, color: t.colors.ink2 },
    earlier: { minHeight: t.size.tap, alignItems: 'center', justifyContent: 'center' },
    earlierText: { ...t.type.calloutMedium, color: t.colors.ink },
    status: { ...t.type.caption, color: t.colors.ink2, paddingHorizontal: t.space.md, paddingBottom: t.space.xxs },
    suggest: { borderRadius: t.radius.inner, marginHorizontal: t.space.sm, marginBottom: t.space.xs, maxHeight: 280, overflow: 'hidden', backgroundColor: t.colors.surface },
    suggestRow: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.sm },
    suggestName: { ...t.type.bodyMedium, color: t.colors.ink },
    suggestBody: { ...t.type.callout, color: t.colors.ink2, flex: 1 },
    composer: { paddingHorizontal: t.space.sm, paddingTop: t.space.xs, paddingBottom: t.space.xs, gap: t.space.xs },
    readOnly: { paddingHorizontal: t.space.sm, paddingTop: t.space.xs },
    note: { ...t.type.caption, color: t.colors.ink2 },
    composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: t.space.xs },
    // The pill: the input and the mic inside one floating capsule (README §5.6).
    pill: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'flex-end',
      minHeight: t.size.tap,
      borderRadius: t.radius.card,
      backgroundColor: t.colors.float,
      paddingLeft: t.space.md,
      ...(t.scheme === 'light' ? t.shadow.float : null)
    },
    input: { ...t.type.body, color: t.colors.ink, flex: 1, minHeight: t.size.tap, maxHeight: 160, paddingVertical: t.space.sm },
    placeholder: { color: t.colors.ink2 },
    mic: { width: t.size.tap, height: t.size.tap, borderRadius: t.radius.circle(t.size.tap), alignItems: 'center', justifyContent: 'center' },
    micOn: { backgroundColor: t.colors.risk },
    capsuleHit: { minHeight: t.size.tap, justifyContent: 'center', maxWidth: '100%' },
    sheetSpinner: { margin: t.space.lg },
    sheetEmpty: { ...t.type.callout, color: t.colors.ink2, padding: t.space.sm },
    renameInput: { color: t.colors.ink, borderColor: t.colors.hairline },
    renameInputError: { borderColor: t.colors.risk },
    renameError: { ...t.type.callout, color: t.colors.risk, marginTop: t.space.xs },
    gap: { height: t.space.sm },
    skeleton: { flex: 1, padding: t.space.md, gap: t.space.sm, justifyContent: 'flex-end' },
    skeletonBubble: { height: 44, borderRadius: t.radius.inner, backgroundColor: t.colors.surface }
  })
