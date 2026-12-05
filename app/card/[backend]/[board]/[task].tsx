/**
 * Card detail (PRD 8.3, AC-48, AC-49): title, assignee, status, age, body (collapsed after 10
 * lines), parents and children with their status, comments and the last run's summary. The worker
 * log is behind Details and is read only when asked for.
 *
 * Writes (AC-49): Comment; and on a blocked card, Unblock with a comment (the comment is required;
 * a needs_input card says "Answer and unblock" and posts AC-25's "Decision via HQ" line). If the
 * card was unblocked elsewhere first, nothing is posted. Nothing else changes a card (AC-50).
 *
 * D4 "HQ quiet": the decision screens' frame (floating back circle, the task id centred), status
 * pills instead of outlined chips, the assignee's face, flat surface cards, sentence-case section
 * labels, a pill input and pill buttons. Behaviour and every label are unchanged.
 */
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'

import { backendName, backendStore, clientFor } from '../../../../src/backends'
import type { BackendRecord } from '../../../../src/backends/store'
import { age, BLOCK_KIND_TEXT, COLUMN_TITLE, MAX_COMMENT_CHARS, parseLog, parseTask, type CardDetail, type LinkedCard } from '../../../../src/board/board'
import { comment, loadErrorText, unblock, unblockCommented } from '../../../../src/board/store'
import { Button, Card, Notice, useNow } from '../../../../src/ui'
import { AgentLine, DecisionFrame, LinkRow, PillInput, RiskPill, Section, type PillTone } from '../../../../src/ui/decision-screen'
import { Icon } from '../../../../src/ui/icon'
import { useThemedStyles, type Theme } from '../../../../src/ui/theme'
import { Toast } from '../../../../src/ui/toast'

const BODY_LINES = 10

const back = () => router.back()

/** A card status as a pill: blocked is the risk tone, done is ok, the rest quiet. */
function statusTone(status: string): PillTone {
  return status === 'blocked' ? 'risk' : status === 'done' ? 'ok' : 'quiet'
}

export default function CardScreen() {
  const s = useThemedStyles(styles)
  const params = useLocalSearchParams<{ backend: string; board: string; task: string }>()
  const backendId = String(params.backend ?? '')
  const board = String(params.board ?? '')
  const task = String(params.task ?? '')
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  const [card, setCard] = useState<CardDetail | null | undefined>(undefined)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState<'' | 'comment' | 'unblock'>('')
  const [failed, setFailed] = useState('')
  const [snack, setSnack] = useState('')
  const [bodyOpen, setBodyOpen] = useState(false)
  const nowMs = useNow()
  const [details, setDetails] = useState<{ state: 'closed' | 'loading' | 'open' | 'error'; log: string; truncated: boolean; error: string }>({ state: 'closed', log: '', truncated: false, error: '' })

  const load = useCallback(async () => {
    const rec = (await backendStore.get(backendId)) ?? null
    setRecord(rec)
    if (!rec || rec.status !== 'active') return
    try {
      const d = parseTask(await clientFor(rec).kanbanTask(board, task))
      setCard(d)
      setError(d ? '' : 'This card is no longer on the board.')
    } catch (e) {
      setError(loadErrorText(e, backendName(rec)))
      setCard((cur) => cur ?? null)
    }
  }, [backendId, board, task])

  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load])
  )

  if (record === undefined) return <View style={s.blank} />
  if (!record || record.status !== 'active') {
    return (
      <DecisionFrame label="Card" leading="back" onClose={back}>
        <Notice tone="error">This backend is no longer usable on this phone.</Notice>
        <Button title="Back" onPress={back} />
      </DecisionFrame>
    )
  }

  const now = Math.floor(nowMs / 1000)
  const blocked = card?.status === 'blocked'
  const needsInput = blocked && card?.blockKind === 'needs_input'
  const unblockLabel = needsInput ? 'Answer and unblock' : 'Unblock with comment'
  const retryOnlyUnblock = blocked && unblockCommented(record, board, task)

  const doComment = async () => {
    setBusy('comment')
    setFailed('')
    const r = await comment(record, board, task, text)
    setBusy('')
    if (r.status === 'done') {
      setText('')
      setSnack('Comment posted.')
      void load()
    } else if (r.status === 'failed') setFailed(`Not posted: ${r.error}`)
  }

  const doUnblock = async () => {
    setBusy('unblock')
    setFailed('')
    const r = await unblock(record, board, task, text)
    setBusy('')
    if (r.status === 'done') {
      setText('')
      setSnack(needsInput ? 'Answered and unblocked.' : 'Unblocked.')
      void load()
    } else if (r.status === 'superseded') {
      setSnack(`Already ${r.now === 'gone' ? 'gone' : `moved to ${COLUMN_TITLE[r.now] ?? r.now}`} elsewhere. Nothing posted.`)
      void load()
    } else {
      setFailed(r.step === 'unblock' ? `The comment is posted, but the card is still blocked: ${r.error}` : `Not sent: ${r.error}`)
    }
  }

  const openDetails = async () => {
    if (details.state === 'open') {
      setDetails((d) => ({ ...d, state: 'closed' }))
      return
    }
    setDetails({ state: 'loading', log: '', truncated: false, error: '' })
    try {
      const log = parseLog(await clientFor(record).kanbanLog(board, task))
      setDetails({ state: 'open', log: log.exists ? log.content : '', truncated: log.truncated, error: '' })
    } catch (e) {
      setDetails({ state: 'error', log: '', truncated: false, error: loadErrorText(e, backendName(record)) })
    }
  }

  const openLinked = (id: string) => router.push({ pathname: '/card/[backend]/[board]/[task]', params: { backend: record.id, board, task: id } })
  const bodyLong = !!card && (card.body.split('\n').length > BODY_LINES || card.body.length > 700)

  return (
    <>
      <DecisionFrame
        label={card ? task : 'Card'}
        leading="back"
        onClose={back}
        scroll={(body, contentStyle) => (
          <KeyboardAwareScrollView bottomOffset={24} contentContainerStyle={contentStyle} keyboardShouldPersistTaps="handled">
            {body}
          </KeyboardAwareScrollView>
        )}
      >
        {card === undefined ? (
          error ? (
            <>
              <Notice tone="error">{error}</Notice>
              <Button title="Retry" onPress={() => void load()} />
            </>
          ) : (
            <DetailSkeleton />
          )
        ) : card === null ? (
          <>
            <Notice tone="error">{error || 'This card is no longer on the board.'}</Notice>
            <Button title="Retry" onPress={() => void load()} />
          </>
        ) : (
          <>
            {error ? <Notice>{error} Showing what was last loaded.</Notice> : null}
            <View style={s.head}>
              <View style={s.pills}>
                <RiskPill text={COLUMN_TITLE[card.status] ?? card.status} tone={statusTone(card.status)} />
                {blocked ? <RiskPill text={BLOCK_KIND_TEXT[card.blockKind] ?? 'Blocked'} tone={needsInput ? 'waiting' : 'risk'} /> : null}
              </View>
              <Text style={s.title} accessibilityRole="header" selectable>
                {card.title}
              </Text>
              <AgentLine
                profile={card.assignee || undefined}
                text={`${card.assignee ? `@${card.assignee}` : 'Unassigned'} · ${age(card.createdAt, now)} old${blocked && card.blockedAt ? ` · blocked ${age(card.blockedAt, now)}` : ''}`}
              />
            </View>

            {blocked && card.blockReason ? (
              <Card>
                <Section label="Why it's blocked">
                  <Text style={s.text} selectable>
                    {card.blockReason}
                  </Text>
                </Section>
              </Card>
            ) : null}

            {card.body ? (
              <View>
                <Text style={s.text} numberOfLines={bodyOpen ? undefined : BODY_LINES} selectable testID="card-body">
                  {card.body}
                </Text>
                {bodyLong ? <LinkRow label={bodyOpen ? 'Show less' : 'Show more'} onPress={() => setBodyOpen((o) => !o)} /> : null}
              </View>
            ) : null}

            {card.lastRun ? (
              <Card>
                <Section
                  label={`Last run${card.lastRun.profile ? ` · @${card.lastRun.profile}` : ''}${card.lastRun.outcome ? ` · ${card.lastRun.outcome}` : ''}${card.lastRun.endedAt ? ` · ${age(card.lastRun.endedAt, now)} ago` : ''}`}
                >
                  <Text style={s.text} numberOfLines={12} selectable>
                    {card.lastRun.summary}
                  </Text>
                </Section>
              </Card>
            ) : null}

            <Linked title="Parents" cards={card.parentCards} onOpen={openLinked} />
            <Linked title="Children" cards={card.childCards} onOpen={openLinked} />

            <Section label={`Comments (${card.commentList.length})`}>
              {card.commentList.length === 0 ? <Text style={s.muted}>No comments yet.</Text> : null}
              {card.commentList.map((c) => (
                <View key={c.id || `${c.at}-${c.author}`} style={s.comment}>
                  <Text style={s.commentHead}>
                    {c.author || 'unknown'} · {age(c.at, now)} ago
                  </Text>
                  <Text style={s.text} selectable>
                    {c.body}
                  </Text>
                </View>
              ))}
            </Section>

            <View style={s.compose}>
              <PillInput
                value={text}
                onChangeText={setText}
                placeholder={blocked ? (needsInput ? 'Your answer' : 'What changed, so the worker can carry on') : 'Add a comment'}
                maxLength={MAX_COMMENT_CHARS}
                minLines={3}
                accessibilityLabel={blocked ? (needsInput ? 'Your answer' : 'What changed') : 'Your comment'}
              />
              {failed ? <Notice tone="error">{failed}</Notice> : null}
              {blocked ? (
                <>
                  <Button
                    title={retryOnlyUnblock ? 'Retry unblock' : unblockLabel}
                    onPress={() => void doUnblock()}
                    busy={busy === 'unblock'}
                    disabled={(!text.trim() && !retryOnlyUnblock) || !!busy}
                    accessibilityHint="Posts your comment, then moves the card back to Ready"
                  />
                  <Button title="Comment only" kind="secondary" onPress={() => void doComment()} busy={busy === 'comment'} disabled={!text.trim() || !!busy} />
                </>
              ) : (
                <Button title="Comment" onPress={() => void doComment()} busy={busy === 'comment'} disabled={!text.trim() || !!busy} />
              )}
            </View>

            <Pressable
              onPress={() => void openDetails()}
              accessibilityRole="button"
              accessibilityState={{ expanded: details.state === 'open' }}
              accessibilityLabel="Details: worker log"
              style={({ pressed }) => [s.details, pressed && s.pressed]}
            >
              <Text style={s.detailsText}>Details: worker log</Text>
              <Icon name={details.state === 'open' ? 'chevronDown' : 'chevronRight'} color="ink2" />
            </Pressable>
            {details.state === 'loading' ? <Text style={s.muted}>Loading the log…</Text> : null}
            {details.state === 'error' ? <Notice tone="error">{details.error}</Notice> : null}
            {details.state === 'open' ? (
              details.log ? (
                <ScrollView nestedScrollEnabled style={s.log} contentContainerStyle={s.logInner}>
                  {details.truncated ? <Text style={s.caption}>Last 64 KB.</Text> : null}
                  <Text style={s.mono} selectable>
                    {details.log}
                  </Text>
                </ScrollView>
              ) : (
                <Text style={s.muted}>No worker log for this card.</Text>
              )
            ) : null}
          </>
        )}
      </DecisionFrame>
      <Toast text={snack} onHide={() => setSnack('')} />
    </>
  )
}

function Linked({ title, cards, onOpen }: { title: string; cards: LinkedCard[]; onOpen: (id: string) => void }) {
  const s = useThemedStyles(styles)
  if (!cards.length) return null
  return (
    <Section label={`${title} (${cards.length})`}>
      {cards.map((c) => (
        <Pressable
          key={c.id}
          onPress={() => onOpen(c.id)}
          accessibilityRole="button"
          accessibilityLabel={`${c.title}, ${COLUMN_TITLE[c.status] ?? (c.status || 'unknown')}`}
          style={({ pressed }) => [s.linked, pressed && s.pressed]}
        >
          <Text style={s.linkedText} numberOfLines={2}>
            {c.title}
          </Text>
          <RiskPill text={COLUMN_TITLE[c.status] ?? (c.status || '?')} tone={statusTone(c.status)} />
        </Pressable>
      ))}
    </Section>
  )
}

function DetailSkeleton() {
  const s = useThemedStyles(styles)
  return (
    <View style={s.skeleton} accessible accessibilityLabel="Loading the card">
      <View style={[s.bar, s.barTitle]} />
      <View style={[s.bar, s.barMeta]} />
      {[0, 1, 2, 3].map((i) => (
        <View key={i} style={[s.bar, s.barLine, { width: `${70 + ((i * 11) % 25)}%` }]} />
      ))}
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    blank: { flex: 1, backgroundColor: t.colors.canvas },
    head: { gap: t.space.sm },
    pills: { flexDirection: 'row', flexWrap: 'wrap', gap: t.space.xs },
    title: { ...t.type.title, color: t.colors.ink },
    text: { ...t.type.callout, color: t.colors.ink },
    muted: { ...t.type.callout, color: t.colors.ink2 },
    caption: { ...t.type.caption, color: t.colors.ink2 },
    comment: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, paddingHorizontal: t.space.md, paddingVertical: t.space.sm, gap: t.space.xxs },
    commentHead: { ...t.type.captionMedium, color: t.colors.ink2 },
    compose: { gap: t.space.sm },
    linked: { minHeight: t.size.primaryTap, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.md, paddingVertical: t.space.xs, borderRadius: t.radius.inner, backgroundColor: t.colors.surface },
    linkedText: { ...t.type.callout, color: t.colors.ink, flex: 1 },
    pressed: { opacity: 0.7 },
    details: { minHeight: t.size.primaryTap, flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    detailsText: { ...t.type.bodyMedium, color: t.colors.ink, flex: 1 },
    log: { maxHeight: 360, borderRadius: t.radius.inner, backgroundColor: t.colors.surface },
    logInner: { padding: t.space.sm },
    mono: { ...t.type.monoSmall, color: t.colors.ink },
    skeleton: { gap: t.space.sm },
    bar: { borderRadius: t.radius.pill, backgroundColor: t.colors.secondary },
    barTitle: { height: t.space.lg, width: '80%' },
    barMeta: { height: t.space.md, width: '45%', opacity: 0.7 },
    barLine: { height: t.space.sm, opacity: 0.5 }
  })
