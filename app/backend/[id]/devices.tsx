/**
 * Devices paired with one backend (GET /api/plugins/hq/devices). This phone is marked. Revoking
 * another device is high-risk (B.2.3 step 6): Class 3 biometric first, then DELETE. The revoked
 * device's tokens are refused at once and its chat sockets close with 4403 (pairing.md §7).
 */
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { RefreshControl, StyleSheet, Text, View } from 'react-native'

import { backendStore, clientFor, confirmSelfRemoval, confirmWithBiometric, forgetBackend, hostOf } from '../../../src/backends'
import { BackendHttpError, type DeviceSummary } from '../../../src/backends/client'
import type { BackendRecord } from '../../../src/backends/store'
import { createLogger } from '../../../src/log'
import { keyErrorCode, keyErrorMessage } from '../../../src/pairing/key-api'
import { Button, EmptyState, Notice, StatusBadge } from '../../../src/ui'
import { DetailScreen, InfoRow, Lead } from '../../../src/ui/detail'
import { Icon } from '../../../src/ui/icon'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'
import { withSecureSurface } from '../../../src/ui/secure-surface'
import { showDialog } from '../../../src/ui/dialog-store'

const log = createLogger('devices')

function seen(ts: number | null): string {
  return ts ? new Date(ts * 1000).toLocaleString() : 'never'
}

function Devices() {
  const st = useThemedStyles(makeStyles)
  const { id } = useLocalSearchParams<{ id: string }>()
  const [record, setRecord] = useState<BackendRecord | null>(null)
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [revoking, setRevoking] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const rec = (await backendStore.get(String(id))) ?? null
      setRecord(rec)
      if (!rec) return
      setDevices(await clientFor(rec).devices())
      setError('')
    } catch (e) {
      setError(e instanceof BackendHttpError && e.status === 401 ? 'The backend refused this phone (revoked?).' : 'Could not load the devices.')
    } finally {
      setLoading(false)
    }
  }, [id])

  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load])
  )

  const revoke = (d: DeviceSummary) => {
    if (!record) return
    const host = hostOf(record.origin)
    const self = d.current
    showDialog(
      self ? `Revoke this phone on ${host}?` : `Revoke “${d.label}”?`,
      self
        ? 'This phone loses access at once and its keys are deleted.'
        : 'It loses access at once. Its open chat connection is closed. Pairing it again needs a new code.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Revoke',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setRevoking(d.id)
              try {
                if (self) {
                  // N-2: this phone can always remove itself, even with an unusable approval key.
                  const gate = await confirmSelfRemoval(record, `Revoke this phone on ${host}?`, 'Confirm with your fingerprint or face')
                  if (gate === 'bypassed') log.warn('self-revoke without biometric', { reason: 'approval key unusable' })
                } else if (record.approvalKey) {
                  // Revoking ANOTHER device stays behind the hard Class 3 gate (B.2.3 step 6).
                  await confirmWithBiometric(record, `revoke:${d.id}`, `Revoke “${d.label}”?`, 'Confirm with your fingerprint or face')
                }
                await clientFor(record).revoke(d.id)
                log.info('revoked', { self })
                if (self) {
                  await forgetBackend(record)
                  router.replace('/')
                  return
                }
                await load()
              } catch (e) {
                const msg = e instanceof BackendHttpError ? `The backend said ${e.message}.` : keyErrorCode(e) === 'error' ? 'Something went wrong.' : keyErrorMessage(e)
                showDialog('Not revoked', msg)
              } finally {
                setRevoking('')
              }
            })()
          }
        }
      ]
    )
  }

  const visible = (devices ?? []).filter((d) => d.status !== 'revoked')
  return (
    <DetailScreen title="Devices" refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}>
      {record ? <Lead>Phones paired with {hostOf(record.origin)}. Pull down to refresh.</Lead> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {devices && visible.length === 0 ? <EmptyState title="No active devices." icon="smartphone" /> : null}
      {visible.map((d) => (
        <View key={d.id} style={st.card}>
          <View style={st.head}>
            <View style={st.icon}>
              <Icon name="smartphone" color="ink2" />
            </View>
            <View style={st.text}>
              <Text style={st.name}>
                {d.label}
                {d.current ? '  (this phone)' : ''}
              </Text>
              <StatusBadge status={d.status} />
            </View>
          </View>
          <InfoRow label="Key" value={d.key_fingerprint} mono />
          <InfoRow label="Last seen" value={seen(d.last_seen)} />
          <Button
            title={d.current ? 'Revoke this phone' : 'Revoke'}
            kind="danger"
            onPress={() => revoke(d)}
            busy={revoking === d.id}
            disabled={Boolean(revoking) && revoking !== d.id}
          />
        </View>
      ))}
    </DetailScreen>
  )
}

const makeStyles = (t: Theme) =>
  StyleSheet.create({
    card: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, padding: t.space.screen, gap: t.space.xs },
    head: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingBottom: t.space.xxs },
    icon: { width: t.size.iconButton, height: t.size.iconButton, borderRadius: t.radius.circle(t.size.iconButton), backgroundColor: t.colors.canvas, alignItems: 'center', justifyContent: 'center' },
    text: { flex: 1, gap: t.space.xxs },
    name: { ...t.type.bodyMedium, color: t.colors.ink }
  })

// AC-82 / SR-21 (R-SCR-1): always FLAG_SECURE, set before the first render, whatever the setting.
export default withSecureSurface(Devices)
