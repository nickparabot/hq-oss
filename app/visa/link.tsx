/**
 * "Link this phone to Muchiround Visa" (SR-43, second half; pairing.md 12).
 *
 * Reachable from "Your businesses" on a phone that is ALREADY paired to that business by QR/CLI.
 * The pilot path: pair the phone first (D11 3a), then sign in to Visa on the same phone. Before
 * this screen the second step dead-ended on `owner_recovery_unsupported` — a dead end for the
 * owner's own onboarding, not a recovery case.
 *
 * review -> Class 3 fingerprint + the keys this phone already holds -> connector challenge ->
 * Visa sign-in -> POST /pair/visa (stage "link") -> linked (owner seat, live now) or waiting (a
 * staff/viewer seat is approved by the owner's phone, SR-41).
 *
 * Nothing is created and nothing is deleted: on failure the phone keeps working exactly as before.
 * FLAG_SECURE (AC-82): the screen shows the business and the phone's role.
 */
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'

import { appFetch, backendStore, deviceKeys } from '../../src/backends'
import type { BackendRecord } from '../../src/backends/store'
import { createLogger } from '../../src/log'
import { keyErrorCode, keyErrorMessage } from '../../src/pairing/key-api'
import { Button, Notice, styles, usePalette } from '../../src/ui'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { LinkDone, LinkPending, LinkReview } from '../../src/ui/visa-link'
import { VisaError, visa, visaErrorText } from '../../src/visa'
import { clearBusiness, peekBusiness, type Business } from '../../src/visa/businesses'
import { VisaLinkError, linkVisaIdentity, visaLinkErrorText, type VisaLinkDeps } from '../../src/visa/link'

const log = createLogger('visa-link')

type Phase = 'review' | 'working' | 'done' | 'pending' | 'failed'

/** One message for any failure (codes only are logged; never a token or an email). */
export function linkErrorText(e: unknown, business: string): string {
  if (e instanceof VisaLinkError) return visaLinkErrorText(e.code, business)
  if (e instanceof VisaError) return visaErrorText(e.code) ?? ''
  return keyErrorMessage(e)
}

function errorCode(e: unknown): string {
  if (e instanceof VisaLinkError || e instanceof VisaError) return e.code
  return keyErrorCode(e)
}

export function VisaLink({
  business,
  record,
  deps
}: {
  business: Business
  record: BackendRecord
  deps: VisaLinkDeps & { store: { update: (id: string, patch: Partial<Omit<BackendRecord, 'id'>>) => Promise<unknown> } }
}) {
  const p = usePalette()
  const [phase, setPhase] = useState<Phase>('review')
  const [error, setError] = useState('')
  const [linked, setLinked] = useState<BackendRecord | null>(null)

  const link = async () => {
    setError('')
    setPhase('working')
    try {
      const out = await linkVisaIdentity(business, record, deps, {
        title: `Link this phone to ${business.name}?`,
        subtitle: 'Confirm with your fingerprint',
        description: `This phone stays paired. ${business.name} sees that it is your Visa phone.`,
        cancel: 'Cancel'
      })
      log.info('visa link', { applied: out.applied, role: out.role, level: record.securityLevel })
      await deps.store.update(record.id, {
        role: out.role,
        visaOrg: business.orgId,
        business: business.name,
        displayName: record.displayName ?? business.name,
        approvalKey: true,
        approver: out.applied ? undefined : 'owner',
        pendingUntil: out.pendingUntil
      })
      setLinked(out.record)
      setPhase(out.applied ? 'done' : 'pending')
    } catch (e) {
      log.warn('visa link failed', { reason: errorCode(e) })
      // A cancelled Visa page or fingerprint prompt goes back to the review quietly.
      const quiet = (e instanceof VisaError && e.code === 'cancelled') || keyErrorCode(e) === 'biometric_cancelled'
      setError(quiet ? '' : linkErrorText(e, business.name))
      setPhase(quiet ? 'review' : 'failed')
    }
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: p.bg }]} edges={['bottom', 'left', 'right']}>
      <KeyboardAwareScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        {phase === 'review' || phase === 'working' ? (
          <LinkReview
            business={business}
            phoneName={record.name}
            busy={phase === 'working'}
            error={error}
            onLink={() => void link()}
            onCancel={() => router.back()}
          />
        ) : null}
        {phase === 'done' && linked ? (
          <LinkDone
            business={business.name}
            phoneName={linked.name}
            role={linked.role ?? 'owner'}
            onOpen={() => router.replace({ pathname: '/backend/[id]', params: { id: linked.id } })}
          />
        ) : null}
        {phase === 'pending' && linked ? (
          <LinkPending
            business={business.name}
            role={linked.role ?? 'staff'}
            pendingUntil={linked.pendingUntil ?? record.pairedAt}
            onDone={() => router.replace('/')}
          />
        ) : null}
        {phase === 'failed' ? (
          <>
            <Notice tone="error">{error}</Notice>
            <Button title="Try again" onPress={() => setPhase('review')} />
            <Button title="Done" kind="secondary" onPress={() => router.replace('/')} />
          </>
        ) : null}
      </KeyboardAwareScrollView>
    </SafeAreaView>
  )
}

function VisaLinkRoute() {
  const params = useLocalSearchParams<{ org?: string; backend?: string }>()
  const [business] = useState(() => peekBusiness(String(params.org ?? '')))
  const [record, setRecord] = useState<BackendRecord | null>(null)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let live = true
    void backendStore
      .get(String(params.backend ?? ''))
      .then((r) => live && setRecord(r && r.status === 'active' ? r : null))
      .catch(() => live && setRecord(null))
      .then(() => live && setLoaded(true))
    return () => {
      live = false
      clearBusiness()
    }
  }, [params.backend])

  if (!business || !record) {
    return (
      <SafeAreaView style={[styles.screen]} edges={['bottom', 'left', 'right']}>
        <KeyboardAwareScrollView contentContainerStyle={styles.content}>
          <Notice tone="error">
            {loaded ? 'Set this phone up on that business first, then link it.' : 'Loading this phone…'}
          </Notice>
          <Button title="Back" onPress={() => router.replace('/visa')} />
        </KeyboardAwareScrollView>
      </SafeAreaView>
    )
  }
  return <VisaLink business={business} record={record} deps={{ keys: deviceKeys, fetch: appFetch, store: backendStore, visa }} />
}

// AC-82 / SR-21: always FLAG_SECURE, set before the first render.
export default withSecureSurface(VisaLinkRoute)
