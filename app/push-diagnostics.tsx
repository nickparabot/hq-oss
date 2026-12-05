/** More → Notifications → Push diagnostics (A6.1). The screen lives in src/ui/push-diagnostics-screen.tsx. */
import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { backendName, backendStore } from '../src/backends'
import { clearDiagnostics, linkCloses, onDiagnosticsChange, pushReceipts } from '../src/diagnostics'
import type { LinkClose, Receipt } from '../src/diagnostics/ring'
import { pushTransport, type BatteryState, type ChannelImportance } from '../src/platform/push'
import { pushBook, refreshState, showLocalTest, usePushStatus } from '../src/push/runtime'
import type { RegState } from '../src/push/store'
import { useNow } from '../src/ui'
import { PushDiagnosticsScreen, type PushDiagnosticsActions } from '../src/ui/push-diagnostics-screen'

export default function PushDiagnostics() {
  const status = usePushStatus()
  const now = useNow(30_000)
  const [importances, setImportances] = useState<Record<string, ChannelImportance>>({})
  const [battery, setBattery] = useState<BatteryState | null>(null)
  const [registrations, setRegistrations] = useState<{ name: string; state: RegState | undefined }[]>([])
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [links, setLinks] = useState<LinkClose[]>([])

  const load = useCallback(async () => {
    await refreshState()
    const [imp, bat, list, book, r, l] = await Promise.all([
      pushTransport.channelImportances().catch(() => ({})),
      pushTransport.batteryState().catch(() => null),
      backendStore.list().catch(() => []),
      pushBook.read().catch(() => null),
      pushReceipts.read(),
      linkCloses.read()
    ])
    setImportances(imp)
    setBattery(bat)
    setRegistrations(list.filter((b) => b.status === 'active').map((b) => ({ name: backendName(b), state: book?.backends[b.id]?.state })))
    setReceipts(r)
    setLinks(l)
  }, [])

  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load])
  )
  // A push handled while this screen is open shows up at once.
  useEffect(() => onDiagnosticsChange(() => void load()), [load])

  const actions = useMemo<PushDiagnosticsActions>(() => ({ refresh: load, localTest: showLocalTest, clear: clearDiagnostics }), [load])
  return (
    <PushDiagnosticsScreen
      support={status.support}
      permission={status.permission}
      importances={importances}
      battery={battery}
      registrations={registrations}
      token={status.book?.token ?? null}
      now={now}
      receipts={receipts}
      links={links}
      actions={actions}
    />
  )
}
