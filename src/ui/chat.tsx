/**
 * Chat building blocks (AC-15..AC-20d), "HQ quiet" (slice D3, README §5.6, mockup 02).
 *
 *  - Ink bubbles for the user, surface bubbles for the agent, no tails, no outlines.
 *  - Tool calls collapse into one Thinking line per run: a spinner and the step in flight while it
 *    runs, "Thought for 1m 40s" once it is over. A tap opens the per-tool rows (each still expands
 *    to its args and result), so a long run never pushes the conversation away.
 *  - Reasoning stays collapsed. Agent-delivered files render inside the reply that delivered them
 *    (PRD F11), through the `renderMedia` slot the screen fills in.
 *
 * 48 dp targets, every control labelled (AC-60). Colours and type come from the theme only.
 */
import { memo, useEffect, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { activityHead, durationText, type DisplayRow } from '../chat/display'
import type { QueuedEntry } from '../chat/session'
import { toolLabel } from '../chat/tool-summary'
import type { AssistantItem, NoticeItem, SubagentEntry, TodoEntry, ToolItem, TranscriptItem, UserItem, UsageView } from '../chat/transcript'
import { isLocal, withoutAttachmentLines, type ChatMedia } from '../media/model'
import { stripMediaTags } from '../media/tags'
import type { MediaItem } from '../media/wire'
import { FadeIn } from './enter'
import { ChartCard } from './chart'
import { Icon, type IconName } from './icon'
import { paletteFor, useThemedStyles, type Theme } from './theme'
import { Markdown } from './markdown'
import { MentionedChip } from './mentions'
import type { SelectTextTarget } from './select-text'

export interface RowHandlers {
  onLink: (url: string) => void
  onCopy: (text: string) => void
  /** The one expanded row (a tool's detail or a reply's reasoning); back collapses it first. */
  expandedId: string | null
  onToggle: (id: string) => void
  /** Activity groups showing their per-tool detail. */
  openGroups?: ReadonlySet<string>
  onToggleGroup?: (id: string) => void
  /** Renders a message's files (agent-delivered or the user's own), aligned to its side. */
  renderMedia?: (media: ChatMedia[], side: 'agent' | 'user', anchorId: string) => ReactNode
  /** D7c: open the full-screen "Select text" reader for one message. */
  onSelectText?: (target: SelectTextTarget) => void
  /**
   * D7c: long-press on the user's own bubble opens its menu (Copy, Select text). When wired, the
   * bubble's text is no longer natively selectable: Android would start a selection and open the
   * menu on the same long-press. Selection lives in the reader instead, for the whole message.
   */
  onUserMessage?: (text: string) => void
}

function UserBubble({ item, h, s }: { item: UserItem; h: RowHandlers; s: Styles }) {
  const own = item.attachments?.length ? h.renderMedia?.(item.attachments, 'user', item.id) : null
  // The tiles name the files, so the "Image: cat.jpg" lines of the stored text are not repeated.
  const text = item.attachments?.length ? withoutAttachmentLines(item.text, item.attachments.filter(isLocal)) : item.text
  return (
    <View style={s.userWrap}>
      {item.steer ? <Text style={[s.meta, s.metaEnd]}>Steer</Text> : null}
      {own}
      {text && h.onUserMessage ? (
        <Pressable
          onLongPress={() => h.onUserMessage?.(text)}
          // AC-60: a labelled control. The label is the message itself, so it still reads as before.
          accessibilityRole="button"
          accessibilityLabel={text}
          accessibilityHint="Long-press to copy or select text"
          accessibilityActions={[{ name: 'longpress', label: 'Copy or select text' }]}
          onAccessibilityAction={(e) => {
            if (e.nativeEvent.actionName === 'longpress') h.onUserMessage?.(text)
          }}
          style={({ pressed }) => [s.user, item.sending && s.sending, pressed && s.userPressed]}
          testID="user-bubble"
        >
          <Text style={s.userText}>{text}</Text>
        </Pressable>
      ) : text ? (
        <View style={[s.user, item.sending && s.sending]}>
          <Text selectable style={s.userText}>
            {text}
          </Text>
        </View>
      ) : null}
      {/* B1 (spec Part B.1): what this message named. The raw note never reaches the transcript. */}
      {item.mentions?.length ? <MentionedChip mentions={item.mentions} /> : null}
      {item.sending ? <Text style={[s.meta, s.metaEnd]}>Sending…</Text> : null}
    </View>
  )
}

function AssistantBubble({ item, media, h, s }: { item: AssistantItem; media: MediaItem[]; h: RowHandlers; s: Styles }) {
  const open = h.expandedId === `${item.id}:r`
  // AC-M1 / SR-MC-1: delivery tags and their paths never reach the screen or the clipboard.
  const text = stripMediaTags(item.text)
  return (
    <View style={s.assistantWrap}>
      {item.reasoning ? (
        <Pressable
          onPress={() => h.onToggle(`${item.id}:r`)}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={open ? 'Hide reasoning' : 'Show reasoning'}
          style={s.reasoningHead}
        >
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size="sm" color="ink2" />
          <Text style={s.quiet}>Reasoning{item.streaming && !item.text ? '…' : ''}</Text>
        </Pressable>
      ) : null}
      {open ? (
        <View style={s.reasoningBox}>
          <Text selectable style={s.reasoning}>
            {stripMediaTags(item.reasoning)}
          </Text>
        </View>
      ) : null}
      {text || (item.streaming && !item.reasoning) ? (
        // D6b: a reply that streams in fades in (opacity only; at rest under reduce motion).
        <FadeIn enabled={item.streaming} style={s.assistant} testID="assistant-fade">
          {text ? <Markdown text={text} palette={s.palette} onLink={h.onLink} onCopy={h.onCopy} /> : <Text style={s.quiet}>…</Text>}
        </FadeIn>
      ) : null}
      {media.length ? h.renderMedia?.(media, 'agent', item.id) : null}
      <View style={s.footer}>
        {text && !item.streaming ? (
          // A3.2: copy the whole reply as its Markdown. Long-press on the text selects a part.
          <Pressable
            onPress={() => h.onCopy(text)}
            accessibilityRole="button"
            accessibilityLabel="Copy reply"
            hitSlop={4}
            testID="copy-reply"
            style={({ pressed }) => [s.copyReply, pressed && s.pressed]}
          >
            <Text style={s.quietMedium}>Copy</Text>
          </Pressable>
        ) : null}
        {text && !item.streaming && h.onSelectText ? (
          // D7c: the whole reply as one selectable surface (a selection can span blocks there).
          <Pressable
            onPress={() => h.onSelectText?.({ text, markdown: true })}
            accessibilityRole="button"
            accessibilityLabel="Select text"
            accessibilityHint="Opens the reply on its own, to select any part of it"
            hitSlop={4}
            testID="select-reply"
            style={({ pressed }) => [s.copyReply, pressed && s.pressed]}
          >
            <Text style={s.quietMedium}>Select text</Text>
          </Pressable>
        ) : null}
        {item.end === 'interrupted' ? <Text style={s.meta}>Stopped</Text> : null}
      </View>
      {item.end === 'error' ? <Text style={[s.meta, s.risk]}>{item.error || 'The turn failed.'}</Text> : null}
    </View>
  )
}

function statusIcon(item: ToolItem, s: Styles): ReactNode {
  if (item.status === 'running') return <ActivityIndicator size="small" color={s.palette.muted} style={s.statusIcon} />
  return (
    <View style={s.statusIcon}>
      <Icon name={item.status === 'error' ? 'close' : 'check'} size="sm" color={item.status === 'error' ? 'risk' : 'ink2'} />
    </View>
  )
}

/** Today's per-tool row: one line that expands to the tool, its arguments and its result. */
function ToolRow({ item, h, s }: { item: ToolItem; h: RowHandlers; s: Styles }) {
  const open = h.expandedId === item.id
  // SR-MC-1 (Anton D3 N-1): a TTS / image_generate result carries its MEDIA: tag; never on screen.
  const result = item.result ? stripMediaTags(item.result) : item.result
  const statusText = item.status === 'running' ? 'running' : item.status === 'error' ? 'failed' : 'done'
  return (
    <View style={s.tool}>
      <Pressable
        onPress={() => h.onToggle(item.id)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${toolLabel(item.name)}: ${item.summary}. ${statusText}`}
        accessibilityHint={open ? 'Collapses the details' : 'Shows the arguments and result'}
        style={s.toolHead}
      >
        {statusIcon(item, s)}
        <View style={s.grow}>
          <Text style={s.toolName} numberOfLines={1}>
            {toolLabel(item.name)}
          </Text>
          <Text style={s.toolSummary} numberOfLines={1}>
            {item.summary}
          </Text>
        </View>
        <Text style={s.duration}>{item.status === 'running' ? 'Running' : durationText(item.durationS)}</Text>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color="ink2" />
      </Pressable>
      {open ? (
        <View style={s.toolBody}>
          <Text style={s.label}>Tool</Text>
          <Text selectable style={s.mono}>
            {item.name}
          </Text>
          {item.args ? (
            <>
              <Text style={s.label}>Arguments</Text>
              <ScrollView horizontal nestedScrollEnabled>
                <Text selectable style={s.mono}>
                  {JSON.stringify(item.args, null, 2)}
                </Text>
              </ScrollView>
            </>
          ) : null}
          <Text style={s.label}>Result</Text>
          <Text selectable style={s.mono}>
            {result || (item.status === 'running' ? 'Still running…' : 'No result kept on the phone. Open the chat on Desktop for the full output.')}
          </Text>
          {result ? (
            <Pressable onPress={() => h.onCopy(result)} accessibilityRole="button" accessibilityLabel="Copy result" style={s.inlineBtn}>
              <Text style={s.linkText}>Copy result</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

/**
 * One turn's tool calls, collapsed to a single Thinking line (README §5.6 ActivityGroup).
 *
 *  - While a step runs the line is the loading state: a spinner, "Thinking", and the step in
 *    flight, counting up. The steps never stack up over the conversation.
 *  - Once the run is over it reads "Thought for 1m 40s" with the step count underneath.
 *  - A tap opens the per-tool rows (AC-15 detail is unchanged: each still opens its args/result).
 */
export function ActivityGroup({ id, tools, h }: { id: string; tools: ToolItem[]; h: RowHandlers }) {
  const s = useThemedStyles(styles)
  const open = h.openGroups?.has(id) ?? false
  const running = tools.some((t) => t.status === 'running')
  // The clock ticks only while a step is in flight: a finished run is a fixed number.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [running])
  const head = activityHead(tools, now)
  return (
    <View style={s.group} testID="activity-group">
      <Pressable
        onPress={() => h.onToggleGroup?.(id)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open, busy: head.running }}
        accessibilityLabel={`${head.title}${head.detail ? `, ${head.detail}` : ''}${head.failed ? `, ${head.failed} failed` : ''}`}
        accessibilityHint={open ? 'Hides the steps' : 'Shows every step of this turn'}
        style={({ pressed }) => [s.thinkHead, pressed && s.pressed]}
        testID="activity-head"
      >
        <View style={s.statusIcon}>{head.running ? <ActivityIndicator size="small" color={s.palette.muted} /> : null}</View>
        <View style={s.grow}>
          <Text style={[s.thinkTitle, head.failed > 0 && s.risk]} numberOfLines={1}>
            {head.title}
          </Text>
          {head.detail ? (
            <Text style={s.thinkDetail} numberOfLines={1}>
              {head.detail}
            </Text>
          ) : null}
        </View>
        {head.elapsed ? <Text style={s.duration}>{head.elapsed}</Text> : null}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color="ink2" />
      </Pressable>
      {open ? tools.map((t) => <ToolRow key={t.id} item={t} h={h} s={s} />) : null}
    </View>
  )
}

function Notice({ item, s }: { item: NoticeItem; s: Styles }) {
  const error = item.tone === 'error'
  return (
    <View style={s.notice}>
      {error ? <Icon name="info" size="sm" color="risk" /> : null}
      <Text selectable style={[s.noticeText, error && s.risk]}>
        {item.text}
      </Text>
    </View>
  )
}

/** One row of the chat list. */
export const ChatRow = memo(function ChatRow({ row, h }: { row: DisplayRow; h: RowHandlers }) {
  const s = useThemedStyles(styles)
  switch (row.kind) {
    case 'user':
      return <UserBubble item={row.item} h={h} s={s} />
    case 'assistant':
      return <AssistantBubble item={row.item} media={row.media} h={h} s={s} />
    case 'activity':
      return <ActivityGroup id={row.id} tools={row.tools} h={h} />
    case 'artifact':
      return (
        <View style={s.artifactWrap}>
          <ChartCard item={row.item} onCopy={h.onCopy} />
        </View>
      )
    case 'media':
      return <View style={s.assistantWrap}>{h.renderMedia?.(row.media, 'agent', row.id)}</View>
    default:
      return <Notice item={row.item} s={s} />
  }
})

/** A single transcript item on its own (tests, previews). The chat list renders `ChatRow`s. */
export const TranscriptRow = memo(function TranscriptRow({ item, h }: { item: TranscriptItem; h: RowHandlers }) {
  const s = useThemedStyles(styles)
  switch (item.kind) {
    case 'user':
      return <UserBubble item={item} h={h} s={s} />
    case 'assistant':
      return <AssistantBubble item={item} media={[]} h={h} s={s} />
    case 'tool':
      return <ToolRow item={item} h={h} s={s} />
    case 'artifact':
      return (
        <View style={s.artifactWrap}>
          <ChartCard item={item} onCopy={h.onCopy} />
        </View>
      )
    default:
      return <Notice item={item} s={s} />
  }
})

/** Context meter for the header (AC-20b). */
export function ContextMeter({ usage }: { usage: UsageView }) {
  const s = useThemedStyles(styles)
  const pct = usage.contextPercent ?? (usage.contextUsed && usage.contextMax ? (usage.contextUsed / usage.contextMax) * 100 : undefined)
  if (pct === undefined) return null
  const clamped = Math.max(0, Math.min(100, pct))
  const fill = clamped >= 85 ? s.fillRisk : clamped >= 65 ? s.fillWaiting : s.fillOk
  return (
    <View accessible accessibilityLabel={`Context ${Math.round(clamped)} percent used`} style={s.meter}>
      <View style={s.meterTrack}>
        <View style={[s.meterFill, fill, { width: `${clamped}%` }]} />
      </View>
      <Text style={s.meterText}>{Math.round(clamped)}%</Text>
    </View>
  )
}

export function TodoStrip({ todos }: { todos: TodoEntry[] }) {
  const s = useThemedStyles(styles)
  const [open, setOpen] = useState(false)
  if (!todos.length) return null
  const done = todos.filter((t) => t.status === 'completed').length
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending')
  return (
    <View style={s.strip}>
      <Pressable onPress={() => setOpen(!open)} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Tasks, ${done} of ${todos.length} done`} style={s.stripHead}>
        <Icon name="squareCheck" size="sm" color="ink2" />
        <Text style={s.stripTitle}>
          Tasks {done}/{todos.length}
        </Text>
        <Text style={s.stripDetail} numberOfLines={1}>
          {current ? current.content : ''}
        </Text>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} color="ink2" />
      </Pressable>
      {open
        ? todos.map((t) => {
            const quiet = t.status === 'completed' || t.status === 'cancelled'
            return (
              <View key={t.id} style={s.todo}>
                <Icon name={TODO_ICON[t.status] ?? 'circle'} size="sm" color={quiet ? 'ink2' : 'ink'} />
                <Text style={[s.todoText, quiet && s.todoQuiet, t.status === 'cancelled' && s.struck]}>{t.content}</Text>
              </View>
            )
          })
        : null}
    </View>
  )
}

const TODO_ICON: Record<string, IconName> = { completed: 'check', in_progress: 'circleDot', cancelled: 'close', pending: 'circle' }

function elapsed(since: number, now: number): string {
  const s = Math.max(0, Math.round((now - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

export function SubagentStrip({ subagents, now, onStop }: { subagents: SubagentEntry[]; now: number; onStop: (s: SubagentEntry) => void }) {
  const s = useThemedStyles(styles)
  if (!subagents.length) return null
  return (
    <View style={s.strip}>
      <View style={s.stripHead}>
        <ActivityIndicator size="small" color={s.palette.muted} />
        <Text style={s.stripTitle}>
          {subagents.length} subagent{subagents.length === 1 ? '' : 's'} running
        </Text>
      </View>
      {subagents.map((a) => (
        <View key={a.id} style={s.subRow}>
          <Text style={s.subGoal} numberOfLines={1}>
            {a.goal}
          </Text>
          <Text style={s.duration}>{elapsed(a.startedAt, now)}</Text>
          <Pressable onPress={() => onStop(a)} accessibilityRole="button" accessibilityLabel={`Stop subagent: ${a.goal}`} style={({ pressed }) => [s.chip, pressed && s.pressed]}>
            <Text style={[s.chipText, s.risk]}>Stop</Text>
          </Pressable>
        </View>
      ))}
    </View>
  )
}

export function QueueStrip({ queue, serverQueued, onDelete }: { queue: QueuedEntry[]; serverQueued: string; onDelete: (id: string) => void }) {
  const s = useThemedStyles(styles)
  if (!queue.length && !serverQueued) return null
  return (
    <View style={s.strip}>
      <Text style={s.stripCaption}>Queued, sends when the agent is free</Text>
      {serverQueued ? (
        <Text style={s.queued} numberOfLines={2} accessibilityLabel={`Queued on the backend: ${serverQueued}`}>
          {serverQueued} <Text style={s.stripCaption}>(on the backend)</Text>
        </Text>
      ) : null}
      {queue.map((q) => (
        <View key={q.id} style={s.subRow}>
          <Text style={[s.queued, s.grow]} numberOfLines={2}>
            {q.text}
          </Text>
          <Pressable onPress={() => onDelete(q.id)} accessibilityRole="button" accessibilityLabel={`Delete queued message: ${q.text.slice(0, 40)}`} style={({ pressed }) => [s.chip, pressed && s.pressed]}>
            <Text style={[s.chipText, s.risk]}>Delete</Text>
          </Pressable>
        </View>
      ))}
    </View>
  )
}

/**
 * Autonomy is on (R-A3-1): commands run without asking in this chat. Persistent while it lasts,
 * with a one-tap Turn off that needs no biometric (making things safer never does). Same text,
 * roles and labels as before D3; only the look changed (a risk-tinted card, no outline).
 */
export function AutonomyBanner({ yolo, approvalMode, profile, busy, onTurnOff }: { yolo: boolean; approvalMode: string; profile: string; busy: boolean; onTurnOff: () => void }) {
  const s = useThemedStyles(styles)
  if (!yolo) return null
  const scope = approvalMode === 'off' ? `Approvals are off for every chat on profile ${profile || 'default'}.` : 'This chat only.'
  return (
    <View style={s.autonomy} accessibilityRole="alert" accessibilityLiveRegion="polite" testID="autonomy-banner">
      <View style={s.autonomyDot} />
      <View style={s.grow}>
        <Text style={s.autonomyTitle}>Autonomy on: commands run without asking.</Text>
        <Text style={s.autonomyScope}>{scope}</Text>
      </View>
      <Pressable
        onPress={onTurnOff}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel="Turn off autonomy"
        accessibilityState={{ disabled: busy, busy }}
        style={({ pressed }) => [s.turnOff, busy && s.disabled, pressed && !busy && s.pressed]}
        hitSlop={8}
      >
        <Text style={s.turnOffText}>Turn off</Text>
      </Pressable>
    </View>
  )
}

const styles = (t: Theme) => {
  const c = t.colors
  return {
    // The Markdown renderer still takes the A-series palette shape.
    palette: paletteFor(c),
    ...StyleSheet.create({
      grow: { flex: 1, minWidth: 0 },
      pressed: { opacity: 0.6 },
      disabled: { opacity: 0.45 },
      risk: { color: c.risk },
      quiet: { ...t.type.callout, color: c.ink2 },
      quietMedium: { ...t.type.calloutMedium, color: c.ink2 },
      meta: { ...t.type.caption, color: c.ink2, marginTop: t.space.xxs },
      metaEnd: { alignSelf: 'flex-end' },
      // Bubbles: no tails, no outlines (README §5.4). The user's is the ink pill colour.
      userWrap: { alignItems: 'flex-end', marginVertical: t.space.xs, paddingLeft: t.space.xxl, gap: t.space.xxs },
      user: { borderRadius: 22, paddingHorizontal: t.space.md, paddingVertical: t.space.sm, backgroundColor: c.primary },
      userText: { ...t.type.body, color: c.onPrimary },
      sending: { opacity: 0.7 },
      userPressed: { opacity: 0.85 },
      assistantWrap: { alignItems: 'flex-start', marginVertical: t.space.xs, paddingRight: t.space.xl, gap: t.space.xxs },
      // A chart card is the answer: full column width, the same right inset as a reply bubble.
      artifactWrap: { marginVertical: t.space.xs, paddingRight: t.space.xl },
      assistant: { alignSelf: 'stretch', borderRadius: 22, paddingHorizontal: t.space.md, paddingVertical: t.space.sm, backgroundColor: c.surface },
      footer: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
      reasoningHead: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
      reasoningBox: { alignSelf: 'stretch', borderRadius: t.radius.inner, backgroundColor: c.surface, padding: t.space.sm },
      reasoning: { ...t.type.callout, color: c.ink2 },
      copyReply: { minHeight: t.size.tap, minWidth: 64, justifyContent: 'center', paddingHorizontal: t.space.xxs },
      // ActivityGroup: one Thinking line, no bubble; the steps open under it.
      group: { marginVertical: t.space.xxs, paddingRight: t.space.xl },
      thinkHead: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingRight: t.space.xxs },
      thinkTitle: { ...t.type.calloutMedium, color: c.ink2 },
      thinkDetail: { ...t.type.caption, color: c.ink3 },
      statusIcon: { width: 20, alignItems: 'center' },
      tool: { borderRadius: t.radius.inner, backgroundColor: c.surface, marginVertical: t.space.xxs },
      toolHead: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingHorizontal: t.space.sm },
      toolName: { ...t.type.calloutMedium, color: c.ink },
      toolSummary: { ...t.type.caption, color: c.ink2 },
      toolBody: { paddingHorizontal: t.space.sm, paddingBottom: t.space.sm, gap: t.space.xxs },
      duration: { ...t.type.caption, color: c.ink2 },
      label: { ...t.type.captionMedium, color: c.ink2, marginTop: t.space.xs },
      mono: { ...t.type.monoSmall, color: c.ink },
      inlineBtn: { minHeight: t.size.tap, minWidth: 64, alignItems: 'flex-start', justifyContent: 'center' },
      linkText: { ...t.type.calloutMedium, color: c.ink },
      notice: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: t.space.xs, maxWidth: '100%', borderRadius: t.radius.inner, backgroundColor: c.surface, paddingHorizontal: t.space.sm, paddingVertical: t.space.xs, marginVertical: t.space.xs },
      noticeText: { ...t.type.caption, color: c.ink2, flexShrink: 1 },
      meter: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, minHeight: t.size.tap },
      meterTrack: { width: 32, height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: c.secondary },
      meterFill: { height: 4 },
      fillOk: { backgroundColor: c.ok },
      fillWaiting: { backgroundColor: c.waiting },
      fillRisk: { backgroundColor: c.risk },
      meterText: { ...t.type.caption, color: c.ink2 },
      // Strips over the composer: surface cards, no outlines.
      strip: { borderRadius: t.radius.inner, backgroundColor: c.surface, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs, marginHorizontal: t.space.sm, marginBottom: t.space.xs },
      stripHead: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
      stripTitle: { ...t.type.calloutMedium, color: c.ink },
      stripDetail: { ...t.type.callout, color: c.ink2, flex: 1, minWidth: 0 },
      stripCaption: { ...t.type.caption, color: c.ink2, paddingTop: t.space.xs },
      todo: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingVertical: t.space.xxs },
      todoText: { ...t.type.callout, color: c.ink, flex: 1 },
      todoQuiet: { color: c.ink2 },
      struck: { textDecorationLine: 'line-through' },
      subRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, minHeight: t.size.tap },
      subGoal: { ...t.type.callout, color: c.ink, flex: 1, minWidth: 0 },
      queued: { ...t.type.callout, color: c.ink, paddingVertical: t.space.xxs },
      chip: { minHeight: t.size.tap, minWidth: 64, borderRadius: t.radius.pill, backgroundColor: c.secondary, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.md },
      chipText: { ...t.type.calloutMedium, color: c.onSecondary },
      // Autonomy: a risk-tinted card with a risk dot (text + dot, never colour alone).
      autonomy: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, borderRadius: t.radius.inner, backgroundColor: c.surface, marginHorizontal: t.space.sm, marginTop: t.space.xs, paddingLeft: t.space.md, paddingVertical: t.space.xxs },
      autonomyDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: c.risk },
      autonomyTitle: { ...t.type.calloutMedium, color: c.risk },
      autonomyScope: { ...t.type.caption, color: c.ink },
      turnOff: { minHeight: t.size.tap, minWidth: 88, borderRadius: t.radius.pill, backgroundColor: c.secondary, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.md, marginRight: t.space.xxs },
      turnOffText: { ...t.type.calloutMedium, color: c.risk }
    })
  }
}

type Styles = ReturnType<typeof styles>
