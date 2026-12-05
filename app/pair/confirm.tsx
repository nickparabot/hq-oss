/**
 * Review → Class 3 biometric → redeem → wait for the operator's confirmation (B.2.3 steps 3-5,
 * pairing.md §5). Shows this phone's key fingerprint so the operator can compare it with the one
 * `hermes hq pair` prints before approving.
 *
 * D6a: the key is set large in mono (four groups of four) with an "It matches" / "No match" pair
 * of pills. The pills are guidance on the phone only: they never approve, redeem or cancel
 * anything. The binding confirmation stays the operator's y/n in the terminal; Cancel pairing is
 * unchanged.
 *
 * D7: the key reads 1 2 / 3 4 in numbered rows; the pills are compact and quiet so they read as a
 * self-check, not the action; "It matches" confirms with one line (answer y); Cancel pairing is a
 * text-weight button so it doesn't compete with "No match"; the wait spinner has a visible track.
 */
import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { appFetch, backendStore, clientFor, deviceKeys, forgetBackend, hostOf } from '../../src/backends'
import { waitForActivation } from '../../src/backends/client'
import type { BackendRecord } from '../../src/backends/store'
import { createLogger } from '../../src/log'
import { PAIR_ERROR_TEXT, PairError, discardKeys, preparePairing, redeemPairing, type PairDeps } from '../../src/pairing/flow'
import { keyErrorCode, keyErrorMessage } from '../../src/pairing/key-api'
import { clearPairing, peekPairing } from '../../src/pairing/pending'
import { PairingInputError, canonicalDeviceName } from '../../src/pairing/protocol'
import { Card, Fact, Notice, useTheme } from '../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../src/ui/buttons'
import { CompatNotice } from '../../src/ui/compat-gate'
import { Icon } from '../../src/ui/icon'
import { pairStyles } from '../../src/ui/pairing'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { Spinner } from '../../src/ui/spinner'
import { space, useThemedStyles, type Theme } from '../../src/ui/theme'

const log = createLogger('pair')

type Phase = 'review' | 'working' | 'pending' | 'done' | 'failed'

function defaultName(): string {
  const caps = deviceKeys.capabilities()
  const raw = [caps.manufacturer, caps.model].filter(Boolean).join(' ') || 'My phone'
  try {
    return canonicalDeviceName(raw.charAt(0).toUpperCase() + raw.slice(1))
  } catch {
    return 'My phone'
  }
}

type KeyCheck = 'unanswered' | 'match' | 'mismatch'

const toStart = () => router.replace('/')

function PairConfirm() {
  const s = useThemedStyles(pairStyles)
  const v = useThemedStyles(confirmStyles)
  const { colors: c } = useTheme()
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const [check, setCheck] = useState<KeyCheck>('unanswered')
  const [input] = useState(() => peekPairing())
  const [name, setName] = useState(defaultName)
  const [phase, setPhase] = useState<Phase>('review')
  const [error, setError] = useState('')
  const [record, setRecord] = useState<BackendRecord | null>(null)
  const cancelled = useRef(false)
  // A redeemed record that is not active yet. Leaving the screen (Back, cancel) while it is set
  // wipes it, so no pending record or keys outlive the screen (Security N-14).
  const unconfirmed = useRef<BackendRecord | null>(null)

  useEffect(
    () => () => {
      cancelled.current = true
      clearPairing()
      const rec = unconfirmed.current
      unconfirmed.current = null
      if (rec) forgetBackend(rec).catch((e: unknown) => log.error('pending cleanup failed', e))
    },
    []
  )

  if (!input) {
    return (
      <View style={s.screen}>
        <View style={[s.content, { paddingTop: top, paddingBottom: bottom + space.xxl }]}>
          <Notice tone="error">This pairing code has expired on the phone. Scan it again.</Notice>
          <PillButton title="Start again" onPress={() => router.replace('/pair')} />
        </View>
        <FloatingHeader leading="close" onLeading={toStart} />
      </View>
    )
  }

  const host = hostOf(input.origin)
  const caps = deviceKeys.capabilities()

  const pair = async () => {
    setError('')
    setPhase('working')
    const deps: PairDeps = { keys: deviceKeys, fetch: appFetch, store: backendStore }
    try {
      const prepared = await preparePairing(input, name, deps, {
        title: `Pair with ${host}?`,
        subtitle: 'Confirm with your fingerprint or face',
        description: 'This phone will be able to do anything you can do on this backend.',
        cancel: 'Cancel'
      })
      if (cancelled.current) {
        // The user left during the prompt: don't redeem, and don't keep the keys.
        await discardKeys(deviceKeys, prepared.backendId)
        return
      }
      const { record: rec } = await redeemPairing(input, prepared, deps)
      clearPairing()
      if (cancelled.current) {
        await forgetBackend(rec)
        return
      }
      log.info('redeemed', { status: rec.status, level: rec.securityLevel })
      setRecord(rec)
      if (rec.status === 'active') {
        setPhase('done')
        return
      }
      unconfirmed.current = rec
      setPhase('pending')
      const result = await waitForActivation(clientFor(rec), { isCancelled: () => cancelled.current })
      // Left the screen meanwhile: the unmount cleanup has wiped the record and keys.
      if (cancelled.current) return
      unconfirmed.current = null
      if (result === 'active') {
        await backendStore.update(rec.id, { status: 'active' })
        setPhase('done')
      } else if (result === 'timeout') {
        await forgetBackend(rec)
        setError('The backend did not confirm this phone within 5 minutes. Ask for a new code and pair again.')
        setPhase('failed')
      }
    } catch (e) {
      log.warn('pairing failed', { reason: e instanceof PairError ? e.code : keyErrorCode(e) })
      setError(
        e instanceof PairError ? e.message : e instanceof PairingInputError ? e.message : keyErrorCode(e) === 'error' ? PAIR_ERROR_TEXT.key : keyErrorMessage(e)
      )
      setPhase(e instanceof PairError && e.code !== 'network' && e.code !== 'server' ? 'failed' : 'review')
    }
  }

  const cancelPending = async () => {
    cancelled.current = true
    unconfirmed.current = null
    if (record) await forgetBackend(record)
    router.replace('/')
  }

  return (
    <View style={s.screen}>
      {/* A3.1: scrolls the focused field above the keyboard (edge-to-edge safe). */}
      <KeyboardAwareScrollView contentContainerStyle={[s.content, { paddingTop: top, paddingBottom: bottom + space.xxl }]} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        {phase === 'review' || phase === 'working' ? (
          <>
            <Text style={s.title} accessibilityRole="header">
              {host}
            </Text>
            <Card>
              <Fact label="Backend" value={input.origin} />
              {input.profile ? <Fact label="Profile" value={input.profile} /> : null}
              <Fact label="Code" value={input.via === 'qr' ? 'QR code' : `Typed code (${input.pairingId})`} />
            </Card>
            <Notice>This phone will be able to do anything you can do on {host}. Pair only a phone you control.</Notice>
            <Text style={s.label}>Name for this phone</Text>
            <TextInput
              style={s.field}
              value={name}
              onChangeText={setName}
              maxLength={64}
              editable={phase === 'review'}
              accessibilityLabel="Name for this phone"
              placeholderTextColor={c.ink3}
            />
            {caps.strongBox === false ? <Text style={s.note}>No StrongBox on this phone: the key is kept in the TEE.</Text> : null}
            {error ? <Notice tone="error">{error}</Notice> : null}
            <PillButton title="Pair with fingerprint" icon="fingerprint" onPress={() => void pair()} busy={phase === 'working'} />
            <PillButton title="Cancel" kind="secondary" onPress={toStart} disabled={phase === 'working'} />
          </>
        ) : null}

        {phase === 'pending' && record ? (
          <>
            <Text style={s.title} accessibilityRole="header">
              Confirm this phone on your computer
            </Text>
            <Text style={s.lede}>
              The terminal running <Text style={s.mono}>hermes hq pair</Text> now asks to pair “{record.name}”. Check that it shows the same key.
            </Text>
            <View style={v.keyCard} accessible accessibilityLabel={`This phone's key: ${record.fingerprint}`} testID="pair-key">
              <Text style={v.keyLabel}>This phone’s key</Text>
              {/* Two numbered rows, read left to right: 1 2 / 3 4 (four groups don't fit one row at 30 dp on a 360 dp phone). */}
              {keyRows(record.fingerprint).map((row, r) => (
                <View key={`row-${r}`} style={v.keyRow} testID="pair-key-row">
                  {row.map((g, i) => (
                    <View key={`${r}-${i}-${g}`} style={v.keyCell}>
                      <Text style={v.keyIndex}>{r * 2 + i + 1}</Text>
                      <Text style={v.keyGroup} selectable>
                        {g}
                      </Text>
                    </View>
                  ))}
                </View>
              ))}
              <View style={v.protection}>
                <Icon name="shieldCheck" size="sm" color="ink2" />
                <Fact label="Key protection" value={record.securityLevel === 'strongbox' ? 'StrongBox (hardware)' : record.securityLevel.toUpperCase()} />
              </View>
            </View>
            {/* Guidance only (Security t_8465b7de): the pills set local state and nothing else. The
                binding answer is the operator's y/n in the terminal. */}
            {check === 'unanswered' ? (
              <View style={s.group}>
                <Text style={v.question}>Does it match the key in the terminal?</Text>
                <View style={v.pills}>
                  <View style={v.pill}>
                    <PillButton title="It matches" icon="check" kind="secondary" compact accessibilityLabel="The key matches" onPress={() => setCheck('match')} testID="key-match" />
                  </View>
                  <View style={v.pill}>
                    <PillButton title="No match" icon="close" kind="danger" compact accessibilityLabel="The key doesn't match" onPress={() => setCheck('mismatch')} testID="key-mismatch" />
                  </View>
                </View>
              </View>
            ) : check === 'match' ? (
              <View style={v.verdict} testID="key-verdict">
                <View style={v.verdictHead}>
                  <Icon name="check" size="sm" color="ok" />
                  <Text style={v.verdictTitle}>It matches</Text>
                </View>
                <Text style={v.verdictBody}>Then answer y in the terminal.</Text>
              </View>
            ) : (
              <Notice tone="error">Don’t approve it. Answer n in the terminal, cancel pairing here, and pair again with a new code.</Notice>
            )}
            <View style={v.waiting}>
              <Spinner />
              <Text style={s.note}>Waiting for confirmation (up to 5 minutes)</Text>
            </View>
            <PillButton title="Cancel pairing" kind="text" compact onPress={() => void cancelPending()} />
          </>
        ) : null}

        {phase === 'done' && record ? (
          <>
            <View style={v.doneBadge}>
              <Icon name="check" size="lg" color="ok" />
            </View>
            <Text style={s.title} accessibilityRole="header">
              Paired
            </Text>
            <Notice tone="good">This phone is paired with {host}.</Notice>
            {record.status === 'active' ? <CompatNotice record={record} /> : null}
            <PillButton title="Open backend" onPress={() => router.replace({ pathname: '/backend/[id]', params: { id: record.id } })} />
          </>
        ) : null}

        {phase === 'failed' ? (
          <>
            <Text style={s.title} accessibilityRole="header">
              Not paired
            </Text>
            <Notice tone="error">{error}</Notice>
            <PillButton title="Pair again" onPress={() => router.replace('/pair')} />
            <PillButton title="Done" kind="secondary" onPress={toStart} />
          </>
        ) : null}
      </KeyboardAwareScrollView>
      <FloatingHeader leading="back" onLeading={() => router.back()} />
    </View>
  )
}

/** `abcd:efgh:ijkl:mnop` as two rows of two groups, so the reading order is 1 2 / 3 4. */
export function keyRows(fingerprint: string): string[][] {
  const groups = fingerprint.split(':').filter(Boolean)
  const rows: string[][] = []
  for (let i = 0; i < groups.length; i += 2) rows.push(groups.slice(i, i + 2))
  return rows
}

const confirmStyles = (t: Theme) =>
  StyleSheet.create({
    keyCard: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, padding: t.space.screen, gap: t.space.sm },
    keyLabel: { ...t.type.captionMedium, color: t.colors.ink2 },
    keyRow: { flexDirection: 'row', gap: t.space.lg },
    keyCell: { flex: 1, flexDirection: 'row', alignItems: 'baseline', gap: t.space.xs },
    keyIndex: { ...t.type.captionMedium, color: t.colors.ink3, minWidth: t.space.sm },
    keyGroup: { ...t.type.monoDisplay, color: t.colors.ink },
    protection: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    question: { ...t.type.bodyMedium, color: t.colors.ink },
    verdict: { gap: t.space.xxs },
    verdictHead: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    verdictTitle: { ...t.type.bodyMedium, color: t.colors.ink },
    verdictBody: { ...t.type.callout, color: t.colors.ink2 },
    pills: { flexDirection: 'row', gap: t.space.sm },
    pill: { flex: 1 },
    waiting: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    doneBadge: {
      width: t.size.primaryTap,
      height: t.size.primaryTap,
      borderRadius: t.radius.circle(t.size.primaryTap),
      backgroundColor: t.colors.surface,
      alignItems: 'center',
      justifyContent: 'center'
    }
  })

// AC-82 / SR-21 (R-SCR-1): always FLAG_SECURE, set before the first render, whatever the setting.
export default withSecureSurface(PairConfirm)
