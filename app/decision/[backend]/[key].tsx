/**
 * One decision, full screen (PRD 8.1 "T1 detail", AC-20g, AC-23, AC-23a, AC-23b, AC-24, AC-25,
 * AC-27). Route: /decision/<backendId>/<key>[?agent=<profile>], key = `req:<request id>` or
 * `kanban:<board>:<task id>`. `agent` only names the asking agent on screen (the chat knows it);
 * without it the screen says "The agent" and shows no face. It never changes what can be answered.
 *
 * A sensitive surface (AC-82 / R-SCR-1): nothing renders until the window is FLAG_SECURE, and
 * other apps' overlays are hidden app-wide (API 31+, plugins/with-secure-window.js).
 *
 * D4 "HQ quiet" (README §5.6, mockup 03): floating close header labelled "Decision", a risk pill,
 * a two-line title (who / what), the agent line, the command in JetBrains Mono on the surface tone,
 * "Why" when the agent gave a reason. "Checks" and a PR / source link appear only when the backend
 * sends them; today's request carries neither, so neither is drawn (never invented).
 *
 *  - approval (T1): target, full command, the agent's reason, the backend's verdict as a label.
 *    Deny first (the ink pill) with the default focus; Approve once = hold, enabled 1 s after the
 *    command is on screen, then Class 3 fingerprint (src/decisions/approve.ts). Nothing else is
 *    offered. Haptics: ticks during the hold, success after an approval lands, error on failure.
 *  - clarify (T0): one tap on the agent's first choice, other choices, or free text.
 *  - sudo / secret / vault: read-only, "Answer on Desktop or the CLI", Deny / Cancel (D-2).
 *  - Kanban needs_input: AC-24 options or free text, "Answer and unblock" (AC-25).
 */
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from 'react'
import { AccessibilityInfo, ActivityIndicator, StyleSheet, Text, View, findNodeHandle } from 'react-native'

import { backendStore, clientFor, hostOf } from '../../../src/backends'
import { platformName } from '../../../src/platform'
import type { BackendRecord } from '../../../src/backends/store'
import { answerable, type ClarifyQuestion, type HeldRequest, type RequestCenter } from '../../../src/chat/requests'
import { acknowledgeShown, liveFor, type Live } from '../../../src/chat/runtime'
import { APPROVE_MAX_BYTES, CANT_APPROVE, DWELL_MS, ENROLMENT_CHANGED, HOLD_MS, approveBlock, needsSlowDown } from '../../../src/decisions/approve'
import { contentHash, shownApproval } from '../../../src/decisions/shown'
import { visibleText } from '../../../src/chat/visible-text'
import { answerQuestion, answerKanban, approve, approveContext, kanbanCommented, kanbanKey, answerOffer, useDecisions } from '../../../src/decisions/store'
import { clientRef, MAX_FACT_INPUT, UNSIGNED_COPY, validatedAnswer, type OpenQuestion } from '../../../src/decisions/questions'
import { declineReasons, evidenceLine, parseOffer, type DeclineReason, type Offer } from '../../../src/offers/offer'
import { keyErrorMessage } from '../../../src/pairing/key-api'
import { Card, Fact, Notice, PillButton } from '../../../src/ui'
import { agentIdentity } from '../../../src/ui/agent-identity'
import { CommandBlock, DESKTOP_ONLY, HiddenCharsWarning, HoldToApprove, StateLine, cardQuestion, endedText } from '../../../src/ui/decision'
import { ReadOnlyBar } from '../../../src/ui/visa-pair'
import { Sheet, SheetRow } from '../../../src/ui/sheet'
import { canActOn, canDecide, decidesText, isViewer } from '../../../src/backends/role'
import { AgentLine, ChoicePill, ChoiceRow, DecisionFrame, DecisionTitle, LinkRow, PillInput, RiskPill, Section } from '../../../src/ui/decision-screen'
import { haptics } from '../../../src/ui/haptics'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'
import { withSecureSurface } from '../../../src/ui/secure-surface'
import { metrics } from '../../../src/metrics'

const close = () => router.back()

/** Who is asking, for the title and the agent line. Unknown stays unknown (no face). */
interface Who {
  name: string
  profile?: string
}

function whoFor(profile: string | undefined, fallback: string): Who {
  const p = (profile ?? '').trim()
  return p ? { name: agentIdentity(p).name, profile: p } : { name: fallback }
}

function useRequest(center: RequestCenter, id: string): HeldRequest | undefined {
  const all = useSyncExternalStore(
    (fn) => center.subscribe(fn),
    () => center.all()
  )
  return all.find((r) => r.id === id)
}

function Decision() {
  const params = useLocalSearchParams<{ backend: string; key: string; agent?: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  useEffect(() => {
    backendStore
      .get(String(params.backend))
      .then((r) => setRecord(r ?? null))
      .catch(() => setRecord(null))
  }, [params.backend])
  const key = String(params.key ?? '')
  const agent = typeof params.agent === 'string' ? params.agent : undefined
  if (record === undefined) return <Loading />
  if (!record || record.status !== 'active') return <Gone text="This backend is not paired on this phone any more." />
  if (key.startsWith('req:')) return <RequestDecision record={record} live={liveFor(record)} id={key.slice(4)} agent={agent} />
  // HQ D11 (spec 3.1, AC-90, SR-45): answering a card is an owner/operator action; a viewer reads.
  if (key.startsWith('kanban:'))
    return canDecide(record) ? (
      <KanbanDecision record={record} itemKey={key} />
    ) : (
      <ViewOnly record={record} question={CARD_WAITING} target={[{ label: 'Backend', value: hostOf(record.origin) }]} />
    )
  if (key.startsWith('question:'))
    return canActOn(record, 'clarify') ? (
      <QuestionDecision record={record} itemKey={key} />
    ) : (
      <ViewOnly record={record} question={QUESTION_WAITING} target={[{ label: 'Backend', value: hostOf(record.origin) }]} />
    )
  // Offer cards (spec §8.1): an owner/operator answer (accept | decline | snooze). A viewer reads;
  // the connector refuses the same actions for a viewer, so no button would do anything.
  if (key.startsWith('offer:'))
    return canDecide(record) ? (
      <OfferDecision record={record} itemKey={key} />
    ) : (
      <ViewOnly record={record} question={OFFER_WAITING} target={[{ label: 'Backend', value: hostOf(record.origin) }]} />
    )
  return <Gone text="Nothing to decide here." />
}

export default withSecureSurface(Decision)

function Loading() {
  const s = useThemedStyles(styles)
  return (
    <View style={s.loading}>
      <ActivityIndicator color={s.loadingInk.color} accessibilityLabel="Loading" />
    </View>
  )
}

function Gone({ text }: { text: string }) {
  return (
    <DecisionFrame onClose={close} footer={<PillButton title="Close" kind="secondary" onPress={close} />}>
      <Notice>{text}</Notice>
    </DecisionFrame>
  )
}

function RequestDecision({ record, live, id, agent }: { record: BackendRecord; live: Live; id: string; agent?: string }) {
  // A request that ended elsewhere stays in the center (superseded) for a while, so the screen
  // can say how it ended (AC-27). One we answered is removed, and we have already gone back.
  const shown = useRequest(live.requests, id)
  const req = shown
  const session = shown ? live.liveSessions.get(shown.sessionId) : undefined
  useEffect(() => {
    if (req && answerable(req)) acknowledgeShown(live, req)
  }, [live, req])
  if (!shown) return <Gone text="This request is no longer waiting. It was answered on another device, or it expired." />
  const target = [
    // record.label is the name the backend gave THIS phone, not the backend's name.
    { label: 'Backend', value: hostOf(record.origin) },
    { label: 'Chat', value: session?.title || shown.sessionId || 'Unknown' }
  ]
  const who = whoFor(agent, 'The agent')
  const where = hostOf(record.origin)
  // Keyed by the shown-content hash: a replay that changed the command (or reason) remounts the
  // screen, so the dwell and the scroll-to-end start over on the new text (Security A4).
  // HQ D11 (spec 3.1, AC-90): staff answer clarify only; viewers answer nothing. No buttons.
  if (!canActOn(record, shown.kind, shown.tier)) return <ViewOnly record={record} question={cardQuestion(shown)} target={target} />
  if (shown.kind === 'approval') return <ApprovalDecision key={contentHash(shown)} record={record} live={live} req={shown} target={target} who={who} where={where} />
  if (shown.kind === 'clarify') return <ClarifyDecision live={live} req={shown} target={target} who={who} where={where} />
  return <ReadOnlyDecision live={live} req={shown} target={target} who={who} where={where} />
}

type Target = { label: string; value: string }[]

/** What the read-only fallback says when the card or the question itself is not on this screen. */
const CARD_WAITING = 'A card is waiting for input.'
const QUESTION_WAITING = 'A worker is waiting on an answer.'
const OFFER_WAITING = "An agent offered to start some work. The offer's ask is not shown to this phone's role."

/**
 * A decision this phone's role may not answer (HQ D11, spec 3.1, AC-90): what is asked, on which
 * backend, and who decides. No approve, answer, deny or cancel affordance is drawn at all — the
 * connector refuses the same actions, so a button here would only fail.
 */
function ViewOnly({ record, question, target }: { record: BackendRecord; question: string; target: Target }) {
  const s = useThemedStyles(styles)
  return (
    <DecisionFrame onClose={close} footer={<PillButton title="Close" kind="secondary" onPress={close} />}>
      {isViewer(record) ? <ReadOnlyBar /> : null}
      <View style={s.head}>
        <RiskPill text="Not yours to decide" tone="quiet" icon="lock" />
        <DecisionTitle who="The team" what={question} testID="decision-title" />
      </View>
      <Section label="What is waiting" note="This phone's Visa role does not decide this.">
        <Text selectable style={s.body} testID="view-only-question">
          {question}
        </Text>
      </Section>
      <Notice>{decidesText(record)}</Notice>
      <TargetCard target={target} />
    </DecisionFrame>
  )
}

function TargetCard({ target, extra }: { target: Target; extra?: Target }) {
  return (
    <Card>
      {[...target, ...(extra ?? [])].map((f) => (
        <Fact key={f.label} label={f.label} value={f.value} />
      ))}
    </Card>
  )
}

function Details({ req }: { req: HeldRequest }) {
  const [open, setOpen] = useState(false)
  return (
    <View>
      <LinkRow label={open ? 'Hide details' : 'Details'} onPress={() => setOpen(!open)} expanded={open} />
      {open ? (
        <Card>
          <Fact label="Request id" value={req.id} mono />
          <Fact label="Session id" value={req.sessionId || '-'} mono />
          {req.approval?.queueId ? <Fact label="Approval id" value={req.approval.queueId} mono /> : null}
          <Fact label="Received" value={new Date(req.receivedAt).toLocaleString()} />
          {req.replayed ? <Fact label="Delivery" value="Replayed after reconnect" /> : null}
        </Card>
      ) : null}
    </View>
  )
}

function useDenyFocus() {
  const ref = useRef<ComponentRef<typeof View>>(null)
  useEffect(() => {
    // SR-21: Deny has the default focus. Screen readers land on it first.
    const t = setTimeout(() => {
      // findNodeHandle throws on react-native-web; a web build (QA only) focuses the DOM node.
      if (platformName === 'other') return void (ref.current as unknown as { focus?: () => void } | null)?.focus?.()
      const node = ref.current ? findNodeHandle(ref.current) : null
      if (node) AccessibilityInfo.setAccessibilityFocus(node)
    }, 300)
    return () => clearTimeout(t)
  }, [])
  return ref
}

/** The approval's action, named for the title's second line: "this terminal command". */
function actionText(toolName: string): string {
  return toolName ? `wants to run this ${toolName} command` : 'wants to run this command'
}

function ApprovalDecision({ record, live, req, target, who, where }: { record: BackendRecord; live: Live; req: HeldRequest; target: Target; who: Who; where: string }) {
  const s = useThemedStyles(styles)
  const decisions = useDecisions()
  const [shownAt] = useState(() => Date.now())
  // What this screen draws, and its hash: the approval is bound to it (A4 B-3).
  const [shownHash] = useState(() => contentHash(req))
  const [readToEnd, setReadToEnd] = useState(false)
  const [ack, setAck] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const denyRef = useDenyFocus()
  const a = req.approval
  const shown = shownApproval(req)
  const view = { at: shownAt, hash: shownHash, readToEnd }
  // For what the footer shows; the real check runs again with the current time on hold. The dwell
  // and the scroll-to-end are the button's own state.
  const ctx = approveContext(record, view, ack, shownAt)
  const block = approveBlock(req, { ...ctx, shownAt: shownAt - DWELL_MS, readToEnd: true })
  const slowDown = needsSlowDown(decisions.approvals, shownAt) && !ack
  // M-9 (local dogfood metric): one count per interstitial shown.
  const counted = useRef(false)
  useEffect(() => {
    if (slowDown && !counted.current) {
      counted.current = true
      void metrics.slowDown()
    }
  }, [slowDown])
  const live_ = answerable(req)

  const deny = async () => {
    setBusy(true)
    const out = await live.requests.refuse(req.id)
    setBusy(false)
    if (out === 'delivered') router.back()
    else haptics.error()
  }
  const doApprove = async () => {
    setBusy(true)
    setMessage('')
    const result = await approve(record, live.requests, req.id, approveContext(record, view, ack))
    setBusy(false)
    if (result.ok && result.outcome === 'delivered') {
      // Only after the Class 3 fingerprint passed and the backend took the answer (README §5.5).
      haptics.success()
      return router.back()
    }
    haptics.error()
    if (!result.ok && 'keyError' in result) setMessage(result.keyError === 'key_invalidated' ? ENROLMENT_CHANGED : keyErrorMessage({ code: result.keyError }))
    else if (!result.ok && result.block === 'too_soon') setMessage('Read the command first, then hold Approve.')
    else if (!result.ok && result.block === 'not_read') setMessage('Scroll to the end of the command, then hold Approve.')
    else if (!result.ok && result.block === 'changed') setMessage('The request changed. Read it again before you approve.')
  }

  return (
    <DecisionFrame
      onClose={close}
      footer={
        req.state === 'superseded' ? (
          <PillButton title="Close" kind="secondary" onPress={close} />
        ) : (
          <>
            {/* Deny is the strongest control on the screen (PRD 3.4): the ink pill, default focus. */}
            <View ref={denyRef} collapsable={false}>
              <PillButton title="Deny" kind="primary" busy={busy && req.state === 'sending'} disabled={!live_} onPress={() => void deny()} />
            </View>
            {block === 'too_long' ? (
              <Text style={s.footNote} testID="too-long">
                {`${a?.truncated ? 'This command is too long to show here in full' : `This command is longer than ${APPROVE_MAX_BYTES / 1024} KB`}, so it can't be approved on this phone. Deny, or Answer on Desktop or the CLI.`}
              </Text>
            ) : block === 'cant_approve' || block === 'key_invalidated' ? (
              <Text style={s.footNote} testID="cant-approve">
                {block === 'key_invalidated' ? ENROLMENT_CHANGED : CANT_APPROVE}
              </Text>
            ) : block === 'not_offered' ? (
              <Text style={s.footNote}>The backend did not offer a one-time approval. Answer on Desktop.</Text>
            ) : slowDown ? (
              <PillButton title="I've reviewed it, continue" kind="secondary" onPress={() => setAck(true)} />
            ) : (
              <>
                <HoldToApprove
                  label={readToEnd ? 'Hold to approve once' : 'Scroll to the end of the command'}
                  enabledAt={shownAt + DWELL_MS}
                  disabled={!live_ || busy || !readToEnd}
                  busy={busy}
                  holdMs={HOLD_MS}
                  onConfirm={() => void doApprove()}
                />
                <Text style={s.footNote}>Approves once. Fingerprint required.</Text>
              </>
            )}
          </>
        )
      }
    >
      <View style={s.head}>
        <RiskPill text="High risk" tone="risk" testID="risk-pill" />
        <DecisionTitle who={who.name} what={actionText(shown.toolName)} testID="decision-title" />
        <AgentLine profile={who.profile} text={`${who.name} · ${where}`} />
      </View>
      <StateLine req={req} />
      {slowDown ? (
        <Notice>
          Slow down: more than 10 high-risk approvals in 10 minutes. Check this one carefully. If these commands are routine, add them to the backend&apos;s allow-list instead of
          approving them here.
        </Notice>
      ) : null}
      <Section label={a?.truncated ? 'Command (cut: only the start is shown)' : 'Command (full)'} tone={a?.truncated ? 'risk' : 'ink2'} note="The backend replaces secrets it recognises before sending.">
        {a?.truncated ? (
          <View testID="command-cut">
            <Notice tone="error">The backend sent more than the phone can show. What runs is longer than this. Deny, or answer on Desktop or the CLI.</Notice>
          </View>
        ) : null}
        <CommandBlock command={a?.command ?? ''} testID="approval-command" onReadToEnd={() => setReadToEnd(true)} />
      </Section>
      {shown.description ? (
        <Section label="Why" note="The agent's reason, in its own words.">
          <HiddenCharsWarning count={visibleText(a?.description ?? '').hidden} testID="hidden-chars-reason" />
          <Text selectable style={s.body}>
            {shown.description}
          </Text>
        </Section>
      ) : null}
      <Text style={[s.suggestion, a?.smartDenied && s.risk]} testID="suggestion">
        {a?.smartDenied ? 'Suggested: Deny (the backend flagged this as risky)' : 'Suggested: Approve once'}
      </Text>
      {message ? <Notice tone="error">{message}</Notice> : null}
      <TargetCard target={target} extra={shown.toolName ? [{ label: 'Tool', value: shown.toolName }] : undefined} />
      <Text style={s.note}>Approve once runs this command one time. HQ never approves for the session or always.</Text>
      <Details req={req} />
      {req.state === 'superseded' ? <Notice>{endedText(req)}</Notice> : null}
    </DecisionFrame>
  )
}

function ClarifyDecision({ live, req, target, who, where }: { live: Live; req: HeldRequest; target: Target; who: Who; where: string }) {
  const s = useThemedStyles(styles)
  const qs = useMemo(() => (req.clarify?.questions ?? []).filter((q) => q.locked === undefined), [req.clarify])
  const [answers, setAnswers] = useState<Record<string, string | string[] | null>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const live_ = answerable(req) && !busy
  const single = qs.length === 1 && !qs[0].multi

  const send = async (next: Record<string, string | string[] | null>) => {
    setBusy(true)
    const out = await live.requests.answerClarify(req.id, next)
    setBusy(false)
    if (out === 'delivered') router.back()
  }
  const pick = (q: ClarifyQuestion, choice: string) => {
    if (q.multi) {
      const cur = Array.isArray(answers[q.qid]) ? (answers[q.qid] as string[]) : []
      setAnswers({ ...answers, [q.qid]: cur.includes(choice) ? cur.filter((c) => c !== choice) : [...cur, choice] })
      return
    }
    const next = { ...answers, [q.qid]: choice }
    if (single) void send(next)
    else setAnswers(next)
  }
  const complete = qs.every((q) => {
    const a = answers[q.qid]
    return (typeof a === 'string' && a.trim() !== '') || (Array.isArray(a) && a.length > 0) || (other[q.qid] ?? '').trim() !== ''
  })
  const merged = () => Object.fromEntries(qs.map((q) => [q.qid, (other[q.qid] ?? '').trim() || answers[q.qid] || null]))

  return (
    <DecisionFrame
      onClose={close}
      footer={
        req.state === 'superseded' ? (
          <PillButton title="Close" kind="secondary" onPress={close} />
        ) : (
          <>
            {!single || qs.some((q) => (other[q.qid] ?? '').trim()) ? <PillButton title="Send answer" disabled={!live_ || !complete} busy={busy} onPress={() => void send(merged())} /> : null}
            <PillButton title="Cancel request" kind="secondary" disabled={!live_} onPress={() => void live.requests.refuse(req.id).then((o) => o === 'delivered' && router.back())} />
          </>
        )
      }
    >
      <View style={s.head}>
        <RiskPill text="Question" tone="quiet" />
        <DecisionTitle who={who.name} what={qs.length > 1 ? `has ${qs.length} questions` : 'has a question'} testID="decision-title" />
        <AgentLine profile={who.profile} text={`${who.name} · ${where}`} />
      </View>
      <StateLine req={req} />
      {qs.map((q) => {
        // The agent's first choice is the recommended one; it goes last, on the right (thumb side).
        const order = q.multi ? q.choices.map((c, i) => [c, i] as const) : [...q.choices.slice(1).map((c, i) => [c, i + 1] as const), ...q.choices.slice(0, 1).map((c) => [c, 0] as const)]
        return (
          <View key={q.qid} style={s.question}>
            <Text selectable style={s.questionText}>
              {q.question}
            </Text>
            {q.choices.length ? (
              <ChoiceRow>
                {order.map(([c, i]) => {
                  const selected = Array.isArray(answers[q.qid]) ? (answers[q.qid] as string[]).includes(c) : answers[q.qid] === c
                  const rec = i === 0 && !q.multi
                  return (
                    <ChoicePill
                      key={c}
                      label={c}
                      role={q.multi ? 'checkbox' : 'button'}
                      accessibilityLabel={rec ? `${c}, recommended` : c}
                      recommended={rec}
                      selected={selected || (rec && single)}
                      check={q.multi ? selected : undefined}
                      disabled={!live_}
                      onPress={() => pick(q, c)}
                    />
                  )
                })}
              </ChoiceRow>
            ) : null}
            <PillInput
              value={other[q.qid] ?? ''}
              onChangeText={(t) => setOther({ ...other, [q.qid]: t })}
              placeholder={q.choices.length ? 'Other answer' : 'Your answer'}
              editable={live_}
              maxLength={4000}
              accessibilityLabel={q.choices.length ? 'Other answer' : 'Your answer'}
            />
          </View>
        )
      })}
      <TargetCard target={target} />
      <Details req={req} />
      {req.state === 'superseded' ? <Notice>{endedText(req)}</Notice> : null}
    </DecisionFrame>
  )
}

function ReadOnlyDecision({ live, req, target, who, where }: { live: Live; req: HeldRequest; target: Target; who: Who; where: string }) {
  const s = useThemedStyles(styles)
  const denyRef = useDenyFocus()
  const label = req.kind === 'sudo' ? 'Deny' : 'Cancel request'
  return (
    <DecisionFrame
      onClose={close}
      footer={
        req.state === 'superseded' ? (
          <PillButton title="Close" kind="secondary" onPress={close} />
        ) : (
          <View ref={denyRef} collapsable={false}>
            <PillButton title={label} kind="primary" disabled={!answerable(req)} onPress={() => void live.requests.refuse(req.id).then((o) => o === 'delivered' && router.back())} />
          </View>
        )
      }
    >
      <View style={s.head}>
        <RiskPill text="Desktop only" tone="quiet" icon="lock" />
        <DecisionTitle who={who.name} what={req.title} testID="decision-title" />
        <AgentLine profile={who.profile} text={`${who.name} · ${where}`} />
      </View>
      <StateLine req={req} />
      <Notice>{DESKTOP_ONLY}</Notice>
      {req.detail ? (
        <Section label="Command">
          <CommandBlock command={req.detail} />
        </Section>
      ) : null}
      <Text style={s.note}>{req.kind === 'sudo' ? 'Deny stops the command. The agent is told it was refused.' : 'Cancel tells the agent no value is coming.'}</Text>
      <TargetCard target={target} />
      <Details req={req} />
      {req.state === 'superseded' ? <Notice>{endedText(req)}</Notice> : null}
    </DecisionFrame>
  )
}

function KanbanDecision({ record, itemKey }: { record: BackendRecord; itemKey: string }) {
  const s = useThemedStyles(styles)
  const d = useDecisions()
  const item = d.kanban.find((k) => kanbanKey(k) === itemKey)
  const [text, setText] = useState('')
  const [chosen, setChosen] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<'' | 'superseded'>('')
  if (!item) return <Gone text="This card is no longer waiting for input." />
  const failed = d.kanbanFailed[itemKey]
  const commented = kanbanCommented(item)
  const who = whoFor(item.assignee, 'A worker')

  const send = async (answer: string) => {
    setChosen(answer)
    setBusy(true)
    const r = await answerKanban(record, item, answer)
    setBusy(false)
    if (r.status === 'delivered') router.back()
    else if (r.status === 'superseded') setResult('superseded')
  }
  const opts = item.options
  // The recommended option goes last, on the right (thumb side).
  const ordered = opts ? [...opts.options.filter((o) => o.key !== opts.recommended), ...opts.options.filter((o) => o.key === opts.recommended)] : []
  return (
    <DecisionFrame
      onClose={close}
      footer={
        result === 'superseded' ? (
          <PillButton title="Close" kind="secondary" onPress={close} />
        ) : failed ? (
          <PillButton title={commented ? 'Retry unblock' : 'Retry'} busy={busy} onPress={() => void send(chosen)} />
        ) : opts ? null : (
          <PillButton title="Answer and unblock" disabled={!text.trim()} busy={busy} onPress={() => void send(text)} />
        )
      }
    >
      <View style={s.head}>
        <RiskPill text="Needs input" tone="waiting" />
        <DecisionTitle who={who.name} what="needs your answer to carry on" testID="decision-title" />
        <AgentLine profile={who.profile} text={`${item.board} · ${item.taskId}${item.assignee ? ` · @${item.assignee}` : ''}`} />
      </View>
      <Text style={s.cardTitle}>{item.title}</Text>
      {item.reason ? (
        <Section label="The question" note="The worker's question, in its own words.">
          <Text selectable style={s.body}>
            {opts?.prompt || item.reason}
          </Text>
        </Section>
      ) : null}
      {failed ? <Notice tone="error">{commented ? `Your answer was posted, but the card was not unblocked (${failed}). Retry unblocks it.` : `Not delivered (${failed}).`}</Notice> : null}
      {result === 'superseded' ? <Notice>This card was already answered or moved on. Nothing was posted from this phone.</Notice> : null}
      {opts && !failed && !result ? (
        <ChoiceRow>
          {ordered.map((o) => {
            const answer = `${o.key}: ${o.text}`
            const rec = o.key === opts.recommended
            return <ChoicePill key={o.key} label={answer} recommended={rec} selected={rec} busy={busy && chosen === answer} disabled={busy} onPress={() => void send(answer)} accessibilityHint={rec ? 'Recommended' : undefined} />
          })}
        </ChoiceRow>
      ) : null}
      {!opts && !failed && !result ? <PillInput value={text} onChangeText={setText} placeholder="Your answer" maxLength={4000} accessibilityLabel="Your answer" minLines={3} /> : null}
      <Text style={s.note}>Posts “Decision via HQ ({record.label || 'this phone'}, time UTC): your answer” on the card, then unblocks it.</Text>
    </DecisionFrame>
  )
}

/**
 * 1a: a card parked on a blocking question (spec §4). Answering is the only way the card moves:
 * there is no approve, no unblock and no free-form comment path here, and the answer is labelled
 * unsigned (Anton A1-1) because 1a has no signed resolve yet.
 */
function QuestionDecision({ record, itemKey }: { record: BackendRecord; itemKey: string }) {
  const s = useThemedStyles(styles)
  const d = useDecisions()
  const id = itemKey.slice('question:'.length)
  const cached = d.questions.find((q) => q.id === id)
  const [text, setText] = useState('')
  const [chosen, setChosen] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  const ref = useRef(0)
  if (!cached) return <Gone text="This question is no longer waiting: it was answered, or the card moved on." />
  const q: OpenQuestion = cached
  const who = whoFor(q.agent || q.profile, 'A worker')
  const fact = validatedAnswer(q, text)
  const note = q.options.length
    ? 'Posts your answer on the card, then unblocks it.'
    : `Stored as an answer only up to ${MAX_FACT_INPUT} characters; anything longer is a note the worker is not told to act on.`

  const send = async (answer: string) => {
    setChosen(answer)
    setBusy(true)
    setFailed('')
    ref.current += 1
    const r = await answerQuestion(record, q, answer, clientRef(q.id, ref.current))
    setBusy(false)
    // Delivered clears the question from the store, so this screen backs out. Anything else
    // (already answered elsewhere, offline, refused) stays here with the reason.
    if (r.status === 'delivered') router.back()
    else if (r.status === 'superseded') return
    else setFailed('error' in r ? r.error : 'Your answer was not delivered.')
  }
  // The recommended option goes last, on the right (thumb side), like a Kanban card's options.
  const ordered = [...q.options.filter((o) => o !== q.recommended), ...q.options.filter((o) => o === q.recommended)]
  return (
    <DecisionFrame
      onClose={close}
      footer={
        failed ? (
          <PillButton title="Retry" busy={busy} onPress={() => void send(chosen || text)} />
        ) : q.options.length ? null : (
          <PillButton title="Answer and unblock" disabled={!fact} busy={busy} onPress={() => void send(text)} />
        )
      }
    >
      <View style={s.head}>
        {/* Status framing, not an imperative (Kuda, 2026-11-06): the row says what is true of the
            card, not what you must do. Paired with a title that names who asked, so the header does
            not say "waiting on you" twice. */}
        <RiskPill text="Waiting on you" tone="waiting" testID="question-pill" />
        <DecisionTitle who={who.name} what="asked you a question" testID="decision-title" />
        <AgentLine profile={who.profile} text={`${q.board} · ${q.taskId}${q.agent ? ` · @${q.agent}` : ''}`} />
      </View>
      <Section label="The question" note="The worker's question, in its own words. It does not expire.">
        <Text selectable style={s.body}>
          {q.question}
        </Text>
      </Section>
      {q.blockingReason ? <Text style={s.note}>Why it is blocking: {q.blockingReason}</Text> : null}
      {failed ? <Notice tone="error">{failed}</Notice> : null}
      {q.options.length && !failed ? (
        <ChoiceRow>
          {ordered.map((o) => {
            const rec = o === q.recommended
            return (
              <ChoicePill
                key={o}
                label={o}
                recommended={rec}
                selected={rec}
                busy={busy && chosen === o}
                disabled={busy}
                onPress={() => void send(o)}
                accessibilityHint={rec ? 'Recommended' : undefined}
              />
            )
          })}
        </ChoiceRow>
      ) : null}
      {!q.options.length && !failed ? (
        <PillInput value={text} onChangeText={setText} placeholder="Your answer" maxLength={MAX_FACT_INPUT} accessibilityLabel="Your answer" minLines={3} />
      ) : null}
      <Text style={s.note}>{note}</Text>
      <Text style={s.footNote}>{UNSIGNED_COPY}</Text>
      <Text style={s.note}>{`An answer here is not an approval: anything that needs an approval still asks for one.`}</Text>
    </DecisionFrame>
  )
}

/**
 * Offer cards (spec 2026-11-12-hq-offer-card-spec §3, §7.2; AC-OF-5..12). An offer is **not** an
 * approval: there is no hold, no fingerprint, no "Review" step and no "Approve" (O-13). The three
 * answers are one tap each — **Accept**, **Snooze** (until 08:00, then +3 d, max two) and **Decline**
 * (four reasons + an optional note). Accepting starts the work; it approves nothing and skips no
 * gate (O-4). The footer says exactly that.
 */
function OfferDecision({ record, itemKey }: { record: BackendRecord; itemKey: string }) {
  const s = useThemedStyles(styles)
  const d = useDecisions()
  const id = itemKey.slice('offer:'.length)
  const cached = d.offers.find((o) => o.id === id) ?? null
  const [fetched, setFetched] = useState<Offer | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  /** The answer that failed, kept so Retry resends the human's choice instead of substituting one. */
  const [last, setLast] = useState<{ choice: 'accept' | 'decline' | 'snooze'; opts: { reason?: DeclineReason; note?: string; snooze?: 1 | 2 } } | null>(null)
  const [result, setResult] = useState<'' | 'superseded' | 'expired'>('')
  const [declineOpen, setDeclineOpen] = useState(false)
  const [note, setNote] = useState('')
  const o = cached ?? fetched

  useEffect(() => {
    if (cached) return
    let alive = true
    clientFor(record)
      .offer(id)
      .then((raw) => {
        if (alive) setFetched(parseOffer(raw))
      })
      .catch(() => {
        if (alive) setFetched(null)
      })
    return () => {
      alive = false
    }
  }, [cached, record, id])

  if (o === null && !cached && fetched === null && !busy) return <Gone text="This offer is no longer open: it was answered, withdrawn, or it expired." />
  if (!o) return <Loading />

  const who = whoFor(o.profile, 'An agent')
  const evidence = evidenceLine(o)
  const openSource = () => {
    if (o.evidence.type === 'task' && o.cardBoard && o.cardTaskId) router.push({ pathname: '/card/[backend]/[board]/[task]', params: { backend: record.id, board: o.cardBoard, task: o.cardTaskId } })
    else if (o.evidence.type === 'brief') router.push({ pathname: '/brief/[backend]/[id]', params: { backend: record.id, id: o.evidence.ref.replace(/^brief:/, '') } })
  }

  const send = async (choice: 'accept' | 'decline' | 'snooze', opts: { reason?: DeclineReason; note?: string; snooze?: 1 | 2 } = {}) => {
    setBusy(true)
    setFailed('')
    setLast({ choice, opts })
    const r = await answerOffer(record, o, choice, opts)
    setBusy(false)
    if (r.status === 'delivered') return router.back()
    if (r.status === 'superseded') setResult('superseded')
    else if (r.status === 'expired') setResult('expired')
    else setFailed('error' in r ? r.error : 'Your answer was not delivered.')
  }
  const nextSnooze: 1 | 2 = o.snoozeCount === 0 ? 1 : 2
  const snoozeLabel = o.snoozeCount === 0 ? 'Snooze until 08:00' : 'Snooze 3 days'

  return (
    <DecisionFrame
      onClose={close}
      footer={
        result ? (
          <PillButton title="Close" kind="secondary" onPress={close} />
        ) : failed ? (
          <PillButton title="Retry" busy={busy} onPress={() => last && void send(last.choice, last.opts)} />
        ) : (
          <>
            <PillButton title="Accept" busy={busy} onPress={() => void send('accept')} />
            <PillButton title={snoozeLabel} kind="secondary" disabled={busy || o.snoozeCount >= 2} onPress={() => void send('snooze', { snooze: nextSnooze })} />
            <PillButton title="Decline" kind="secondary" disabled={busy} onPress={() => setDeclineOpen(true)} />
          </>
        )
      }
    >
      <View style={s.head}>
        <RiskPill text="Offer" tone="quiet" testID="offer-pill" />
        <DecisionTitle who={who.name} what="offered this to you" testID="decision-title" />
        <AgentLine profile={who.profile} text={`${who.name} · ${hostOf(record.origin)}`} />
      </View>
      <View style={s.question}>
        <Text selectable style={s.questionText} testID="offer-ask">
          {o.ask}
        </Text>
        {o.why ? (
          <Text selectable style={s.note} testID="offer-why">
            {o.why}
          </Text>
        ) : null}
      </View>
      {evidence ? <LinkRow label={`${evidence} · Open source`} onPress={openSource} /> : null}
      <Card>
        <Fact label="Accepting will" value={o.actionLine.replace(/^Accept:\s*/, '')} />
      </Card>
      {o.snoozeCount >= 2 ? <Notice>This offer has been snoozed twice. Accept or decline it.</Notice> : null}
      {failed ? <Notice tone="error">{failed}</Notice> : null}
      {result === 'superseded' ? <Notice>That work has moved on. Nothing was started.</Notice> : null}
      {result === 'expired' ? <Notice>This offer expired. Nothing was started.</Notice> : null}
      <Text style={s.footNote} testID="offer-footer">
        Accepting starts the work. It approves nothing.
      </Text>

      <Sheet visible={declineOpen} onClose={() => setDeclineOpen(false)} title="Decline this offer">
        {declineReasons(who.name).map((r) => (
          <SheetRow
            key={r.key}
            label={r.label}
            detail={r.explain}
            onPress={() => {
              setDeclineOpen(false)
              void send('decline', { reason: r.key, note })
            }}
          />
        ))}
        <PillInput value={note} onChangeText={setNote} placeholder="Anything the agent should know? (optional)" maxLength={140} accessibilityLabel="Decline note" />
      </Sheet>
    </DecisionFrame>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    loading: { flex: 1, backgroundColor: t.colors.canvas, paddingTop: t.space.xxl, alignItems: 'center' },
    loadingInk: { color: t.colors.ink2 },
    head: { gap: t.space.sm },
    body: { ...t.type.body, color: t.colors.ink },
    note: { ...t.type.callout, color: t.colors.ink2 },
    suggestion: { ...t.type.calloutMedium, color: t.colors.ink2 },
    risk: { color: t.colors.risk },
    footNote: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center' },
    question: { gap: t.space.sm },
    questionText: { ...t.type.bodyMedium, color: t.colors.ink },
    cardTitle: { ...t.type.bodyMedium, color: t.colors.ink }
  })
