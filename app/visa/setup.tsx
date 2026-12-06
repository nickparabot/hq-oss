/**
 * "Set up this phone" for one business through Muchiround Visa (HQ D11 A-V2; spec v1.1 Flow 2
 * steps 3 and 6-8, Flow 4; AC-88, AC-91, AC-92, AC-94; pairing.md section 10).
 *
 * review -> (org MFA 403 -> "Set up two-step sign-in") -> Class 3 fingerprint + keys -> connector
 * challenge -> Visa sign-in bound to this key -> tenant token -> POST /pair/visa -> waiting:
 *  - staff / viewer / the owner's next phone: "Waiting for the owner … to approve" (10 min, SR-41),
 *    with a live countdown;
 *  - legacy "approver: ops" (spec 4.F): honest copy, no call promised, same countdown.
 * The countdown hitting zero, or the poll timing out, lands on "This request expired" with
 * "Start again" and deletes the pending record and both keys (spec 4.E, AC-FO-8; PO-3/PO-4/PO-5).
 * Leaving the waiting screen deletes the pending record and both keys (AC-91), as CLI pairing does.
 *
 * FLAG_SECURE (AC-82): the screen shows the phone's code and the account's business.
 */
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'

import { appFetch, backendStore, clientFor, deviceKeys, forgetBackend } from '../../src/backends'
import { BackendHttpError, waitForActivation } from '../../src/backends/client'
import type { BackendRecord, BackendStore } from '../../src/backends/store'
import { createLogger } from '../../src/log'
import { keyErrorCode, keyErrorMessage } from '../../src/pairing/key-api'
import { PairingInputError, canonicalDeviceName } from '../../src/pairing/protocol'
import { Button, Notice, styles, usePalette } from '../../src/ui'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { PendingApproval, PendingExpired, RecoveryReady, SetupDone, SetupFailed, SetupReview, TwoStepRequired, whenLabel } from '../../src/ui/visa-pair'
import { visa, VisaError, visaErrorText } from '../../src/visa'
import { clearBusiness, peekBusiness, type Business } from '../../src/visa/businesses'
import { VisaPairError, checkBusinessAccess, prepareVisaPairing, redeemVisaPairing, visaPairErrorText, type VisaPairDeps } from '../../src/visa/pair'

const log = createLogger('visa-pair')

type Phase = 'review' | 'working' | 'two_step' | 'pending' | 'recovery_ready' | 'expired' | 'done' | 'failed'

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
  const [checkNotice, setCheckNotice] = useState<{ tone: 'warn' | 'error'; text: string } | null>(null)
  const cancelled = useRef(false)
  // A registered record that is not active yet: leaving the screen wipes it (AC-91, N-14) — except
  // a recovery (AC-104), which waits 72 h and must survive the app being closed.
  const unconfirmed = useRef<BackendRecord | null>(null)
  // Bumped by every attempt (and by "Start again"), so a straggling poll from an older attempt
  // cannot move the screen after the window lapsed (AC-FO-8).
  const attempt = useRef(0)
  const expired = useRef(false)

  useEffect(
    () => () => {
      cancelled.current = true
      const rec = unconfirmed.current
      unconfirmed.current = null
      if (rec && rec.approver !== 'recovery') forgetBackend(rec).catch((e: unknown) => log.error('pending cleanup failed', e))
    },
    []
  )

  /**
   * Spec 4.E / AC-FO-8: the window lapsed. The request is closed whether the deadline passed under
   * our eyes or the network dropped, so the local record and both keys go now and the user gets a
   * named screen instead of a generic failure that says "contact Kudapara".
   *
   * AC-104 is the exception: a recovery is approved by nobody and activates at the deadline, so
   * there is nothing to close and nothing to delete. The record and its keys stay, and the screen
   * offers the one check that finishes it.
   */
  const expire = async (rec: BackendRecord | null) => {
    if (expired.current) return
    expired.current = true
    attempt.current += 1
    const target = rec ?? unconfirmed.current ?? record
    if (target?.approver === 'recovery') {
      setRecord(target)
      setPhase('recovery_ready')
      return
    }
    unconfirmed.current = null
    if (target) await forgetBackend(target).catch((e: unknown) => log.error('expired cleanup failed', e))
    setRecord(null)
    setPhase('expired')
  }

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
    const mine = ++attempt.current
    const stale = () => cancelled.current || attempt.current !== mine
    try {
      // Step 0 first: an account without two-step sign-in never gets keys or a fingerprint prompt.
      await checkBusinessAccess(business, deps.visa)
      const prepared = await prepareVisaPairing(business, name, deps, {
        title: `Set up this phone for ${business.name}?`,
        subtitle: 'Confirm with your fingerprint',
        description: business.role === 'owner' ? `This phone will be able to do anything you can do on ${business.name}.` : `This phone joins ${business.name}.`,
        cancel: 'Cancel'
      })
      if (stale()) return
      const out = await redeemVisaPairing(business, prepared, deps)
      if (stale()) {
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
      if (out.approver === 'recovery') {
        // AC-104: nobody approves this one — it becomes an owner phone when the 72 h are up, and
        // it may be closed and reopened in the meantime (cancelPending keeps the record).
        return
      }
      const result = await waitForActivation(clientFor(out.record), {
        intervalMs: 3000,
        timeoutMs: Math.max(0, out.pendingUntil * 1000 - Date.now()),
        isCancelled: () => stale()
      })
      // A lapse (or a start-again) already took this screen to the expired state.
      if (stale() || expired.current) return
      if (result === 'active') {
        unconfirmed.current = null
        await deps.store.update(out.record.id, { status: 'active', pendingUntil: undefined })
        setPhase('done')
      } else if (result === 'timeout') {
        await expire(out.record)
      }
    } catch (e) {
      if (stale()) return
      const terminal = e instanceof VisaPairError && ['visa_disabled', 'owner_not_enrolled', 'owner_recovery_unsupported', 'not_member', 'rejected', 'kid_unknown'].includes(e.code)
      fail(e, terminal ? 'failed' : 'review')
    }
  }

  /** AC-FO-8: "Start again" from the expired screen runs a fresh request, not a dead end. */
  const startAgain = () => {
    expired.current = false
    cancelled.current = false
    setError('')
    void setUp()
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
    // AC-104: a recovery keeps waiting after this screen closes (it is the whole point of the
    // 72 h countdown). Every other pending set-up is discarded on leaving (AC-91, N-14).
    if (rec && rec.approver !== 'recovery') await forgetBackend(rec)
    router.replace('/')
  }

  /** Recovery: one check, right now (the phone polls nothing for 72 h in the background). */
  const checkRecovery = async () => {
    const rec = record ?? unconfirmed.current
    if (!rec) return
    setCheckNotice(null)
    setError('')
    setBusy(true)
    try {
      await clientFor(rec).capabilities()
      await deps.store.update(rec.id, { status: 'active', pendingUntil: undefined, approver: undefined })
      setRecord({ ...rec, status: 'active', pendingUntil: undefined, approver: undefined })
      unconfirmed.current = null
      setPhase('done')
    } catch (e) {
      if (e instanceof BackendHttpError && e.status === 401) {
        setCheckNotice({
          tone: 'warn',
          text: `Still waiting. This phone becomes the owner phone on ${whenLabel(rec.pendingUntil ?? rec.pairedAt)}.`
        })
      } else {
        setCheckNotice({
          tone: 'error',
          text: 'Could not reach the backend. Try again when you have a connection.'
        })
      }
    } finally {
      setBusy(false)
    }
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
          <>
            {error ? <Notice tone="error">{error}</Notice> : null}
            <PendingApproval
              record={record}
              business={business.name}
              approver={record.approver ?? 'owner'}
              pendingUntil={record.pendingUntil ?? record.pairedAt}
              checking={busy}
              checkNotice={checkNotice}
              onCancel={() => void cancelPending()}
              onCheck={record.approver === 'recovery' ? () => void checkRecovery() : undefined}
              onExpired={() => void expire(unconfirmed.current)}
            />
          </>
        ) : null}
        {phase === 'expired' ? <PendingExpired onStartAgain={startAgain} onCancel={() => router.replace('/')} /> : null}
        {phase === 'recovery_ready' && record ? (
          <RecoveryReady
            business={business.name}
            checking={busy}
            checkNotice={checkNotice}
            onCheck={() => void checkRecovery()}
            onCancel={() => router.replace('/')}
          />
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
