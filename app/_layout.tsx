import { SplashScreen, Stack, router } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useEffect } from 'react'
import { AppState } from 'react-native'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { createLogger } from '../src/log'
import { screenSecurity } from '../src/platform/screen-security'
import { startPush, syncRegistrations } from '../src/push/runtime'
import { appLock, screenshotSetting } from '../src/settings'
import { LockGate } from '../src/ui/lock-gate'
import { metrics } from '../src/metrics'
import { sweepShareFiles, sweepViewFiles } from '../src/media/storage'
import { mediaAppState } from '../src/media/sweeps'
import { intakeShare } from '../src/share/present'
import { prepareSecureStorage } from '../src/storage'
import { useAppFontsReady } from '../src/ui/fonts'
import { statusBarStyle, type, useTheme } from '../src/ui/theme'

const log = createLogger('boot')

// D0: keep the native splash up until the bundled fonts load, so the first frame never flashes
// the system font. Hidden in the effect below once fonts are ready (or failed: never strand it).
SplashScreen.preventAutoHideAsync().catch(() => undefined)

export default function RootLayout() {
  const { scheme, colors: c } = useTheme()
  const fontsReady = useAppFontsReady()
  useEffect(() => {
    if (fontsReady) SplashScreen.hideAsync().catch(() => undefined)
  }, [fontsReady])
  useEffect(() => {
    let stopPush: () => void = () => undefined
    // SR-MC-5 / SR-MC-7: no plaintext media copy outlives a run of the app.
    sweepViewFiles()
    sweepShareFiles()
    // R-SCR-1: the window is already secure (MainActivity.onCreate). The stored "Allow
    // screenshots" value is read only after the first-launch wipe, and only ON clears the flag.
    prepareSecureStorage()
      .then((firstLaunch) => log.info('secure storage ready', { firstLaunch }))
      .catch((error: unknown) => log.error('secure storage prepare failed', error))
      .then(() => screenshotSetting.start())
      .catch((error: unknown) => log.error('screenshot setting start failed', error))
      // AC-56: read the app lock after the first-launch wipe; when on, the app starts locked.
      .then(() => appLock.load())
      .catch(() => log.warn('app lock load failed'))
      // M-6: count this session (and a crash, if the last one died in the foreground).
      .then(() => metrics.coldStart())
      // AC-37: an item shared into HQ while it was closed (the share target staged it).
      .then(() => intakeShare())
      .catch(() => log.warn('share intake failed'))
      // A6: channels, tap routing (AC-41), token registration with each backend.
      .then(() => {
        stopPush = startPush((path) => router.push(path as never))
      })
      .catch(() => log.warn('push start failed'))
    // A recreated activity starts secure again; re-apply the user's choice when we come back.
    const sub = AppState.addEventListener('change', (state) => {
      void metrics.appState(state)
      // SR-MC-5 / SR-MC-7 (src/media/sweeps.ts): hq-view goes on background and again on
      // foreground, share copies after 15 minutes; an open viewer page then decrypts again.
      mediaAppState(state, { sweepView: sweepViewFiles, sweepShare: () => sweepShareFiles() })
      if (state !== 'active') return
      void screenSecurity.refresh()
      // A new token, a newly paired backend or a relay enrolled since: register (rate-limited).
      void syncRegistrations()
      try {
        intakeShare()
      } catch {
        log.warn('share intake failed')
      }
    })
    return () => {
      sub.remove()
      stopPush()
    }
  }, [])

  if (!fontsReady) return null

  return (
    <SafeAreaProvider>
      {/* Edge-to-edge keyboard handling (A3.1): KeyboardAvoidingView from
          react-native-keyboard-controller reads the real IME insets. */}
      <KeyboardProvider>
        <StatusBar style={statusBarStyle(scheme)} />
        <LockGate lock={appLock}>
        <Stack
          screenOptions={{
            // HQ quiet: the header sits on the canvas with no bar edge (FloatingHeader is D1).
            headerStyle: { backgroundColor: c.canvas },
            headerShadowVisible: false,
            headerTintColor: c.ink,
            headerTitleStyle: type.bodyMedium,
            contentStyle: { backgroundColor: c.canvas }
          }}
        >
          <Stack.Screen name="index" options={{ title: 'HQ', headerShown: false }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false, title: 'Home' }} />
          <Stack.Screen name="chat/[backend]/[session]" options={{ title: 'Chat' }} />
          <Stack.Screen name="automations/[backend]" options={{ title: 'Automations', headerShown: false }} />
          <Stack.Screen name="project/[backend]/[id]" options={{ title: 'Project', headerShown: false }} />
          <Stack.Screen name="media/[backend]/[session]" options={{ headerShown: false, title: 'Media', animation: 'fade' }} />
          <Stack.Screen name="decision/[backend]/[key]" options={{ title: 'Decision' }} />
          <Stack.Screen name="card/[backend]/[board]/[task]" options={{ title: 'Card' }} />
          <Stack.Screen name="visa/index" options={{ title: 'Muchiround Visa' }} />
          {/* D6a: the pairing screens draw their own FloatingHeader. */}
          <Stack.Screen name="pair/index" options={{ title: 'Pair a backend', headerShown: false }} />
          <Stack.Screen name="pair/scan" options={{ title: 'Scan the code', headerShown: false }} />
          <Stack.Screen name="pair/confirm" options={{ title: 'Pair this phone', headerShown: false, gestureEnabled: false }} />
          {/* D6b: these draw their own FloatingHeader (src/ui/detail.tsx). */}
          <Stack.Screen name="backend/[id]/index" options={{ title: 'Backend', headerShown: false }} />
          <Stack.Screen name="backend/[id]/devices" options={{ title: 'Devices', headerShown: false }} />
          <Stack.Screen name="settings" options={{ title: 'Settings', headerShown: false }} />
          <Stack.Screen name="notifications" options={{ title: 'Notifications', headerShown: false }} />
          <Stack.Screen name="push-diagnostics" options={{ title: 'Push diagnostics', headerShown: false }} />
          <Stack.Screen name="e/[backend]/[event]" options={{ title: 'Opening', headerShown: false }} />
          <Stack.Screen name="share" options={{ title: 'Shared to HQ', headerShown: false }} />
          <Stack.Screen name="visa/setup" options={{ title: 'Set up this phone', headerShown: false, gestureEnabled: false }} />
          <Stack.Screen name="brief/[backend]/[id]" options={{ title: 'Brief' }} />
          <Stack.Screen name="about" options={{ title: 'About', headerShown: false }} />
          <Stack.Screen name="diagnostics" options={{ title: 'Diagnostics', headerShown: false }} />
          <Stack.Screen name="licences" options={{ title: 'Open-source licences', headerShown: false }} />
          <Stack.Screen name="dev/avatars" options={{ title: 'Design foundations (dev)' }} />
        </Stack>
        </LockGate>
      </KeyboardProvider>
    </SafeAreaProvider>
  )
}
