/**
 * D11 A-V1 wiring outside the client: the config plugin's App Link path (Custom Tab fallback),
 * the router ignoring the sign-in redirect, the sealed key in SECURE_KEYS, and app.config.
 */
import appConfig from '../../app.config'
import { redirectSystemPath } from '../../app/+native-intent'
import { SECURE_KEYS } from '../storage/first-launch'
import { VISA_REFRESH_KEY } from './client'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { addAuthPath, AUTH_PREFIX } = require('../../plugins/with-visa-auth-tab.js') as {
  addAuthPath: (manifest: unknown, linkHost?: string) => unknown
  AUTH_PREFIX: string
}

const HOST = 'hq.ourco.example'

function manifest(filters: unknown[]) {
  return {
    manifest: {
      $: {},
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [{ $: { 'android:name': '.MainActivity', 'android:exported': 'true' }, 'intent-filter': filters }]
        }
      ]
    }
  }
}

const launcher = { action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }], category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }] }
const pushLink = () => ({
  $: { 'android:autoVerify': 'true' },
  action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
  data: [{ $: { 'android:scheme': 'https', 'android:host': HOST, 'android:pathPrefix': '/app/e/' } }],
  category: [{ $: { 'android:name': 'android.intent.category.BROWSABLE' } }, { $: { 'android:name': 'android.intent.category.DEFAULT' } }]
})

type M = ReturnType<typeof manifest>
const filtersOf = (m: M) => m.manifest.application[0].activity[0]['intent-filter'] as ReturnType<typeof pushLink>[]

describe('plugins/with-visa-auth-tab.js (AC-86 Custom Tab fallback)', () => {
  it('adds /app/auth/ to the existing verified App Link filter, nothing else', () => {
    const m = manifest([launcher, pushLink()])
    addAuthPath(m, HOST)
    const fs = filtersOf(m)
    expect(fs).toHaveLength(2)
    expect(fs[1].data.map((d) => d.$['android:pathPrefix'])).toEqual(['/app/e/', AUTH_PREFIX])
    expect(fs[1].data[1].$).toEqual({ 'android:scheme': 'https', 'android:host': HOST, 'android:pathPrefix': '/app/auth/' })
  })

  it('is idempotent', () => {
    const m = manifest([launcher, pushLink()])
    addAuthPath(addAuthPath(m, HOST), HOST)
    expect(filtersOf(m)[1].data).toHaveLength(2)
  })

  it('does nothing without a link host', () => {
    const m = manifest([launcher])
    expect(() => addAuthPath(m, undefined)).not.toThrow()
    expect(filtersOf(m)).toHaveLength(1)
  })

  it('fails the prebuild when the App Link filter is missing (no silent skip)', () => {
    expect(() => addAuthPath(manifest([launcher]), HOST)).toThrow(/exactly one verified App Link/)
    const unverified = pushLink()
    unverified.$ = {} as never
    expect(() => addAuthPath(manifest([launcher, unverified]), HOST)).toThrow()
  })
})

describe('app/+native-intent.tsx: the sign-in redirect never routes', () => {
  const cb = `https://${HOST}/app/auth/callback?code=c&state=s&iss=x`
  it('a running app leaves it to the native module (null = no navigation)', () => {
    expect(redirectSystemPath({ path: cb, initial: false }, HOST)).toBeNull()
  })
  it('a cold start goes home', () => {
    expect(redirectSystemPath({ path: cb, initial: true }, HOST)).toBe('/')
  })
  it('other hosts and builds without a link host go home as before', () => {
    expect(redirectSystemPath({ path: cb.replace(HOST, 'evil.example.com'), initial: false }, HOST)).toBe('/')
    expect(redirectSystemPath({ path: cb, initial: false })).toBe('/')
    expect(redirectSystemPath({ path: `https://${HOST}/app/authx/callback`, initial: false }, HOST)).toBe('/')
  })
})

describe('sealed refresh token key', () => {
  it('is in SECURE_KEYS (wiped on the first launch after an install)', () => {
    expect(SECURE_KEYS).toContain(VISA_REFRESH_KEY)
  })
})

describe('app.config.ts', () => {
  const load = (env: Record<string, string | undefined>) => {
    const saved = { ...process.env }
    Object.assign(process.env, env)
    try {
      return appConfig({ config: {} } as never) as unknown as { plugins: unknown[]; extra: Record<string, unknown> }
    } finally {
      process.env = saved
    }
  }
  it('registers the plugin with the build link host', () => {
    const cfg = load({ APP_VARIANT: 'preview', HQ_APP_LINK_HOST: HOST })
    expect(cfg.plugins).toContainEqual(['./plugins/with-visa-auth-tab.js', { linkHost: HOST }])
    expect(cfg.extra.appLinkHost).toBe(HOST)
  })
})
