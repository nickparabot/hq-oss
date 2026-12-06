/**
 * SR-43 link step screens (presentational only): pair the phone by QR/CLI, then link that same
 * phone to the user's Visa account. No router, no Visa client, no keys — the route in
 * app/visa/link.tsx owns the flow, so these render the same in Jest and in the app.
 */
import { Text, View } from 'react-native'

import { ROLE_LABEL, type Business, type VisaRole } from '../visa/businesses'
import { Button, Card, Fact, Notice, styles, usePalette } from './index'
import { space } from './theme'
import { roleSummary } from './visa-pair'

function clock(unixS: number): string {
  const d = new Date(unixS * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function LinkReview({
  business,
  phoneName,
  busy,
  error,
  onLink,
  onCancel
}: {
  business: Business
  phoneName: string
  busy: boolean
  error: string
  onLink: () => void
  onCancel: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-link-review">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`Link this phone to ${business.name}`}
      </Text>
      <Text style={[styles.body, { color: p.text }]}>
        {`This phone is already set up for ${business.name}. Signing in to Muchiround Visa ties it to your account so it can approve for ${business.name}. Nothing is paired again and nothing is removed.`}
      </Text>
      <Card>
        <Fact label="Address" value={business.host} />
        <Fact label="Your role" value={business.role ? ROLE_LABEL[business.role] : 'None'} />
        <Fact label="This phone" value={phoneName} />
      </Card>
      <Notice>{roleSummary(business.role, business.name)}</Notice>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button title={busy ? 'Linking…' : 'Link this phone'} onPress={onLink} busy={busy} />
      <Button title="Cancel" kind="secondary" onPress={onCancel} disabled={busy} />
    </View>
  )
}

export function LinkDone({
  business,
  phoneName,
  role,
  onOpen
}: {
  business: string
  phoneName: string
  role: VisaRole
  onOpen: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-link-done">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`${phoneName} is linked`}
      </Text>
      <Notice tone="good">
        {role === 'owner'
          ? `This phone is your Visa phone for ${business}. It can approve your next phone.`
          : `This phone is linked to ${business}. ${roleSummary(role, business)}`}
      </Notice>
      <Button title="Open" onPress={onOpen} />
    </View>
  )
}

/**
 * A staff/viewer seat is a grant from the owner's phone (SR-41), so the link waits. The phone is
 * NOT downgraded while it waits: it keeps working exactly as it did before the link.
 */
export function LinkPending({
  business,
  role,
  pendingUntil,
  onDone
}: {
  business: string
  role: VisaRole
  pendingUntil: number
  onDone: () => void
}) {
  const p = usePalette()
  return (
    <View style={{ gap: space.md }} testID="visa-link-pending">
      <Text style={[styles.h1, { color: p.text }]} accessibilityRole="header">
        {`Waiting for the owner of ${business} to approve`}
      </Text>
      <Text style={[styles.body, { color: p.text }]}>
        {`Your account has the ${ROLE_LABEL[role]} seat here, so the owner approves this link on their phone. This phone keeps working as it does now until they do.`}
      </Text>
      <Notice>{`Waiting until ${clock(pendingUntil)}. If nobody approves by then, the link is cancelled and this phone stays as it is.`}</Notice>
      <Button title="Done" onPress={onDone} />
    </View>
  )
}
