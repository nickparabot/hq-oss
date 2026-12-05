/**
 * Push transport adapter (feasibility G7, BRIEF rule 1): the one place that talks to
 * expo-notifications and expo-task-manager. Everything else sees `PushTransport`.
 *
 *  - Android v1: FCM. `getDevicePushTokenAsync()` gives the raw FCM registration token, which the
 *    app hands to each backend (never to Expo's push service, R4).
 *  - iOS: APNs slots in behind the same interface in I3 (token type 'ios' → provider 'apns').
 *    Until then `support()` says "later" and nothing registers.
 *  - A build without Firebase config for its package (app.config.ts `extra.push.fcm`) has push
 *    switched off: it says so on More → Notifications and never asks FCM for a token.
 *  - A6.1: data messages reach JS twice on Android while HQ is open (the task AND the received
 *    listener); the pipeline's seen-list dedupes them. Push diagnostics reads channel
 *    importances, the battery-optimisation state (expo-battery) and can post a local test.
 */
import * as Battery from 'expo-battery'
import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import { AndroidImportance, AndroidNotificationVisibility } from 'expo-notifications'
import * as TaskManager from 'expo-task-manager'
import { Linking } from 'react-native'

import type { ChannelSpec, Importance } from '../push/channels'
import type { LocalNotification, PushProviderName } from '../push/pipeline'
import { platformName } from './index'

export type PushSupport = { ok: true; provider: PushProviderName } | { ok: false; reason: 'not_configured' | 'ios_later' | 'unsupported' }

export type PermissionState = { status: 'granted' | 'denied' | 'undetermined'; canAskAgain: boolean }

/** Per channel as Android reports it: on, blocked in system settings, or not created yet. */
export type ChannelSystemState = 'on' | 'blocked' | 'missing'

/** A channel's importance as Android reports it now (the user can change it in settings). */
export type ChannelImportance = 'none' | 'min' | 'low' | 'default' | 'high' | 'max' | 'unspecified' | 'unknown'

/** null = this platform or OS can't say. */
export interface BatteryState {
  /** true = Android may defer HQ in the background (not "Unrestricted"). */
  optimised: boolean | null
  powerSaver: boolean | null
}

/** The data a local test notification carries: shown, never routed anywhere on tap. */
export const LOCAL_TEST_DATA = { hq: 'test' } as const

export interface PushTransport {
  support(): PushSupport
  permission(): Promise<PermissionState>
  requestPermission(): Promise<PermissionState>
  token(): Promise<string>
  onTokenChange(fn: (token: string) => void): () => void
  ensureChannels(specs: readonly ChannelSpec[]): Promise<void>
  channelStates(): Promise<Record<string, ChannelSystemState>>
  openChannelSettings(channelId?: string): Promise<void>
  present(n: LocalNotification): Promise<void>
  setBadge(n: number): Promise<void>
  /** Taps on our notifications, including the one that cold-started the app. */
  onTap(fn: (data: unknown) => void): () => void
  /** Data messages, foreground, background and (Android) with the app closed. Module scope. */
  defineBackgroundHandler(name: string, fn: (payload: unknown) => Promise<void>): void
  registerBackgroundHandler(name: string): Promise<void>
  /** Remote messages that arrive while HQ is on screen (never our own local notifications). */
  onReceived(fn: (payload: unknown) => void): () => void
  /** Push diagnostics: each channel's importance as Android reports it. */
  channelImportances(): Promise<Record<string, ChannelImportance>>
  batteryState(): Promise<BatteryState>
  /** Push diagnostics: post a local notification on `channel` now (proves the display path). */
  presentLocalTest(channel: string): Promise<void>
}

const IMPORTANCE: Record<Importance, AndroidImportance> = {
  high: AndroidImportance.HIGH,
  default: AndroidImportance.DEFAULT,
  low: AndroidImportance.LOW,
  min: AndroidImportance.MIN
}

function fcmConfigured(): boolean {
  const extra = Constants.expoConfig?.extra as { push?: { fcm?: unknown } } | undefined
  return extra?.push?.fcm === true
}

function permissionOf(r: Notifications.NotificationPermissionsStatus): PermissionState {
  const status = r.granted ? 'granted' : r.status === 'denied' ? 'denied' : 'undetermined'
  return { status, canAskAgain: r.canAskAgain !== false }
}

/**
 * Only notifications HQ itself built carry `{hq: 'event'}` (or `{hq: 'test'}` from Push
 * diagnostics); anything else is never shown.
 */
export function ours(n: Notifications.Notification): boolean {
  const data = n.request.content.data as { hq?: unknown } | null
  return (data?.hq === 'event' || data?.hq === LOCAL_TEST_DATA.hq) && typeof n.request.content.title === 'string'
}

/** The relay's message as the received listener sees it (Android: trigger.remoteMessage). */
export function remotePayload(n: Notifications.Notification): unknown {
  const trigger = n.request.trigger as { type?: unknown; remoteMessage?: unknown; payload?: unknown } | null
  if (trigger && trigger.type === 'push') return trigger.remoteMessage ?? trigger.payload ?? n.request.content.data
  return null
}

const IMPORTANCE_NAME: Record<number, ChannelImportance> = {
  [AndroidImportance.NONE]: 'none',
  [AndroidImportance.MIN]: 'min',
  [AndroidImportance.LOW]: 'low',
  [AndroidImportance.DEFAULT]: 'default',
  [AndroidImportance.HIGH]: 'high',
  [AndroidImportance.MAX]: 'max',
  [AndroidImportance.UNSPECIFIED]: 'unspecified'
}

export const pushTransport: PushTransport = {
  support() {
    if (platformName === 'ios') return { ok: false, reason: 'ios_later' }
    if (platformName !== 'android') return { ok: false, reason: 'unsupported' }
    return fcmConfigured() ? { ok: true, provider: 'fcm' } : { ok: false, reason: 'not_configured' }
  },

  async permission() {
    return permissionOf(await Notifications.getPermissionsAsync())
  },

  async requestPermission() {
    // Android 13+: the POST_NOTIFICATIONS prompt. Channels must exist first or Android won't ask.
    return permissionOf(await Notifications.requestPermissionsAsync())
  },

  async token() {
    const t = await Notifications.getDevicePushTokenAsync()
    if (t.type !== 'android' || typeof t.data !== 'string') throw new Error('no FCM token')
    return t.data
  },

  onTokenChange(fn) {
    const sub = Notifications.addPushTokenListener((t) => {
      if (t.type === 'android' && typeof t.data === 'string') fn(t.data)
    })
    return () => sub.remove()
  },

  async ensureChannels(specs) {
    if (platformName !== 'android') return
    for (const c of specs) {
      await Notifications.setNotificationChannelAsync(c.id, {
        name: c.name,
        description: c.description,
        importance: IMPORTANCE[c.importance],
        // The text is the kind and the backend's nickname only (SR-15), so it may show on the lock screen.
        lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
        showBadge: c.id === 'hq.decisions.urgent' || c.id === 'hq.decisions',
        enableVibrate: c.importance === 'high' || c.importance === 'default',
        sound: c.importance === 'high' || c.importance === 'default' ? 'default' : null
      })
    }
  },

  async channelStates() {
    if (platformName !== 'android') return {}
    const list = (await Notifications.getNotificationChannelsAsync()) ?? []
    const out: Record<string, ChannelSystemState> = {}
    for (const c of list) out[c.id] = c.importance === AndroidImportance.NONE ? 'blocked' : 'on'
    return out
  },

  async openChannelSettings(channelId) {
    const pkg = Constants.expoConfig?.android?.package
    if (platformName === 'android' && pkg) {
      try {
        if (channelId) {
          await Linking.sendIntent('android.settings.CHANNEL_NOTIFICATION_SETTINGS', [
            { key: 'android.provider.extra.APP_PACKAGE', value: pkg },
            { key: 'android.provider.extra.CHANNEL_ID', value: channelId }
          ])
        } else {
          await Linking.sendIntent('android.settings.APP_NOTIFICATION_SETTINGS', [{ key: 'android.provider.extra.APP_PACKAGE', value: pkg }])
        }
        return
      } catch {
        // Fall through to the app's settings page.
      }
    }
    await Linking.openSettings()
  },

  async present(n) {
    await Notifications.scheduleNotificationAsync({
      identifier: n.identifier,
      content: { title: n.title, body: n.body, data: n.data, threadIdentifier: n.group, autoDismiss: true },
      trigger: platformName === 'android' ? { channelId: n.channel } : null
    })
  },

  async setBadge(n) {
    await Notifications.setBadgeCountAsync(Math.max(0, Math.floor(n)))
  },

  onTap(fn) {
    const handle = (r: Notifications.NotificationResponse | null) => {
      if (r && r.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER && ours(r.notification)) fn(r.notification.request.content.data)
    }
    const sub = Notifications.addNotificationResponseReceivedListener(handle)
    void Notifications.getLastNotificationResponseAsync()
      .then((r) => {
        handle(r)
        if (r) return Notifications.clearLastNotificationResponseAsync()
      })
      .catch(() => undefined)
    return () => sub.remove()
  },

  defineBackgroundHandler(name, fn) {
    if (platformName !== 'android' || TaskManager.isTaskDefined(name)) return
    TaskManager.defineTask<Notifications.NotificationTaskPayload>(name, async ({ data }) => {
      // Taps arrive as responses (handled by onTap); only received data messages go on.
      if (!data || 'actionIdentifier' in data) return Notifications.BackgroundNotificationTaskResult.NoData
      try {
        await fn(data)
        return Notifications.BackgroundNotificationTaskResult.NewData
      } catch {
        return Notifications.BackgroundNotificationTaskResult.Failed
      }
    })
    // In the foreground our own notifications show as heads-up; anything else (a data message,
    // or a notification block a misconfigured sender added) is never shown (AC-39a).
    Notifications.setNotificationHandler({
      handleNotification: async (n) => {
        const show = ours(n)
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false }
      }
    })
  },

  async registerBackgroundHandler(name) {
    if (platformName !== 'android') return
    await Notifications.registerTaskAsync(name)
  },

  onReceived(fn) {
    const sub = Notifications.addNotificationReceivedListener((n) => {
      if (ours(n)) return // our own local post: already handled
      const payload = remotePayload(n)
      if (payload) fn(payload)
    })
    return () => sub.remove()
  },

  async channelImportances() {
    if (platformName !== 'android') return {}
    const list = (await Notifications.getNotificationChannelsAsync()) ?? []
    const out: Record<string, ChannelImportance> = {}
    for (const c of list) out[c.id] = IMPORTANCE_NAME[c.importance] ?? 'unknown'
    return out
  },

  async batteryState() {
    const [optimised, power] = await Promise.all([
      platformName === 'android' ? Battery.isBatteryOptimizationEnabledAsync().catch(() => null) : Promise.resolve(null),
      Battery.getPowerStateAsync().catch(() => null)
    ])
    return { optimised, powerSaver: power ? power.lowPowerMode : null }
  },

  async presentLocalTest(channel) {
    await Notifications.scheduleNotificationAsync({
      identifier: 'hq.local-test',
      content: { title: 'Test notification · this phone', body: 'Shown by HQ itself. If you see this, notifications can appear.', data: { ...LOCAL_TEST_DATA }, autoDismiss: true },
      trigger: platformName === 'android' ? { channelId: channel } : null
    })
  }
}
