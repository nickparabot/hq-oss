/**
 * Screens for setting up a phone through Muchiround Visa (HQ D11 A-V2; spec v1.1 Flow 2 steps
 * 3, 5-8, Flow 3 step 3, Flow 4; AC-87, AC-91, AC-92, AC-94, SR-45).
 *
 * Presentational only: no router, no Visa client, no keys. The routes in app/visa/ own the flow;
 * these take data and callbacks so they render the same in Jest, the web QA harness and the app.
 */
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native'

import type { BackendRecord } from '../backends/store'
import { READ_ONLY_BAR, VIEW_ONLY_COMPOSER } from '../backends/role'
import { ROLE_LABEL, type Business, type VisaRole } from '../visa/businesses'
import { Button, Card, Chip, Fact, Notice, styles, usePalette } from './index'
import { radius, space, type } from './theme'

/** "ABCD:EFGH:IJKL:MNOP" -> "ABCD EFGH IJKL MNOP" (spec: 16 characters in 4 groups of 4). */
export function codeGroups(fingerprint: string): string {
  return fingerprint.replace(/:/g, ' ')
}

export type RowState = { kind: 'new' } | { kind: 'set_up' } | { kind: 'waiting'; approver: 'ops' | 'owner' }

/** A business row's state from this phone's backends (AC-87): set up, waiting, or not set up. */
export function rowState(b: Business, records: readonly BackendRecord[]): RowState {
  const mine = records.filter((r) => r.origin === b.origin && r.status !== 'revoked')
  if (mine.some((r) => r.status === 'active')) return { kind: 'set_up' }
  const waiting = mine.find((r) => r.status === 'pending')
  if (waiting) return { kind: 'waiting', approver: waiting.approver ?? 'owner' }
  return { kind: 'new' }
}

export function BusinessList({
  businesses,
  states,
  onSetUp,
  onOpen
}: {
  businesses: readonly Business[]
  states: Record<string, RowState>
  onSetUp: (b: Business) => void
  onOpen: (b: Business) => void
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
              {st.kind === 'waiting' ? <Chip text={st.approver === 'ops' ? 'Waiting for Muchiround' : 'Waiting for the owner'} tone="warn" dot /> : null}
            </View>
            {st.kind === 'set_up' ? (
              <Button title="Open" kind="secondary" onPress={() => onOpen(b)} />
            ) : st.kind === 'new' ? (
              <Button title="Set up this phone" onPress={() => onSetUp(b)} disabled={!b.role} />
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

/**
 * Waiting screens (AC-91, AC-92). Owner's first phone: Muchiround ops confirm by voice (Q-3a,
 * 30 min). Staff / viewer / the owner's next phone: an owner phone approves (SR-41, 10 min).
 */
export function PendingApproval({
  record,
  business,
  approver,
  pendingUntil,
  onCancel
}: {
  record: Pick<BackendRecord, 'fingerprint' | 'name'>
  business: string
  approver: 'ops' | 'owner'
  pendingUntil: number
  onCancel: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID={approver === 'ops' ? 'visa-pending-ops' : 'visa-pending-owner'}>
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {approver === 'ops' ? 'Muchiround will call you to confirm this phone' : `Waiting for the owner of ${business} to approve`}
      </Text>
      <Text style={[styles.body, { color: p.text }]}>
        {approver === 'ops'
          ? `Kudapara is confirming “${record.name}” for ${business}. This only happens once. When they call or send a voice note, read them this code:`
          : `Show this screen to the owner. They check this code on their phone and approve “${record.name}”. Muchiround can't approve it for them.`}
      </Text>
      <CodeCard fingerprint={record.fingerprint} label="This phone's code" />
      {approver === 'owner' ? <Notice>The owner should be next to you, or on a video call, when they approve.</Notice> : null}
      <View style={[styles.row, { justifyContent: 'flex-start' }]}>
        <ActivityIndicator color={p.primary} />
        <Text style={{ color: p.muted, flex: 1 }}>{`Waiting until ${clock(pendingUntil)}. Leaving this screen cancels the set-up.`}</Text>
      </View>
      <Button title="Cancel set-up" kind="secondary" onPress={onCancel} />
    </View>
  )
}

export function SetupDone({ name, business, role, onOpen }: { name: string; business: string; role: VisaRole; onOpen: () => void }) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-setup-done">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`${name} is set up`}
      </Text>
      <Notice tone="good">
        {role === 'owner' ? `This phone can now approve for ${business}. It's the start of your approval chain: your next phone is approved from this one.` : `You're in ${business}. ${roleSummary(role, business)}`}
      </Notice>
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
