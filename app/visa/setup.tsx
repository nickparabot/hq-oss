/**
 * "Set up this phone" for one business through Muchiround Visa (HQ D11 A-V2; spec v1.1 Flow 2
 * steps 3 and 6-8, Flow 4; AC-88, AC-91, AC-92, AC-94; pairing.md section 10).
 *
 * review -> (org MFA 403 -> "Set up two-step sign-in") -> Class 3 fingerprint + keys -> connector
 * challenge -> Visa sign-in bound to this key -> tenant token -> POST /pair/visa -> waiting:
 *  - owner's first phone: "Muchiround will call you to confirm this phone" (ops, 30 min, Q-3a);
 *  - staff / viewer / the owner's next phone: "Waiting for the owner … to approve" (10 min, SR-41).
 * Leaving the waiting screen deletes the pending record and both keys (AC-91), as CLI pairing does.
 *
 * FLAG_SECURE (AC-82): the screen shows the phone's code and the account's business.
 */
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'

import { appFetch, backendStore, clientFor, deviceKeys, forgetBackend } from '../../src/backends'
import { waitForActivation } from '../../src/backends/client'
import type { BackendRecord, BackendStore } from '../../src/backends/store'
import { createLogger } from '../../src/log'
import { keyErrorCode, keyErrorMessage } from '../../src/pairing/key-api'
import { PairingInputError, canonicalDeviceName } from '../../src/pairing/protocol'
import { Button, Notice, styles, usePalette } from '../../src/ui'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { PendingApproval, SetupDone, SetupFailed, SetupReview, TwoStepRequired } from '../../src/ui/visa-pair'
import { visa, VisaError, visaErrorText } from '../../src/visa'
import { clearBusiness, peekBusiness, type Business } from '../../src/visa/businesses'
import { VisaPairError, checkBusinessAccess, prepareVisaPairing, redeemVisaPairing, visaPairErrorText, type VisaPairDeps } from '../../src/visa/pair'

const log = createLogger('visa-pair')

type Phase = 'review' | 'working' | 'two_step' | 'pending' | 'done' | 'failed'

function defaultName(): string {
  const caps = deviceKeys.capabilities()
  const raw = [caps.manufacturer, caps.model].filter(Boolean).join(' ') || 'My phone'
  try {
    return canonicalDeviceName(raw.charAt(0).toUpperCase() + raw.slice(1))
  } catch {
    return 'My phone'
  }
}

/** One message for any failure in the flow (codes only are logged; never a token or email). */
export function setupErrorText(e: unknown, business: string): string {
  if (e instanceof VisaPairError) return visaPairErrorText(e.code, business)
  if (e instanceof VisaError) return visaErrorText(e.code) ?? ''
  if (e instanceof PairingInputError) return e.message
  return keyErrorCode(e) === 'error' ? 'Could not create the hardware key.' : keyErrorMessage(e)
}

function errorCode(e: unknown): string {
  if (e instanceof VisaPairError || e instanceof VisaError) return e.code
  return keyErrorCode(e)
}

export function VisaSetup({ business, deps }: { business: Business; deps: VisaPairDeps & { store: Pick<BackendStore, 'put' | 'update'> } }) {
  const p = usePalette()
  const [name, setName] = useState(defaultName)
  const [phase, setPhase] = useState<Phase>('review')
  const [error, setError] = useState('')
  const [record, setRecord] = useState<BackendRecord | null>(null)
  const [busy, setBusy] = useState(false)
  const cancelled = useRef(false)
  // A registered record that is not active yet: leaving the screen wipes it (AC-91, N-14).
  const unconfirmed = useRef<BackendRecord | null>(null)

  useEffect(
    () => () => {
      cancelled.current = true
      const rec = unconfirmed.current
      unconfirmed.current = null
      if (rec) forgetBackend(rec).catch((e: unknown) => log.error('pending cleanup failed', e))
    },
    []
  )

  const fail = (e: unknown, back: Phase) => {
    log.warn('visa set-up failed', { reason: errorCode(e) })
    if (e instanceof VisaPairError && e.code === 'mfa_required') {
      setError('')
      setPhase('two_step')
      return
    }
    // A cancelled Visa page goes back to the review quietly.
    setError(e instanceof VisaError && e.code === 'cancelled' ? '' : setupErrorText(e, business.name))
    setPhase(back)
  }

  const setUp = async () => {
    setError('')
    setPhase('working')
    try {
      // Step 0 first: an account without two-step sign-in never gets keys or a fingerprint prompt.
      await checkBusinessAccess(business, deps.visa)
      const prepared = await prepareVisaPairing(business, name, deps, {
        title: `Set up this phone for ${business.name}?`,
        subtitle: 'Confirm with your fingerprint',
        description: business.role === 'owner' ? `This phone will be able to do anything you can do on ${business.name}.` : `This phone joins ${business.name}.`,
        cancel: 'Cancel'
      })
      if (cancelled.current) return
      const out = await redeemVisaPairing(business, prepared, deps)
      if (cancelled.current) {
        await forgetBackend(out.record)
        return
      }
      log.info('visa registered', { role: out.role, approver: out.approver, level: out.record.securityLevel })
      setRecord(out.record)
      if (out.record.status === 'active') {
        setPhase('done')
        return
      }
      unconfirmed.current = out.record
      setPhase('pending')
      const result = await waitForActivation(clientFor(out.record), {
        intervalMs: 3000,
        timeoutMs: Math.max(0, out.pendingUntil * 1000 - Date.now()),
        isCancelled: () => cancelled.current
      })
      if (cancelled.current) return
      unconfirmed.current = null
      if (result === 'active') {
        await deps.store.update(out.record.id, { status: 'active', pendingUntil: undefined })
        setPhase('done')
      } else {
        await forgetBackend(out.record)
        setError("This phone wasn't confirmed. Try again, or contact Kudapara.")
        setPhase('failed')
      }
    } catch (e) {
      const terminal = e instanceof VisaPairError && ['visa_disabled', 'owner_not_enrolled', 'owner_recovery_unsupported', 'not_member', 'rejected', 'kid_unknown'].includes(e.code)
      fail(e, terminal ? 'failed' : 'review')
    }
  }

  const setUpTwoStep = async () => {
    setBusy(true)
    try {
      // A fresh Visa sign-in: with the org's MFA requirement Visa asks to enrol a second step.
      await deps.visa.signIn()
      setPhase('review')
      await setUp()
    } catch (e) {
      fail(e, 'two_step')
    } finally {
      setBusy(false)
    }
  }

  const cancelPending = async () => {
    cancelled.current = true
    const rec = unconfirmed.current ?? record
    unconfirmed.current = null
    if (rec) await forgetBackend(rec)
    router.replace('/')
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: p.bg }]} edges={['bottom', 'left', 'right']}>
      <KeyboardAwareScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        {phase === 'review' || phase === 'working' ? (
          <SetupReview business={business} name={name} onName={setName} busy={phase === 'working'} error={error} onSetUp={() => void setUp()} onCancel={() => router.back()} />
        ) : null}
        {phase === 'two_step' ? (
          <>
            {error ? <Notice tone="error">{error}</Notice> : null}
            <TwoStepRequired business={business.name} busy={busy} onSetUp={() => void setUpTwoStep()} onCancel={() => router.back()} />
          </>
        ) : null}
        {phase === 'pending' && record ? (
          <PendingApproval record={record} business={business.name} approver={record.approver ?? 'owner'} pendingUntil={record.pendingUntil ?? record.pairedAt} onCancel={() => void cancelPending()} />
        ) : null}
        {phase === 'done' && record ? (
          <SetupDone name={record.name} business={business.name} role={record.role ?? 'viewer'} onOpen={() => router.replace({ pathname: '/backend/[id]', params: { id: record.id } })} />
        ) : null}
        {phase === 'failed' ? <SetupFailed message={error} onRetry={() => setPhase('review')} onDone={() => router.replace('/')} /> : null}
      </KeyboardAwareScrollView>
    </SafeAreaView>
  )
}

function VisaSetupRoute() {
  const params = useLocalSearchParams<{ org?: string }>()
  const [business] = useState(() => peekBusiness(String(params.org ?? '')))
  useEffect(() => () => clearBusiness(), [])
  if (!business) {
    return (
      <SafeAreaView style={[styles.screen]} edges={['bottom', 'left', 'right']}>
        <KeyboardAwareScrollView contentContainerStyle={styles.content}>
          <Notice tone="error">Choose the business again.</Notice>
          <Button title="Back" onPress={() => router.replace('/visa')} />
        </KeyboardAwareScrollView>
      </SafeAreaView>
    )
  }
  return <VisaSetup business={business} deps={{ keys: deviceKeys, fetch: appFetch, store: backendStore, visa }} />
}

// AC-82 / SR-21: always FLAG_SECURE, set before the first render.
export default withSecureSurface(VisaSetupRoute)
