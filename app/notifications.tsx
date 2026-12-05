/** More → Notifications (A6). The screen lives in src/ui/notifications-screen.tsx. */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'

import { backendStore } from '../src/backends'
import type { BackendRecord } from '../src/backends/store'
import { pushTransport } from '../src/platform/push'
import { askPermission, muteBackend, refreshState, setChannelOn, setQuiet, usePushStatus } from '../src/push/runtime'
import { NotificationsScreen, type NotificationsActions } from '../src/ui/notifications-screen'

export default function Notifications() {
  const status = usePushStatus()
  const [backends, setBackends] = useState<BackendRecord[]>([])
  useFocusEffect(
    useCallback(() => {
      void backendStore.list().then(setBackends).catch(() => setBackends([]))
    }, [])
  )
  const actions = useMemo<NotificationsActions>(
    () => ({
      refresh: refreshState,
      ask: askPermission,
      openSettings: (channel) => pushTransport.openChannelSettings(channel),
      setChannel: setChannelOn,
      setQuiet,
      mute: muteBackend,
      openDiagnostics: () => router.push('/push-diagnostics')
    }),
    []
  )
  return <NotificationsScreen {...status} backends={backends} actions={actions} />
}
