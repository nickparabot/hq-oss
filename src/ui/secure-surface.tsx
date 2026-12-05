/**
 * Sensitive surfaces (R-SCR-1, AC-82 / SR-21): the pairing screens, the Devices screen and every
 * approval, clarify, sudo or secret sheet. Each one takes a hold on the screen-security adapter
 * and renders only after the window is secure. The hold is released when it closes; holds are
 * counted, so nested surfaces never clear early.
 *
 *   useSecureSurface()          'ready' | 'pending' | 'failed'
 *   <SecureSurface>…</SecureSurface>   renders children only when ready (fallback otherwise)
 *   withSecureSurface(Screen)   the same for a whole route
 *
 * The hold is taken in a layout effect: it runs in the same task as the commit, before any queued
 * native "clear" can start, so a surface that rendered at once (the window was already secure)
 * can't lose the flag before its hold is counted.
 */
import { createContext, useContext, useLayoutEffect, useState, type ComponentType, type ReactNode } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { screenSecurity, type ScreenSecurity } from '../platform/screen-security'
import { Notice, usePalette } from './index'

export type SurfaceState = 'ready' | 'pending' | 'failed'

const ScreenSecurityContext = createContext<ScreenSecurity>(screenSecurity)

/** Tests inject an adapter with a fake driver. The app uses the default. */
export const ScreenSecurityProvider = ScreenSecurityContext.Provider

export function useSecureSurface(): SurfaceState {
  const sec = useContext(ScreenSecurityContext)
  const [state, setState] = useState<SurfaceState>(() => (sec.isSecureNow() ? 'ready' : 'pending'))
  useLayoutEffect(() => {
    const hold = sec.acquire()
    let live = true
    hold.ready.then(
      () => live && setState('ready'),
      () => live && setState('failed')
    )
    return () => {
      live = false
      hold.release()
    }
  }, [sec])
  return state
}

/** `pending` replaces the default full-screen spinner (inline surfaces pass null). */
export function SecureSurface({ children, pending, compact = false }: { children: ReactNode; pending?: ReactNode; compact?: boolean }) {
  const state = useSecureSurface()
  if (state === 'ready') return <>{children}</>
  if (state === 'failed') return <SecureFailed compact={compact} />
  return pending !== undefined ? <>{pending}</> : <SecurePending />
}

export function withSecureSurface<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  function Secured(props: P) {
    return (
      <SecureSurface>
        <Screen {...props} />
      </SecureSurface>
    )
  }
  Secured.displayName = `withSecureSurface(${Screen.displayName ?? Screen.name ?? 'Screen'})`
  return Secured
}

function SecurePending() {
  const p = usePalette()
  return (
    <View style={{ flex: 1, backgroundColor: p.bg, alignItems: 'center', justifyContent: 'center' }} accessibilityLabel="Opening" testID="secure-surface-pending">
      <ActivityIndicator color={p.muted} />
    </View>
  )
}

function SecureFailed({ compact }: { compact: boolean }) {
  const p = usePalette()
  return (
    <View style={compact ? { marginHorizontal: 12, marginBottom: 6 } : { flex: 1, backgroundColor: p.bg, padding: 20 }} testID="secure-surface-failed">
      <Notice tone="error">HQ couldn&apos;t block screenshots here, so it won&apos;t show this. Go back and try again.</Notice>
    </View>
  )
}
