import fs from 'node:fs'

import type { ConfigContext, ExpoConfig } from 'expo/config'

/**
 * One config, three installable variants (BRIEF rule 2, PRD D-3, feasibility §12.2).
 * APP_VARIANT is set per profile in eas.json. Native settings live here only
 * (G1, Continuous Native Generation): android/ and ios/ are never committed.
 *
 * The app name is the placeholder "HQ". Never "Hermes" in the name or icon (Legal).
 */
export type AppVariant = 'development' | 'preview' | 'production'

// Production id, locked by Kuda on 2026-11-11 (L-3 id decision) because it can never change after
// the first Play upload. The display name stays "HQ" until the public name clears Harvey's search:
// a Play title can be edited later, the package name cannot. Under com.kudapara.* (Legal §2.2).
export const PRODUCTION_ID = 'com.example.hq'

// EAS project @your-expo-account/hq (created 2026-10-29 by Nick with `eas init`). Not a secret.
export const EAS_OWNER = 'your-expo-account'
export const EAS_PROJECT_ID = '00000000-0000-0000-0000-000000000000'

/**
 * The native shell's runtime version. OTA is off (BRIEF rule 7, D-7, SR-23), so nothing ever asks
 * a binary which runtime it is: the value is inert, and it only has to be the same everywhere.
 *
 * It is a static string, never `{ policy: 'fingerprint' }`, because a fingerprint is computed from
 * inputs that exist only on the builder: `extra.push.fcm` comes from the `GOOGLE_SERVICES_JSON`
 * file secret (false here, true on EAS), EAS adds an external config file, and EAS fingerprints
 * after `expo prebuild` (bare `android/`) while the CLI fingerprints the managed tree. Two different
 * hashes are inevitable, so every `eas build` started from this box died in CONFIGURE_EXPO_UPDATES
 * with "Runtime version mismatch" — builds 91696fe0 and fa78548c, 2026-11-06 (t_0d13c6b2).
 *
 * When OTA comes back (code signing settled, D-7), switch to `{ policy: 'fingerprint' }` and pair it
 * with `sourceSkips` (`PackageJsonScriptsAll`) plus the external-config-file exclusion that
 * expo/eas-cli#3954 recommends. scripts/guardrails.mjs enforces both directions of this rule.
 */
export const RUNTIME_VERSION = '1'

// SR-20 (Security A2 review N-4): only the development build registers a custom URL scheme (the
// dev client needs it). Preview and production export no VIEW/BROWSABLE intent filter at all, and
// app/+native-intent.tsx sends any external URL to "/" in every build. Guard rail: prebuild android.
const VARIANTS: Record<AppVariant, { name: string; id: string; scheme?: string }> = {
  development: { name: 'HQ Dev', id: 'com.example.hq.dev', scheme: 'hq-dev' },
  preview: { name: 'HQ Preview', id: 'com.example.hq.preview' },
  production: { name: 'HQ', id: PRODUCTION_ID }
}

/**
 * AC-78 purpose strings (Android rationale and iOS usage descriptions). src/ui/permission.tsx shows
 * the same words on the in-app fix card.
 */
export const PERMISSION_TEXT = {
  camera: 'HQ uses the camera to scan pairing codes and to take photos you attach to a chat.',
  microphone: 'HQ uses the microphone only while you dictate a message. The recording goes to your backend to be transcribed.',
  photos: 'HQ opens your photos only when you pick one to attach to a chat.'
} as const

/**
 * A6 push: the Firebase client config (`google-services.json`) is never committed. Locally it is
 * read from the path in GOOGLE_SERVICES_JSON; on EAS that variable is a file secret (Nick).
 * The Google Services Gradle plugin fails the build when the file has no client for the package,
 * so the file is used only when it exists AND lists this variant's package. Otherwise the build
 * has no FCM and the app shows "Push isn't set up in this build" (extra.push.fcm = false).
 * Only the client list is read here; nothing from the file is copied into the config.
 */
export function googleServicesFor(pkg: string, file: string | undefined, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): string | undefined {
  if (!file) return undefined
  try {
    const json = JSON.parse(read(file)) as { client?: { client_info?: { android_client_info?: { package_name?: unknown } } }[] }
    const pkgs = (json.client ?? []).map((c) => c.client_info?.android_client_info?.package_name)
    return pkgs.includes(pkg) ? file : undefined
  } catch {
    return undefined
  }
}

/**
 * A6 (AC-81, SR-20): the push-tap App Link host, e.g. hq.ourhost.example. Unset = no App Link (the
 * default until that host serves assetlinks.json; docs/runbooks/app-links.md). When set, the build
 * exports exactly one verified https filter, `https://<host>/app/e/...`, and nothing else.
 */
export function appLinkHost(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)) throw new Error(`HQ_APP_LINK_HOST "${value}" is not a lowercase hostname`)
  return value
}

export function resolveVariant(value: string | undefined): AppVariant {
  if (value === undefined || value === '') return 'development'
  if (value === 'development' || value === 'preview' || value === 'production') return value
  throw new Error(`Unknown APP_VARIANT "${value}" (expected development | preview | production)`)
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const variant = resolveVariant(process.env.APP_VARIANT)
  const v = VARIANTS[variant]
  const googleServicesFile = googleServicesFor(v.id, process.env.GOOGLE_SERVICES_JSON)
  const linkHost = appLinkHost(process.env.HQ_APP_LINK_HOST)

  return {
    ...config,
    name: v.name,
    slug: 'hq',
    owner: EAS_OWNER,
    version: '0.1.0',
    orientation: 'portrait',
    icon: './assets/icon.png',
    scheme: v.scheme,
    userInterfaceStyle: 'automatic',
    // Static runtime version: OTA is off, so the value is inert (see RUNTIME_VERSION above).
    runtimeVersion: RUNTIME_VERSION,
    updates: {
      // BRIEF rule 7 / D-7 / SR-23: OTA must be code-signed, dogfood included.
      // Signing is not decided yet, so updates are OFF: no update URL, no checks.
      // scripts/guardrails/ota-signing.mjs fails CI if this is turned on without
      // a codeSigningCertificate.
      enabled: false,
      checkAutomatically: 'NEVER'
    },
    ios: {
      // D6: iOS is not built in v1, but the block is kept filled (G1/G2).
      bundleIdentifier: v.id,
      supportsTablet: false,
      config: { usesNonExemptEncryption: false },
      // I2: the device-security readout reads LAContext availability and generates a
      // Secure Enclave key. Asking Face ID for anything needs this string in Info.plist,
      // and the OS terminates the app if a Face ID prompt fires without it.
      infoPlist: {
        NSFaceIDUsageDescription: 'Face ID confirms it is you before HQ unlocks or approves a request.'
      }
    },
    android: {
      package: v.id,
      // A6: FCM only when the Firebase config lists this package (see googleServicesFor).
      ...(googleServicesFile ? { googleServicesFile } : {}),
      // AC-81: the one verified App Link (push-tap routes), only when its host is configured.
      // plugins/with-visa-auth-tab.js adds /app/auth/ to this same filter (D11 A-V1, AC-86).
      ...(linkHost
        ? {
            intentFilters: [
              {
                action: 'VIEW',
                autoVerify: true,
                data: [{ scheme: 'https', host: linkHost, pathPrefix: '/app/e/' }],
                category: ['BROWSABLE', 'DEFAULT']
              }
            ]
          }
        : {}),
      // SR-19: no adb/cloud backup of app data.
      allowBackup: false,
      // G9 / AC-79: edge-to-edge; predictive back comes from Expo Router.
      predictiveBackGestureEnabled: true,
      // A3.1: adjustResize (Expo's default, stated so it can't drift). Under edge-to-edge the window
      // doesn't shrink; react-native-keyboard-controller reads the IME insets and pads the screen.
      softwareKeyboardLayoutMode: 'resize',
      adaptiveIcon: {
        backgroundColor: '#E6F4FE',
        foregroundImage: './assets/android-icon-foreground.png',
        backgroundImage: './assets/android-icon-background.png',
        monochromeImage: './assets/android-icon-monochrome.png'
      },
      // Nothing beyond what the core modules need. FOREGROUND_SERVICE is banned (G6, AC-80).
      blockedPermissions: [
        'android.permission.FOREGROUND_SERVICE',
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
        // expo-notifications asks for it to re-post scheduled notifications after a reboot. HQ
        // schedules nothing ahead (every notification is posted when its push arrives).
        'android.permission.RECEIVE_BOOT_COMPLETED'
      ]
    },
    web: { favicon: './assets/favicon.png' },
    plugins: [
      // G6: strip the iOS `fetch` background mode expo-task-manager adds (first, so it runs last).
      './plugins/with-no-ios-background-modes.js',
      'expo-router',
      'expo-secure-store',
      'expo-system-ui',
      // AC-78: one purpose string per permission, the same on both platforms, asked at the point of
      // use (camera: first scan or first "Take photo"; microphone: first dictation). Never at start.
      // A2 pairing: the in-app QR scanner is the only way an hq-pair: URI enters the app (SR-20).
      // The scanner itself never records audio (recordAudioAndroid: false). The microphone string is
      // repeated here because a `false` would delete the one expo-audio sets.
      ['expo-camera', { cameraPermission: PERMISSION_TEXT.camera, microphonePermission: PERMISSION_TEXT.microphone, recordAudioAndroid: false }],
      // A5 attachments: system camera and photo picker (no storage permission on Android 13+).
      ['expo-image-picker', { cameraPermission: PERMISSION_TEXT.camera, photosPermission: PERMISSION_TEXT.photos, microphonePermission: PERMISSION_TEXT.microphone }],
      // A5 relay voice (AC-31..AC-33): record for dictation, play backend speech. No background
      // recording or playback: that would add a foreground service and UIBackgroundModes (G6).
      ['expo-audio', { microphonePermission: PERMISSION_TEXT.microphone, recordAudioAndroid: true, enableBackgroundRecording: false, enableBackgroundPlayback: false }],
      'expo-document-picker',
      // A5 share target (AC-37, D-6): exactly one exported ACTION_SEND activity that only stages a draft.
      './plugins/with-share-target.js',
      // D3.1 (Anton N-4, SR-MC-7): HQ's own FileProvider for Share, paths = cache/hq-share/ only.
      './plugins/with-media-share-provider.js',
      // The exp+hq:// launcher scheme is only useful in the dev client. Keep it out of
      // preview/production so they export no extra intent filter (Security: exported components).
      ['expo-dev-client', { addGeneratedScheme: variant === 'development' }],
      // SR-21 (Security N-3): FLAG_SECURE app-wide in MainActivity.onCreate, before the first frame.
      './plugins/with-secure-window.js',
      // D0: the native splash stays up until the bundled fonts load (app/_layout.tsx), on the theme
      // canvas in both schemes so the hand-off to the first frame doesn't flash.
      ['expo-splash-screen', { image: './assets/splash-icon.png', imageWidth: 120, resizeMode: 'contain', backgroundColor: '#FAFAF8', dark: { backgroundColor: '#0F0F0E' } }],
      // A6 push (AC-39a, AC-77): channels are created in code (src/push/channels.ts). No remote
      // background mode on iOS (G6); APNs and its Notification Service Extension are I3.
      ['expo-notifications', { icon: './assets/android-icon-monochrome.png', color: '#111111', defaultChannel: 'hq.decisions', enableBackgroundRemoteNotifications: false }],
      // D11 A-V1 (AC-86): sign in with Muchiround Visa. Auth Tab needs no filter; the Custom Tab
      // fallback adds pathPrefix /app/auth/ to the App Link filter above (only with a link host).
      ['./plugins/with-visa-auth-tab.js', { linkHost }]
    ],
    experiments: { typedRoutes: true },
    extra: { variant, push: { fcm: Boolean(googleServicesFile) }, ...(linkHost ? { appLinkHost: linkHost } : {}), eas: { projectId: EAS_PROJECT_ID } }
  }
}
