/**
 * AC-14 gate for chat surfaces. Asks the backend's `/capabilities` once per backend (cached for
 * 5 minutes in memory) and, outside the Hermes range HQ was built for, shows why instead of the
 * chat. A drifted gateway contract inside the range shows a warning above the chat.
 *
 * Network failure is not a verdict: the chat renders and reports its own connection state.
 */
import { router } from 'expo-router'
import { useEffect, useState, type ReactNode } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { clientFor, hostOf } from '../backends'
import type { Capabilities } from '../backends/client'
import { checkCompat, type Compat } from '../backends/compat'
import type { BackendRecord } from '../backends/store'
import { Button, Notice, styles, usePalette } from './index'

const TTL_MS = 5 * 60_000
const cache = new Map<string, { at: number; compat: Compat }>()

export type CompatState = { state: 'checking' } | { state: 'unknown' } | { state: 'done'; compat: Compat }

/** Test seam. */
export function clearCompatCache(): void {
  cache.clear()
}

/**
 * A screen that already fetched `/capabilities` (backend detail) records the verdict, so the gate
 * and notices agree with what that screen shows without a second request.
 */
export function rememberCompat(id: string, caps: Capabilities): Compat {
  const compat = checkCompat(caps)
  cache.set(id, { at: Date.now(), compat })
  return compat
}

function cached(id: string): Compat | null {
  const hit = cache.get(id)
  return hit && Date.now() - hit.at < TTL_MS ? hit.compat : null
}

export function useBackendCompat(record: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'>): CompatState {
  const [state, setState] = useState<CompatState>(() => {
    const compat = cached(record.id)
    return compat ? { state: 'done', compat } : { state: 'checking' }
  })
  useEffect(() => {
    if (cached(record.id)) return
    let alive = true
    clientFor(record)
      .capabilities()
      .then((caps) => {
        const compat = checkCompat(caps)
        cache.set(record.id, { at: Date.now(), compat })
        if (alive) setState({ state: 'done', compat })
      })
      .catch(() => {
        if (alive) setState({ state: 'unknown' })
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.id])
  return state
}

/** The AC-14 message (or the drift warning) for a backend, for screens that are not chat. */
export function CompatNotice({ record }: { record: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'> }) {
  const s = useBackendCompat(record)
  return s.state === 'done' ? <CompatMessage compat={s.compat} /> : null
}

/** The same message for a verdict the caller already has. */
export function CompatMessage({ compat }: { compat: Compat }) {
  if (!compat.ok) return <Notice tone="error">{`${compat.message} Chat stays off until the backend is updated.`}</Notice>
  return compat.warning ? <Notice>{compat.warning}</Notice> : null
}

interface GateProps {
  record: BackendRecord
  children: ReactNode
  /** Other paired backends the user can switch to from the blocked screen. */
  others?: BackendRecord[]
  onSwitch?: (id: string) => void
}

export function CompatGate({ record, children, others = [], onSwitch }: GateProps) {
  const p = usePalette()
  const s = useBackendCompat(record)
  if (s.state === 'checking') {
    return (
      <View style={[styles.screen, { backgroundColor: p.bg, justifyContent: 'center' }]} accessibilityLabel="Checking the backend version">
        <ActivityIndicator color={p.primary} />
      </View>
    )
  }
  if (s.state === 'done' && !s.compat.ok) {
    const host = hostOf(record.origin)
    return (
      <SafeAreaView style={[styles.screen, { backgroundColor: p.bg }]} edges={['bottom', 'left', 'right']}>
        <ScrollView contentContainerStyle={styles.content}>
          <Notice tone="error">{s.compat.message}</Notice>
          <Notice>Chat with {host} is off until it is updated. Other paired backends still work.</Notice>
          <Button title={`About ${host}`} kind="secondary" onPress={() => router.push({ pathname: '/backend/[id]', params: { id: record.id } })} />
          {onSwitch
            ? others
                .filter((b) => b.id !== record.id)
                .map((b) => <Button key={b.id} title={`Switch to ${hostOf(b.origin)}`} kind="secondary" onPress={() => onSwitch(b.id)} />)
            : null}
        </ScrollView>
      </SafeAreaView>
    )
  }
  const warning = s.state === 'done' && s.compat.ok ? s.compat.warning : null
  return (
    <>
      {warning ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 8, backgroundColor: p.bg }}>
          <Notice>{warning}</Notice>
        </View>
      ) : null}
      {children}
    </>
  )
}
