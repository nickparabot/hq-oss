/**
 * Screens for setting up a phone through Muchiround Visa (HQ D11 A-V2; spec v1.1 Flow 2 steps
 * 3, 5-8, Flow 3 step 3, Flow 4; AC-87, AC-91, AC-92, AC-94, SR-45).
 *
 * Presentational only: no router, no Visa client, no keys. The routes in app/visa/ own the flow;
 * these take data and callbacks so they render the same in Jest, the web QA harness and the app.
 */
import { useEffect, useRef } from 'react'
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native'

import type { BackendRecord } from '../backends/store'
import { READ_ONLY_BAR, VIEW_ONLY_COMPOSER } from '../backends/role'
import { ROLE_LABEL, type Business, type VisaRole } from '../visa/businesses'
import type { PairApprover } from '../visa/pair'
import { Button, Card, Chip, Fact, Notice, styles, useNow, usePalette } from './index'
import { radius, space, type } from './theme'

/** "ABCD:EFGH:IJKL:MNOP" -> "ABCD EFGH IJKL MNOP" (spec: 16 characters in 4 groups of 4). */
export function codeGroups(fingerprint: string): string {
  return fingerprint.replace(/:/g, ' ')
}

export type RowState =
  | { kind: 'new' }
  | { kind: 'set_up' }
  | { kind: 'waiting'; approver: PairApprover }
  | { kind: 'expired' }
  /** AC-104: a recovery past its 72 h is not expired — it can finish becoming the owner phone. */
  | { kind: 'recovery_ready' }

/** A pending record's deadline in unix seconds (AC-FO-9; the record carries it from pair.ts). */
export function pendingDeadline(record: Pick<BackendRecord, 'pendingUntil' | 'pairedAt'>): number {
  return record.pendingUntil ?? record.pairedAt
}

/**
 * SR-43 link step: the record to link, when this business is already set up on a phone that was
 * paired by QR/CLI (no Visa identity yet). A Visa-paired phone has nothing to link; a pending or
 * revoked one is not trusted, so neither is offered.
 */
export function linkableRecord(b: Business, records: readonly BackendRecord[]): BackendRecord | undefined {
  if (!b.role) return undefined
  return records.find((r) => r.origin === b.origin && r.status === 'active' && !r.visaOrg && !r.role)
}

/**
 * A business row's state from this phone's backends (AC-87): set up, waiting, expired, or not set
 * up. A pending record whose window has passed is expired, never waiting (AC-FO-9): otherwise a
 * restart mid-window leaves a permanent "waiting" row with no button. A recovery is the exception
 * (AC-104): nobody approves it, so its deadline is when it activates, not when it dies.
 */
export function rowState(b: Business, records: readonly BackendRecord[], now = Date.now()): RowState {
  const mine = records.filter((r) => r.origin === b.origin && r.status !== 'revoked')
  if (mine.some((r) => r.status === 'active')) return { kind: 'set_up' }
  const pending = mine.find((r) => r.status === 'pending')
  if (pending) {
    if (pendingDeadline(pending) * 1000 <= now) {
      return pending.approver === 'recovery' ? { kind: 'recovery_ready' } : { kind: 'expired' }
    }
    return { kind: 'waiting', approver: pending.approver ?? 'owner' }
  }
  return { kind: 'new' }
}

/** The chip a waiting business shows (AC-91, AC-104). */
export function waitingChip(approver: PairApprover): string {
  if (approver === 'ops') return 'Waiting for Muchiround'
  if (approver === 'recovery') return 'Recovery in progress'
  return 'Waiting for the owner'
}

export function BusinessList({
  businesses,
  states,
  onSetUp,
  onOpen,
  onRestart,
  onCheck,
  onLink,
  linkTarget
}: {
  businesses: readonly Business[]
  states: Record<string, RowState>
  onSetUp: (b: Business) => void
  onOpen: (b: Business) => void
  onRestart: (b: Business) => void
  /** AC-104: finish a recovery whose 72 h are up. Never the restart path. */
  onCheck?: (b: Business) => void
  /** SR-43 link step: offered only on a phone that is ALREADY paired to this business. */
  onLink?: (b: Business, record: BackendRecord) => void
  linkTarget?: (b: Business) => BackendRecord | undefined
}) {
  const p = usePalette()
  if (!businesses.length) {
    return (
      <Text style={[styles.body, { color: p.muted }]} testID="no-businesses">
        {"You're signed in, but you don't belong to any business on HQ yet. If someone invited you, open their email on this phone."}
      </Text>
    )
  }
  return (
    <View style={{ gap: space.sm }} testID="business-list">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        Your businesses
      </Text>
      {businesses.map((b) => {
        const st = states[b.orgId] ?? { kind: 'new' }
        return (
          <Card key={b.orgId}>
            <Text style={[styles.h2, { color: p.text }]}>{b.name}</Text>
            <Text style={[styles.body, { color: p.muted }]}>{b.host}</Text>
            <View style={{ flexDirection: 'row', gap: space.xs, flexWrap: 'wrap' }}>
              {b.role ? <Chip text={ROLE_LABEL[b.role]} tone="muted" /> : null}
              {st.kind === 'set_up' ? <Chip text="Set up on this phone" tone="good" dot /> : null}
              {st.kind === 'waiting' ? <Chip text={waitingChip(st.approver)} tone="warn" dot /> : null}
              {st.kind === 'expired' ? <Chip text="Expired" tone="muted" dot /> : null}
              {st.kind === 'recovery_ready' ? <Chip text="Recovery ready" tone="good" dot /> : null}
            </View>
            {st.kind === 'set_up' ? (
              <View style={{ gap: space.xs }}>
                <Button title="Open" kind="secondary" onPress={() => onOpen(b)} />
                {onLink && linkTarget?.(b) ? (
                  <Button title="Link this phone to Muchiround Visa" kind="secondary" onPress={() => onLink(b, linkTarget(b) as BackendRecord)} />
                ) : null}
              </View>
            ) : st.kind === 'new' ? (
              <Button title="Set up this phone" onPress={() => onSetUp(b)} disabled={!b.role} />
            ) : st.kind === 'expired' ? (
              <Button title="Start again" onPress={() => onRestart(b)} disabled={!b.role} />
            ) : st.kind === 'recovery_ready' ? (
              <Button title="Check now" onPress={() => onCheck?.(b)} disabled={!onCheck} />
            ) : null}
            {!b.role ? <Text style={[styles.body, { color: p.muted }]}>Your account has no HQ role in this business yet. Ask the owner.</Text> : null}
          </Card>
        )
      })}
    </View>
  )
}

/** What this phone will be able to do (AC-3 trust summary, SR-45 wording). */
export function roleSummary(role: VisaRole | null, business: string): string {
  if (role === 'owner') return `This phone will be able to do anything you can do on ${business}.`
  if (role === 'staff') return `You can chat with the team but not approve. The owner of ${business} can see your chats with the team.`
  return `View only: you'll be able to read ${business}, not send or approve. Read-only in the app.`
}

export function SetupReview({
  business,
  name,
  onName,
  busy,
  error,
  onSetUp,
  onCancel
}: {
  business: Business
  name: string
  onName: (s: string) => void
  busy: boolean
  error: string
  onSetUp: () => void
  onCancel: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-setup-review">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {business.name}
      </Text>
      <Card>
        <Fact label="Address" value={business.host} />
        <Fact label="Your role" value={business.role ? ROLE_LABEL[business.role] : 'None'} />
      </Card>
      <Notice>{roleSummary(business.role, business.name)}</Notice>
      <Text style={[styles.factLabel, { color: p.muted }]}>Name for this phone</Text>
      <TextInput
        style={[styles.input, { color: p.text, borderColor: p.border, backgroundColor: p.card }]}
        value={name}
        onChangeText={onName}
        maxLength={64}
        editable={!busy}
        accessibilityLabel="Name for this phone"
      />
      <Text style={[styles.body, { color: p.muted }]}>
        {"You'll confirm with your fingerprint, then sign in to Muchiround Visa once more so this phone is tied to you."}
      </Text>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button title={busy ? 'Setting up…' : 'Set up this phone'} onPress={onSetUp} busy={busy} />
      <Button title="Cancel" kind="secondary" onPress={onCancel} disabled={busy} />
    </View>
  )
}

/** The org-MFA 403 (spike F-5, AC-94, spec Flow 2 step 3 fallback). */
export function TwoStepRequired({ business, busy, onSetUp, onCancel }: { business: string; busy: boolean; onSetUp: () => void; onCancel: () => void }) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-two-step">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        Set up two-step sign-in
      </Text>
      <Text style={[styles.body, { color: p.text }]}>{`Your account needs two-step protection before you can use ${business}.`}</Text>
      <Card>
        <Text style={[styles.body, { color: p.text }]}>
          {'Muchiround Visa will ask you to add a second step when you sign in: your fingerprint (a passkey, recommended) or an authenticator app. Then write down your backup codes and keep them at home.'}
        </Text>
      </Card>
      <Text style={[styles.body, { color: p.muted }]}>{"If Visa doesn't ask you, contact Kudapara."}</Text>
      <Button title={busy ? 'Waiting for Muchiround Visa…' : 'Set it up'} onPress={onSetUp} busy={busy} />
      <Button title="Not now" kind="secondary" onPress={onCancel} disabled={busy} />
    </View>
  )
}

function CodeCard({ fingerprint, label }: { fingerprint: string; label: string }) {
  const p = usePalette()
  const code = codeGroups(fingerprint)
  return (
    <Card>
      <Text style={[styles.factLabel, { color: p.muted }]}>{label}</Text>
      <Text style={[type.mono, { color: p.text, fontSize: 28, lineHeight: 36, letterSpacing: 1 }]} selectable accessibilityLabel={`${label}: ${code.split('').join(' ')}`} testID="pair-code">
        {code}
      </Text>
    </Card>
  )
}

function clock(unixS: number): string {
  const d = new Date(unixS * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "Fri 14 Nov, 16:24" — a 72 h deadline needs a day, not just a clock. */
export function whenLabel(unixS: number): string {
  const d = new Date(unixS * 1000)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${days[d.getDay()]} ${d.getDate()} ${months[d.getMonth()]}, ${clock(unixS)}`
}

/** Shared formatter for the recovery countdown (body phrase + Time left Fact). */
export function recoveryTimeLeft(pendingUntil: number, nowS: number): { fact: string; phrase: string } {
  const remaining = pendingUntil - nowS
  if (remaining <= 0) return { fact: 'Ready — tap Check now', phrase: 'any minute now' }
  if (remaining < 3600) return { fact: '<1 hour', phrase: 'less than an hour from now' }
  // Floor, never round up (1 h 0 m 1 s is about 1 hour, not 2): the phrase carries the "about".
  const hours = Math.floor(remaining / 3600)
  if (hours === 1) return { fact: '1 hour', phrase: 'about 1 hour from now' }
  return { fact: `${hours} hours`, phrase: `about ${hours} hours from now` }
}

function PendingHeader({ approver, business, name }: { approver: PairApprover; business: string; name: string }) {
  const p = usePalette()
  if (approver === 'ops') return <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">Muchiround is approving this phone</Text>
  if (approver === 'recovery') return <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">{`${business} is recovering its owner phone`}</Text>
  return <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">{`Waiting for the owner of ${business} to approve`}</Text>
}

/**
 * Waiting screens (AC-91, AC-92, AC-104; PO-4). Owner's first phone: Muchiround ops confirms at a
 * terminal (30 min, break-glass). Staff / viewer / the owner's next phone: an owner phone approves
 * (SR-41, 10 min). A recovery (AC-104) waits for nobody: `business` has no owner phone, this phone
 * becomes one when the 72 h are up, and it keeps waiting after this screen is closed.
 *
 * Spec 4.D: the live countdown line on every waiting screen. Recomputed from the wall clock every
 * tick, so a backgrounded app is right the moment it is resumed (PO-4). At the deadline the screen
 * says so once via `onExpired` and the route switches to `PendingExpired`.
 */
export function countdownText(pendingUntil: number, nowMs = Date.now()): string {
  const leftS = Math.max(0, pendingUntil - Math.floor(nowMs / 1000))
  const minutes = Math.floor(leftS / 60)
  const left = minutes < 1 ? 'less than a minute left' : minutes === 1 ? 'about 1 minute left' : `about ${minutes} minutes left`
  return `Waiting until ${clock(pendingUntil)} — ${left}. Leaving this screen cancels the set-up.`
}
export function PendingApproval({
  record,
  business,
  approver,
  pendingUntil,
  nowSeconds,
  checking = false,
  checkNotice = null,
  onCancel,
  onCheck,
  onExpired
}: {
  record: Pick<BackendRecord, 'fingerprint' | 'name'>
  business: string
  approver: PairApprover
  pendingUntil: number
  /** Recovery only: the countdown's "now" (tests pass it; the app uses the clock). */
  nowSeconds?: number
  /** Recovery only: whether a Check now request is currently in flight. */
  checking?: boolean
  /** Recovery only: feedback from the latest Check now tap, shown directly adjacent to Check now. */
  checkNotice?: { tone: 'warn' | 'error'; text: string } | null
  onCancel: () => void
  /** Recovery only: check once, right now, whether the phone has become the owner phone. */
  onCheck?: () => void
  onExpired?: () => void
}) {
  const p = usePalette()
  const recovery = approver === 'recovery'
  // The countdown ticks (a 72 h screen re-read on every render would show a stale hour); the
  // 10/30 min screens need the finer tick so the last-minute wording and the deadline are exact.
  const tick = useNow(recovery ? 60_000 : 1_000)
  const now = nowSeconds ?? Math.floor(tick / 1000)
  const timeLeft = recoveryTimeLeft(pendingUntil, now)
  // Spec 4.E: at the deadline the screen says so once and the route switches to PendingExpired.
  const left = pendingUntil - now
  const fired = useRef(false)
  useEffect(() => {
    if (left > 0 || !onExpired || fired.current) return
    fired.current = true
    onExpired()
  }, [left, onExpired])
  return (
    <View style={{ gap: space.md }} testID={recovery ? 'visa-pending-recovery' : approver === 'ops' ? 'visa-pending-ops' : 'visa-pending-owner'}>
      <PendingHeader approver={approver} business={business} name={record.name} />
      <Text style={[styles.body, { color: p.text }]}>
        {approver === 'ops'
          ? `Someone at Muchiround is checking this phone before it joins ${business}. It usually takes a few minutes.`
          : recovery
            ? `No phone can approve new phones for ${business} right now, so this phone is recovering owner access. It becomes the owner phone on ${whenLabel(pendingUntil)} (${timeLeft.phrase}), unless Muchiround stops it. You don't need to call anyone.`
            : `Show this screen to the owner. They check this code on their phone and approve “${record.name}”. Muchiround can't approve it for them.`}
      </Text>
      {recovery ? null : <CodeCard fingerprint={record.fingerprint} label="This phone's code" />}
      {approver === 'owner' ? <Notice>The owner should be next to you, or on a video call, when they approve.</Notice> : null}
      {approver === 'ops' ? <Notice>If you contact us, give us this code.</Notice> : null}
      {recovery ? (
        <>
          <Card>
            <Fact label="Becomes the owner phone" value={whenLabel(pendingUntil)} />
            <Fact label="Time left" value={timeLeft.fact} />
            <Fact label="Your business" value={business} />
          </Card>
          <Notice>
            {"Keep this phone switched on and this app installed. If it's lost or wiped before then, set the phone up again and the 72 hours start again."}
          </Notice>
        </>
      ) : null}
      {recovery ? (
        <Text style={[styles.body, { color: p.muted }]}>
          This phone stays in the list while it waits, even if you close the app.
        </Text>
      ) : (
        <View style={[styles.row, { justifyContent: 'flex-start' }]}>
          <ActivityIndicator color={p.primary} />
          <Text style={[styles.body, { color: p.muted, flex: 1 }]} testID="pair-countdown">
            {countdownText(pendingUntil, now * 1000)}
          </Text>
        </View>
      )}
      {recovery && onCheck ? <Button title="Check now" kind="secondary" onPress={onCheck} busy={checking} /> : null}
      {recovery && checkNotice ? <Notice tone={checkNotice.tone}>{checkNotice.text}</Notice> : null}
      <Button title={recovery ? 'Close' : 'Cancel set-up'} kind="secondary" onPress={onCancel} />
    </View>
  )
}

/**
 * AC-104: a recovery whose 72 h are up. Nobody approves a recovery and it activates by itself, so
 * this is not an expiry: the record and its keys stay on the phone and one check finishes it.
 */
export function RecoveryReady({
  business,
  checking = false,
  checkNotice = null,
  onCheck,
  onCancel
}: {
  business: string
  checking?: boolean
  checkNotice?: { tone: 'warn' | 'error'; text: string } | null
  onCheck: () => void
  onCancel: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-recovery-ready">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`${business} can have its owner phone back`}
      </Text>
      <Text style={[styles.body, { color: p.text }]}>The 72 hours are up. Tap Check now to finish becoming the owner phone.</Text>
      <Button title="Check now" onPress={onCheck} busy={checking} />
      {checkNotice ? <Notice tone={checkNotice.tone}>{checkNotice.text}</Notice> : null}
      <Button title="Close" kind="secondary" onPress={onCancel} disabled={checking} />
    </View>
  )
}

/** Spec 4.E: the named end of a lapsed window. One action forward, never a generic failure. */
export function PendingExpired({ onStartAgain, onCancel }: { onStartAgain: () => void; onCancel: () => void }) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-pending-expired">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        This request expired
      </Text>
      <Text style={[styles.body, { color: p.text }]}>
        {"Nobody approved this phone in time, so the request was closed and this phone wasn't set up. Nothing was kept."}
      </Text>
      <Notice>If you still need this phone, start again. The owner needs to be ready to approve when you do.</Notice>
      <Button title="Start again" onPress={onStartAgain} />
      <Button title="Close" kind="secondary" onPress={onCancel} />
    </View>
  )
}

export function SetupDone({
  name,
  business,
  role,
  firstOwner = false,
  onOpen
}: {
  name: string
  business: string
  role: VisaRole
  /** Spec 4.B: the connector says this phone bootstrapped the business (auto-adopt). */
  firstOwner?: boolean
  onOpen: () => void
}) {
  const p = usePalette()
  const notice =
    role === 'owner' && firstOwner
      ? `This is your first phone for ${business}. It's the owner phone — it can approve every other phone and device for ${business}. There's no call to wait for: Muchiround Visa already confirmed you as an owner.`
      : role === 'owner'
        ? `This phone can now approve for ${business}. It's the start of your approval chain: your next phone is approved from this one.`
        : `You're in ${business}. ${roleSummary(role, business)}`
  return (
    <View style={{ gap: space.md }} testID="visa-setup-done">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`${name} is set up`}
      </Text>
      <Notice tone="good">{notice}</Notice>
      <Button title="Open" onPress={onOpen} />
    </View>
  )
}

export function SetupFailed({ message, onRetry, onDone }: { message: string; onRetry: () => void; onDone: () => void }) {
  return (
    <View style={{ gap: space.md }} testID="visa-setup-failed">
      <Notice tone="error">{message}</Notice>
      <Button title="Try again" onPress={onRetry} />
      <Button title="Done" kind="secondary" onPress={onDone} />
    </View>
  )
}

/** The slim "Read-only in the app" bar on every viewer screen (spec Flow 4 step 4, SR-45). */
export function ReadOnlyBar({ onInfo }: { onInfo?: () => void }) {
  const p = usePalette()
  return (
    <Pressable
      onPress={onInfo}
      disabled={!onInfo}
      accessibilityRole={onInfo ? 'button' : 'text'}
      accessibilityLabel={READ_ONLY_BAR}
      style={{ backgroundColor: p.warnBg, borderRadius: radius.pill, paddingHorizontal: space.md, paddingVertical: space.xs, alignSelf: 'stretch', minHeight: 48, justifyContent: 'center' }}
      testID="read-only-bar"
    >
      <Text style={[type.captionMedium, { color: p.warnText, textAlign: 'center' }]}>{READ_ONLY_BAR}</Text>
    </Pressable>
  )
}

/** Replaces the composer for a viewer (spec Flow 4 step 4). */
export function ViewOnlyComposer() {
  const p = usePalette()
  return (
    <View style={{ padding: space.md, borderRadius: radius.pill, backgroundColor: p.card, minHeight: 52, justifyContent: 'center' }} testID="view-only-composer" accessibilityRole="text">
      <Text style={[styles.body, { color: p.muted, textAlign: 'center' }]}>{VIEW_ONLY_COMPOSER}</Text>
    </View>
  )
}
