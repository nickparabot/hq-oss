/**
 * One paired backend: what this phone is on it, what it can do (B.2.4: full operator scope in
 * dogfood, shown plainly), a connection check (ws-ticket → /api/ws → gateway.ready), the devices
 * list, and unpairing. A revoked phone is detected here (401 on the ticket or close 4403).
 * A7 (AC-8): the name and colour this phone shows the backend in (local only, never sent).
 */
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'

import { backendStore, clientFor, colorOf, confirmSelfRemoval, forgetBackend, hostOf, markRevoked as wipeAndMarkRevoked, renameBackend } from '../../../src/backends'
import { BACKEND_COLORS, cleanName, COLOR_NAMES, colorHex, MAX_NAME_CHARS, type BackendColor } from '../../../src/backends/identity'
import { BackendHttpError, type Capabilities } from '../../../src/backends/client'
import type { Compat } from '../../../src/backends/compat'
import { checkConnection, type ConnectOutcome, type SocketLike } from '../../../src/backends/connect'
import type { BackendRecord } from '../../../src/backends/store'
import { createLogger } from '../../../src/log'
import { keyErrorCode, keyErrorMessage } from '../../../src/pairing/key-api'
import { Button, Chip, Notice, StatusBadge } from '../../../src/ui'
import { DetailScreen, Group, InfoRow, NavRow } from '../../../src/ui/detail'
import { size, space, useScheme, useThemedStyles, type Theme } from '../../../src/ui/theme'
import { Icon } from '../../../src/ui/icon'
import { CompatMessage, rememberCompat } from '../../../src/ui/compat-gate'
import { showDialog } from '../../../src/ui/dialog-store'
import { IntegrationsCard, contractText } from '../../../src/ui/integrations-card'
import { ReadOnlyBar, waitingChip, whenLabel } from '../../../src/ui/visa-pair'
import { ROLE_LABEL } from '../../../src/visa/businesses'

const log = createLogger('backend')

const LEVEL_TEXT: Record<string, string> = {
  strongbox: 'StrongBox (separate security chip)',
  tee: 'TEE (secure area of the main chip)',
  secure_hardware: 'Secure hardware',
  unknown_secure: 'Secure hardware (type not reported)',
  software: 'Software',
  unknown: 'Unknown'
}

function when(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString()
}

export default function BackendDetail() {
  const st = useThemedStyles(makeStyles)
  const { id } = useLocalSearchParams<{ id: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [compat, setCompat] = useState<Compat | null>(null)
  const [capsError, setCapsError] = useState('')
  const [recoveryNotice, setRecoveryNotice] = useState<{ tone: 'warn' | 'error'; text: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [outcome, setOutcome] = useState<ConnectOutcome | null>(null)
  const [busy, setBusy] = useState(false)
  const [all, setAll] = useState<BackendRecord[]>([])
  const [name, setName] = useState('')
  const dark = useScheme() === 'dark'

  // Close 4403 = the backend confirmed the revoke: the keys are deleted now, not at Remove (N-6).
  const markRevoked = useCallback(async (rec: BackendRecord) => {
    const next = await wipeAndMarkRevoked(rec)
    if (next) setRecord(next)
  }, [])

  const load = useCallback(async () => {
    const list = await backendStore.list()
    const rec = list.find((b) => b.id === String(id)) ?? null
    setAll(list)
    setRecord(rec)
    setName(rec?.displayName ?? '')
    if (!rec || rec.status === 'revoked') return
    if (rec.status === 'pending') {
      // AC-104: a recovery phone is not refused, it is not the owner yet. Polling capabilities
      // would only paint a scary 401, so the screen shows the countdown instead.
      setCaps(null)
      setCapsError('')
      setRecoveryNotice(null)
      return
    }
    try {
      const next = await clientFor(rec).capabilities()
      setCaps(next)
      // AC-14: the same verdict the chat gate uses (and it refreshes the gate's cache).
      setCompat(rememberCompat(rec.id, next))
      setCapsError('')
      if (rec.status !== 'active') setRecord((await backendStore.update(rec.id, { status: 'active' })) ?? rec)
    } catch (e) {
      setCaps(null)
      setCapsError(
        e instanceof BackendHttpError && e.status === 401
          ? 'The backend refused this phone. It may have been revoked, or the phone clock is wrong.'
          : 'Could not reach the backend.'
      )
    }
  }, [id])

  useFocusEffect(
    useCallback(() => {
      load().catch((e: unknown) => log.error('load failed', e))
    }, [load])
  )

  if (record === undefined) return <View style={st.blank} />
  if (record === null) {
    return (
      <DetailScreen title="Backend">
        <Notice tone="error">This backend is no longer paired on this phone.</Notice>
        <Button title="Home" onPress={() => router.replace('/')} />
      </DetailScreen>
    )
  }

  const host = hostOf(record.origin)
  const color = colorOf(record, all)

  const saveName = async () => {
    const clean = cleanName(name)
    setName(clean)
    if (clean === (record.displayName ?? '')) return
    const next = await renameBackend(record.id, { displayName: clean || undefined })
    if (next) setRecord(next)
  }
  const pickColor = async (c: BackendColor) => {
    const next = await renameBackend(record.id, { color: c })
    if (next) {
      setRecord(next)
      setAll((cur) => cur.map((b) => (b.id === next.id ? next : b)))
    }
  }

  const check = async () => {
    setChecking(true)
    setOutcome(null)
    try {
      const result = await checkConnection(clientFor(record), (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike)
      setOutcome(result)
      if (!result.ok && result.reason === 'revoked') await markRevoked(record)
    } finally {
      setChecking(false)
    }
  }

  const isPendingRecovery = record.status === 'pending' && record.approver === 'recovery'

  /** AC-104: one check, right now — a recovery phone polling for 72 h would be absurd. */
  const checkRecovery = async () => {
    setRecoveryNotice(null)
    setBusy(true)
    try {
      await clientFor(record).capabilities()
      await backendStore.update(record.id, { status: 'active', pendingUntil: undefined, approver: undefined })
      await load()
    } catch (e) {
      if (e instanceof BackendHttpError && e.status === 401) {
        setRecoveryNotice({
          tone: 'warn',
          text: `Still waiting. This phone becomes the owner phone on ${whenLabel(record.pendingUntil ?? record.pairedAt)}.`
        })
      } else {
        setRecoveryNotice({
          tone: 'error',
          text: 'Could not reach the backend. Try again when you have a connection.'
        })
      }
    } finally {
      setBusy(false)
    }
  }

  /** AC-104 / SR-41: is this phone the only one that can approve new phones for its business? */
  const isLastOwnerPhone = async (rec: BackendRecord): Promise<boolean> => {
    if (rec.status !== 'active' || rec.role !== 'owner') return false
    try {
      const others = await clientFor(rec).devices()
      return !others.some((d) => d.id !== rec.deviceId && d.status === 'active' && d.role === 'owner')
    } catch {
      return false // can't tell: the connector's own 409 is the authority anyway
    }
  }

  const onlyOwnerCopy = (rec: BackendRecord): string =>
    `This is the only phone that can approve new phones for ${rec.business || host}. Set up another owner phone and approve it from this one first.\n\n` +
    'If this phone is lost or wiped, set up a new phone: it becomes the owner phone after 72 hours, automatically.'

  const unpair = () => {
    void (async () => {
      // The one-way door, closed before the prompt: unpairing the last owner phone leaves nobody
      // who can approve the next one (the 2026-11-11 dead end). The connector refuses it too.
      let lastOwner = false
      setBusy(true)
      try {
        lastOwner = await isLastOwnerPhone(record)
      } finally {
        setBusy(false)
      }
      if (lastOwner) {
        showDialog("Can't unpair this phone", onlyOwnerCopy(record))
        return
      }
      const confirmTitle = isPendingRecovery ? 'Cancel recovery?' : `Unpair from ${host}?`
      const confirmBody = isPendingRecovery
        ? "This stops the 72-hour recovery and deletes this phone's pending keys. If you still need this phone, you'll have to start recovery again."
        : 'The backend forgets this phone and the keys are deleted from it. You can pair again later.'
      const confirmAction = isPendingRecovery ? 'Cancel recovery' : 'Unpair'
      const cancelAction = isPendingRecovery ? 'Keep waiting' : 'Cancel'
      showDialog(confirmTitle, confirmBody, [
        { text: cancelAction, style: 'cancel' },
        {
          text: confirmAction,
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusy(true)
              try {
                if (record.status !== 'revoked') {
                  // N-2: a changed enrolment or a lockout must not stop the phone removing itself.
                  const gate = await confirmSelfRemoval(record, confirmTitle, 'Confirm with your fingerprint or face')
                  if (gate === 'bypassed') log.warn('unpair without biometric', { reason: 'approval key unusable' })
                  try {
                    await clientFor(record).revoke(record.deviceId)
                  } catch (e) {
                    // The connector says this is the last owner phone: keep everything, say why.
                    if (e instanceof BackendHttpError && e.status === 409 && e.code === 'last_owner_device') {
                      showDialog("Can't unpair this phone", onlyOwnerCopy(record))
                      return
                    }
                    // Already revoked or unreachable: still wipe locally (SR-19).
                    log.warn('server revoke failed', { status: e instanceof BackendHttpError ? e.status : 0 })
                  }
                }
                // forgetBackend closes the chat socket and wipes drafts too (every removal path).
                await forgetBackend(record)
                router.replace('/')
              } catch (e) {
                showDialog('Not unpaired', keyErrorCode(e) === 'error' ? 'Something went wrong.' : keyErrorMessage(e))
              } finally {
                setBusy(false)
              }
            })()
          }
        }
      ])
    })()
  }

  return (
    <DetailScreen>
      <View style={st.head}>
        <View style={st.titleRow}>
          <View style={[st.swatchDot, { backgroundColor: colorHex(color, dark) }]} />
          <Text style={st.title} accessibilityRole="header">
            {record.displayName || host}
          </Text>
        </View>
        {record.displayName ? <Text style={st.host}>{host}</Text> : null}
        {record.status === 'pending' ? (
          <Chip text={waitingChip(record.approver ?? 'owner')} tone="warn" dot />
        ) : (
          <StatusBadge status={record.status} />
        )}
      </View>

      {/* HQ D11 (spec 3.1, AC-90, SR-45): the seat, in words, before anything else on the screen. */}
      {/* AC-104: a recovery phone waits 72 h for nobody. Show the countdown, not an error. */}
      {record.status === 'pending' ? (
        isPendingRecovery ? (
          <>
            <Notice>
              {`This phone is recovering ${record.business || host}. There is no active owner phone right now, so this one becomes the owner phone on ${whenLabel(record.pendingUntil ?? record.pairedAt)}, automatically.`}
            </Notice>
            <Button title="Check now" kind="secondary" onPress={() => void checkRecovery()} busy={busy} />
            {recoveryNotice ? <Notice tone={recoveryNotice.tone}>{recoveryNotice.text}</Notice> : null}
          </>
        ) : null
      ) : record.status === 'revoked' ? (
        <Notice tone="error">The backend revoked this phone, and its keys have been deleted. Remove it here, then pair again if you still need it.</Notice>
      ) : record.role === 'viewer' ? (
        <ReadOnlyBar />
      ) : record.role === 'staff' ? (
        <Notice>You can chat with the team on {record.business || host}, but not approve. Read-only for decisions in the app.</Notice>
      ) : (
        <Notice>This phone can do anything you can do on {host} (full operator access while HQ is in testing).</Notice>
      )}
      {capsError && record.status !== 'revoked' ? <Notice tone="error">{capsError}</Notice> : null}
      {compat && record.status !== 'revoked' ? <CompatMessage compat={compat} /> : null}

      <Group title="On this phone">
        <View style={st.field}>
          <Text style={st.label}>Name on this phone</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            onEndEditing={() => void saveName()}
            onSubmitEditing={() => void saveName()}
            placeholder={host}
            placeholderTextColor={st.placeholder.color}
            maxLength={MAX_NAME_CHARS}
            returnKeyType="done"
            accessibilityLabel="Name on this phone"
            accessibilityHint="Only this phone uses it. Leave empty to show the address."
            style={st.input}
          />
        </View>
        <View style={st.field}>
          <Text style={st.label}>Colour</Text>
          <View style={st.swatches} accessibilityRole="radiogroup" accessibilityLabel="Colour">
            {BACKEND_COLORS.map((c) => {
              const selected = c === color
              return (
                <Pressable
                  key={c}
                  onPress={() => void pickColor(c)}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={COLOR_NAMES[c]}
                  testID={`color-${c}`}
                  style={st.swatchTap}
                >
                  <View style={[st.swatch, selected && st.swatchOn, { backgroundColor: colorHex(c, dark) }]}>{selected ? <Icon name="check" color="onPrimary" /> : null}</View>
                </Pressable>
              )
            })}
          </View>
        </View>
      </Group>

      <Group title="This phone's key">
        <InfoRow label="This phone" value={record.label} />
        {record.role ? (
          <InfoRow label="Your role" value={`${ROLE_LABEL[record.role]}${record.business ? ` in ${record.business}` : ''} (Muchiround Visa)`} />
        ) : null}
        <InfoRow label="Device id" value={record.deviceId} mono />
        <InfoRow label="Key" value={record.fingerprint} mono />
        <InfoRow label="Key protection" value={LEVEL_TEXT[record.securityLevel] ?? record.securityLevel} />
        {record.profile ? <InfoRow label="Default profile" value={record.profile} /> : null}
        <InfoRow label="Paired" value={when(record.pairedAt)} />
      </Group>

      {caps ? (
        <Group title="Backend">
          <InfoRow label="Connector" value={`${caps.connector?.name ?? 'hq-connector'} ${caps.connector?.version ?? '?'}`} />
          <InfoRow label="Hermes" value={caps.hermes?.version ?? '?'} />
          <InfoRow label="Gateway contract" value={contractText(caps)} />
          <InfoRow label="Sign-in" value={(caps.auth?.providers ?? []).join(', ') || '?'} />
          <InfoRow
            label="Backend self-check"
            value={caps.self_check?.ok ? 'OK' : `${(caps.self_check?.findings ?? []).filter((f) => f.level === 'error').length} problem(s)`}
            tone={caps.self_check?.ok ? undefined : 'risk'}
          />
        </Group>
      ) : null}

      {caps?.integrations ? <IntegrationsCard integrations={caps.integrations} /> : null}

      {record.status === 'active' ? (
        <>
          <View style={st.stack}>
            <Button title="Check connection" kind="secondary" onPress={() => void check()} busy={checking} />
            {outcome ? (
              outcome.ok ? (
                <Notice tone="good">Connected: gateway ready in {outcome.ms} ms.</Notice>
              ) : (
                <Notice tone="error">{outcome.detail}</Notice>
              )
            ) : null}
          </View>
          <Group>
            <NavRow
              title={`Devices on ${host}`}
              description="Phones paired with this backend"
              accessibilityLabel="Devices"
              onPress={() => router.push({ pathname: '/backend/[id]/devices', params: { id: record.id } })}
            />
          </Group>
        </>
      ) : null}

      <Button
        title={record.status === 'revoked' ? 'Remove from this phone' : isPendingRecovery ? 'Cancel recovery' : 'Unpair this phone'}
        kind="danger"
        onPress={unpair}
        busy={busy}
      />
    </DetailScreen>
  )
}

const SWATCH = size.tap - space.sm

const makeStyles = (t: Theme) =>
  StyleSheet.create({
    blank: { flex: 1, backgroundColor: t.colors.canvas },
    head: { gap: t.space.xs },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    swatchDot: { width: t.space.md, height: t.space.md, borderRadius: t.radius.circle(t.space.md) },
    title: { ...t.type.display, color: t.colors.ink, flex: 1 },
    host: { ...t.type.callout, color: t.colors.ink2 },
    stack: { gap: t.space.sm },
    field: { gap: t.space.xs, paddingVertical: t.space.xs },
    label: { ...t.type.caption, color: t.colors.ink2 },
    placeholder: { color: t.colors.ink3 },
    input: { ...t.type.body, color: t.colors.ink, backgroundColor: t.colors.canvas, borderRadius: t.radius.pill, paddingHorizontal: t.space.screen, minHeight: t.size.primaryTap },
    swatches: { flexDirection: 'row', flexWrap: 'wrap', gap: t.space.xxs, marginHorizontal: -t.space.xxs },
    swatchTap: { width: t.size.tap, height: t.size.tap, alignItems: 'center', justifyContent: 'center' },
    swatch: { width: SWATCH, height: SWATCH, borderRadius: t.radius.circle(SWATCH), alignItems: 'center', justifyContent: 'center' },
    // Selected: an ink ring on the canvas tone (selection never rests on colour alone: the check).
    swatchOn: { borderWidth: t.space.xxs - 1, borderColor: t.colors.ink }
  })
