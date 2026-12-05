/**
 * A1 diagnostics (feasibility §9b A1, BRIEF rule 11). Two checks Kuda runs on the S26 Ultra:
 *  1. Device security: Class 3 biometrics + StrongBox, plus a throwaway StrongBox key probe.
 *  2. Runtime proof against the dev backend: ws-ticket → gateway.ready → client.capabilities
 *     → session.list → one streamed prompt.
 *
 * A2: the proof authenticates as a paired backend with a freshly minted hardware-key device
 * token (one token, one ws-ticket). The A1 pasted dev token is gone (its provider was removed
 * from hq-dev). The token is never stored or logged (SR-9, SR-22).
 */
import { useFocusEffect } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'

import { APP_NAME } from '../src/app-info'
import { metrics } from '../src/metrics'
import type { MetricsSummary } from '../src/metrics/dogfood'
import { backendStore, clientFor, hostOf } from '../src/backends'
import type { BackendRecord } from '../src/backends/store'
import { createGatewayClient, HERMES_PIN } from '../src/hermes'
import { createLogger } from '../src/log'
import {
  getDeviceSecurityInfo,
  probeHardwareKey,
  securityVerdict,
  type DeviceSecurityInfo,
  type HardwareKeyProbe
} from '../src/platform/device-security'
import { DEFAULT_PROMPT, ProofInputError, runRuntimeProof, type ProofGatewayClient, type ProofResult, type ProofStep } from '../src/proof/runtime-proof'
import { PillButton } from '../src/ui/buttons'
import { DetailScreen } from '../src/ui/detail'
import { SectionHeader } from '../src/ui/lists'
import { ScreenTitle } from '../src/ui/screen-title'
import { useTheme, useThemedStyles, type Theme } from '../src/ui/theme'

const log = createLogger('a1-proof')

function Row({ label, value, good }: { label: string; value: string; good?: boolean }) {
  const styles = useThemedStyles(makeStyles)
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, good === true && styles.good, good === false && styles.bad]}>{value}</Text>
    </View>
  )
}

function StepLine({ step }: { step: ProofStep }) {
  const styles = useThemedStyles(makeStyles)
  return (
    <View style={styles.step} accessibilityLabel={`${step.name} ${step.ok ? 'passed' : 'failed'}`}>
      <Text style={[styles.stepMark, step.ok ? styles.good : styles.bad]}>{step.ok ? 'Pass' : 'Fail'}</Text>
      <View style={styles.stepBody}>
        <Text style={styles.stepName}>
          {step.name} <Text style={styles.muted}>{step.ms} ms</Text>
        </Text>
        <Text style={styles.stepDetail}>{step.detail}</Text>
      </View>
    </View>
  )
}

function readSecurityInfo(): DeviceSecurityInfo {
  try {
    return getDeviceSecurityInfo()
  } catch (error) {
    log.error('security info failed', error)
    return { platform: 'other', implemented: false }
  }
}

export default function Diagnostics() {
  const styles = useThemedStyles(makeStyles)
  const { colors: c } = useTheme()
  const [info] = useState<DeviceSecurityInfo>(readSecurityInfo)
  const [probe, setProbe] = useState<HardwareKeyProbe | undefined>()
  const [probing, setProbing] = useState(false)

  const [backends, setBackends] = useState<BackendRecord[] | null>(null)
  const [running, setRunning] = useState(false)
  const [steps, setSteps] = useState<ProofStep[]>([])
  const [reply, setReply] = useState('')
  const [result, setResult] = useState<ProofResult | null>(null)
  const [inputError, setInputError] = useState('')
  const [startedAt, setStartedAt] = useState('')

  useFocusEffect(
    useCallback(() => {
      backendStore
        .list()
        .then((all) => setBackends(all.filter((b) => b.status === 'active')))
        .catch(() => setBackends([]))
    }, [])
  )

  const verdict = useMemo(() => securityVerdict(info, probe), [info, probe])
  const isIOS = info.platform === 'ios'
  // Android checks Class 3 biometrics against StrongBox; iOS checks it against the Secure Enclave.
  const hardwareOk = isIOS
    ? verdict.biometricClass3 && verdict.secureEnclave === true
    : verdict.biometricClass3 && verdict.strongBox

  const runProbe = useCallback(async () => {
    setProbing(true)
    try {
      setProbe(await probeHardwareKey())
    } catch (error) {
      setProbe({ ok: false, error: error instanceof Error ? error.name : 'error' })
    } finally {
      setProbing(false)
    }
  }, [])

  const runProof = useCallback(async (backend: BackendRecord | undefined) => {
    setRunning(true)
    setSteps([])
    setReply('')
    setResult(null)
    setInputError('')
    setStartedAt(new Date().toISOString())
    try {
      if (!backend) throw new ProofInputError('Pair a backend first (Home > Pair a backend)')
      const token = await clientFor(backend).token()
      const r = await runRuntimeProof(
        { origin: backend.origin, token },
        {
          fetch: (url, init) => fetch(url, init),
          createClient: (options) => createGatewayClient(options) as unknown as ProofGatewayClient,
          createSocket: (url, protocols) => new WebSocket(url, protocols),
          onStep: (step) => {
            log.info('step', { name: step.name, ok: step.ok, ms: step.ms })
            setSteps((prev) => [...prev, step])
          },
          onDelta: (text) => setReply((prev) => prev + text)
        }
      )
      setResult(r)
    } catch (error) {
      if (error instanceof ProofInputError) setInputError(error.message)
      else {
        log.error('proof crashed', error)
        setInputError('The proof crashed; see the step list.')
      }
    } finally {
      setRunning(false)
    }
  }, [])

  return (
    <DetailScreen keyboardShouldPersistTaps="handled">
      <ScreenTitle title="Diagnostics" subline={`${APP_NAME} · Hermes pin ${HERMES_PIN.tag} (${HERMES_PIN.sha.slice(0, 11)})`} />
      <View style={styles.section}>
        <SectionHeader title="1. Device security" />
        {info ? (
          <View style={styles.card}>
            <Row label="Device" value={`${info.manufacturer ?? '?'} ${info.model ?? ''}`.trim()} />
            {isIOS ? (
              <Row label="iOS" value={info.release ? `${info.release} (${info.biometryType ?? 'no biometry'})` : info.platform} />
            ) : (
              <Row label="Android" value={info.release ? `${info.release} (API ${info.sdkInt})` : info.platform} />
            )}
            <Row
              label={isIOS ? 'Strong biometric' : 'Class 3 biometric'}
              value={info.biometricStrong ?? (info.implemented ? '?' : 'not available in this build')}
              good={verdict?.biometricClass3}
            />
            {isIOS ? (
              <Row
                label="Secure Enclave"
                value={info.secureEnclaveAvailable === undefined ? '?' : info.secureEnclaveAvailable ? 'present' : 'absent'}
                good={info.secureEnclaveAvailable}
              />
            ) : (
              <Row label="StrongBox feature" value={info.strongBoxFeature === undefined ? '?' : info.strongBoxFeature ? 'present' : 'absent'} good={info.strongBoxFeature} />
            )}
            {probe ? (
              <Row
                label={isIOS ? 'Secure Enclave key probe' : 'StrongBox key probe'}
                value={
                  probe.ok
                    ? `${probe.securityLevel}, keygen ${probe.generateMs?.toFixed(0)} ms, sign median ${probe.signMsMedian?.toFixed(1)} ms (max ${probe.signMsMax?.toFixed(1)})`
                    : `failed: ${probe.error}`
                }
                good={probe.ok && probe.securityLevel === (isIOS ? 'secure_hardware' : 'strongbox')}
              />
            ) : null}
            <PillButton title={isIOS ? 'Run Secure Enclave key probe' : 'Run StrongBox key probe'} kind="secondary" compact onPress={() => void runProbe()} busy={probing} />
            {verdict ? (
              <Text style={[styles.verdict, hardwareOk ? styles.good : styles.bad]}>
                {`${isIOS ? 'Strong biometric + Secure Enclave' : 'Class 3 biometric + StrongBox'}: ${hardwareOk ? 'OK' : 'NOT confirmed'}`}
              </Text>
            ) : null}
          </View>
        ) : (
          <ActivityIndicator color={c.ink2} />
        )}
      </View>

      <View style={styles.section}>
        <SectionHeader title="2. Runtime proof" />
        <View style={styles.card}>
          <Text style={styles.muted}>Authenticates with this phone&apos;s hardware key (a fresh device token).</Text>
          <Text style={styles.muted}>Prompt: “{DEFAULT_PROMPT}”</Text>
          {backends && backends.length === 0 ? (
            <PillButton title="Run proof" onPress={() => void runProof(undefined)} disabled={running} />
          ) : null}
          {(backends ?? []).map((b) => (
            <PillButton key={b.id} title={`Run proof: ${hostOf(b.origin)}`} accessibilityLabel={`Run proof against ${hostOf(b.origin)}`} onPress={() => void runProof(b)} disabled={running} busy={running} />
          ))}
          {inputError ? <Text style={styles.bad}>{inputError}</Text> : null}
          {startedAt ? <Text style={styles.muted}>Run started {startedAt}</Text> : null}
          {steps.map((s) => (
            <StepLine key={s.name} step={s} />
          ))}
          {reply ? (
            <View style={styles.reply}>
              <Text style={styles.label}>Streamed reply</Text>
              <Text style={styles.body}>{reply}</Text>
            </View>
          ) : null}
          {result ? (
            <Text style={[styles.verdict, result.ok ? styles.good : styles.bad]}>
              {result.ok ? `Runtime proof passed (${result.deltas} deltas)` : 'Runtime proof failed'}
            </Text>
          ) : null}
        </View>
      </View>

      <DogfoodSection />
    </DetailScreen>
  )
}

const secs = (ms: number | null) => (ms === null ? 'no samples yet' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

/**
 * PRD §15 M-6 to M-9, counted on this phone only (AC-62, SR-22). HQ has no crash or analytics
 * SDK: nothing below leaves the phone unless Kuda reads it out in the weekly check.
 */
function DogfoodSection() {
  const styles = useThemedStyles(makeStyles)
  const [s, setS] = useState<MetricsSummary | null>(null)
  useFocusEffect(
    useCallback(() => {
      void metrics.summary().then(setS).catch(() => setS(null))
    }, [])
  )
  return (
    <View style={styles.section}>
      <SectionHeader title="3. Dogfood metrics (this phone only)" />
      <View style={styles.card} testID="dogfood-metrics">
        <Text style={styles.muted}>Counted here and never sent. HQ has no crash reporting or analytics. No message text, commands or tokens are recorded: only counts and times.</Text>
        {s ? (
          <>
            <Row label="M-6 Crash-free sessions" value={s.crashFreePct === null ? 'no sessions yet' : `${s.crashFreePct}% of ${s.sessions}`} good={s.crashFreePct === null ? undefined : s.crashFreePct >= 99.5} />
            <Row label="M-7 Push latency p95" value={`${secs(s.pushP95Ms)}${s.pushSamples ? ` (${s.pushSamples})` : ''}`} good={s.pushP95Ms === null ? undefined : s.pushP95Ms <= 30_000} />
            <Row label="M-8 Reconnect p50" value={`${secs(s.reconnectP50Ms)}${s.reconnectSamples ? ` (${s.reconnectSamples})` : ''}`} good={s.reconnectP50Ms === null ? undefined : s.reconnectP50Ms <= 3000} />
            <Row label="M-9 Slow down shown" value={`${s.slowDownsThisWeek} this week${s.slowDownsPerWeek !== null ? `, ${s.slowDownsPerWeek}/week` : ''}`} good={s.slowDownsThisWeek <= 2} />
            <Text style={styles.muted}>Since {new Date(s.since).toISOString().slice(0, 10)}. M-1 to M-3 come from the backend: `hermes hq metrics`.</Text>
          </>
        ) : (
          <Text style={styles.muted}>Loading…</Text>
        )}
        <PillButton title="Reset" accessibilityLabel="Reset dogfood metrics" kind="secondary" compact onPress={() => void metrics.reset().then(() => metrics.summary().then(setS))} />
      </View>
    </View>
  )
}

const makeStyles = ({ colors: c, radius, space, type }: Theme) =>
  StyleSheet.create({
    section: { gap: space.xxs },
    card: { backgroundColor: c.surface, borderRadius: radius.card, padding: space.screen, gap: space.sm },
    row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.sm },
    rowLabel: { ...type.calloutMedium, color: c.ink, flexShrink: 0 },
    rowValue: { ...type.callout, color: c.ink, flex: 1, textAlign: 'right' },
    label: { ...type.calloutMedium, color: c.ink },
    body: { ...type.callout, color: c.ink },
    step: { flexDirection: 'row', gap: space.sm, paddingVertical: space.xxs },
    stepMark: { ...type.captionMedium, width: space.xxl - space.xxs },
    stepBody: { flex: 1 },
    stepName: { ...type.calloutMedium, color: c.ink },
    stepDetail: { ...type.callout, color: c.ink2 },
    reply: { gap: space.xxs, paddingTop: space.xs },
    verdict: { ...type.bodyMedium, paddingTop: space.xs },
    muted: { ...type.callout, color: c.ink2 },
    good: { color: c.ok },
    bad: { color: c.risk }
  })
