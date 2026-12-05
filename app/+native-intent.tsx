/**
 * SR-20 (Security A2 review N-4): no external URL navigates inside HQ, with one exception.
 *
 * Preview and production register no custom scheme at all (app.config.ts), so only the launcher
 * opens them. The development build keeps `hq-dev://` for the dev client; this hook is the
 * second line for that build and for any scheme a library might add later: every incoming
 * system URL (deep link, intent, universal link) lands on the home screen, never on a route
 * such as /pair/scan or /backend/<id>/devices. Pairing input enters only through the in-app
 * scanner or the typed form.
 *
 * The one exception (A6, AC-81): a build made with HQ_APP_LINK_HOST registers the verified App
 * Link `https://<host>/app/e/<relay id>/<event id>` (autoVerify; assetlinks.json on that host).
 * Exactly that shape maps to the push-tap route /e/<b>/<e>, which fetches the event from the
 * backend before it shows anything and never acts on its own (src/push/links.ts).
 *
 * D11 A-V1 (AC-86): the Visa sign-in redirect `https://<host>/app/auth/callback?...` comes back on
 * the same App Link when the browser has no Auth Tab (Custom Tab fallback). The native module
 * (modules/hq-auth-tab) reads it from the intent; the router must ignore it (null = no navigation),
 * so the code never becomes a route or a log line. On a cold start there is no sign-in waiting for
 * it, so it goes home like any other URL.
 */
import Constants from 'expo-constants'

import { appLinkRoute } from '../src/push/links'
import { isVisaCallbackUrl } from '../src/visa/authorize'

function appLinkHost(): string | undefined {
  const host = (Constants.expoConfig?.extra as { appLinkHost?: unknown } | undefined)?.appLinkHost
  return typeof host === 'string' && host ? host : undefined
}

export function redirectSystemPath(event: { path: string; initial: boolean }, host: string | undefined = appLinkHost()): string | null {
  if (host && isVisaCallbackUrl(event.path, host)) return event.initial ? '/' : null
  return appLinkRoute(event.path, host) ?? '/'
}
