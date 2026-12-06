/**
 * "Sign in with Muchiround Visa" (HQ D11 A-V1; spec v1.1 AC-86, AC-1 amended, Flow 2 steps 1-2).
 *
 * Visa's own pages open in an Auth Tab (Custom Tab fallback), never a WebView, so the user sees
 * visa.ourco.example and HQ never sees a password. Every sign-in is fresh (prompt=login).
 * Once signed in, "Your businesses" (A-V2, AC-87) lists the organizations from userinfo
 * `organization_data`; "Set up this phone" opens /visa/setup for one of them.
 *
 * FLAG_SECURE (AC-82): the screen shows the account's email.
 */
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { backendStore, forgetBackend } from '../../src/backends'
import type { BackendRecord } from '../../src/backends/store'
import { createLogger } from '../../src/log'
import { Button, Card, Notice, styles, usePalette } from '../../src/ui'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { BusinessList, linkableRecord, rowState, type RowState } from '../../src/ui/visa-pair'
import { visa, VisaError, visaErrorText, type VisaClient, type VisaIdentity } from '../../src/visa'
import { holdBusiness, parseBusinesses, type Business } from '../../src/visa/businesses'
import { maskEmail } from '../../src/visa/format'

const log = createLogger('visa')

type ScreenClient = Pick<VisaClient, 'configured' | 'signIn' | 'signOut' | 'identity' | 'hasStoredSession' | 'userinfo'>

/** "Your businesses" from userinfo `organization_data` + the ID token's roles (AC-87). */
function Businesses({ client, identity, loadRecords }: { client: ScreenClient; identity: VisaIdentity; loadRecords: () => Promise<BackendRecord[]> }) {
  const p = usePalette()
  const [list, setList] = useState<Business[] | null>(null)
  const [states, setStates] = useState<Record<string, RowState>>({})
  const [records, setRecords] = useState<readonly BackendRecord[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    Promise.all([client.userinfo(), loadRecords().catch(() => [] as BackendRecord[])])
      .then(([info, recs]) => {
        if (!live) return
        const parsed = parseBusinesses(info, identity.organizationRoles)
        // AC-87 / spec Flow 2: a count only, never an org name or id.
        if (parsed.unparsable) log.info('visa_org_unparsable', { count: parsed.unparsable })
        setStates(Object.fromEntries(parsed.businesses.map((b) => [b.orgId, rowState(b, recs)])))
        setRecords(recs)
        setList(parsed.businesses)
      })
      .catch((e: unknown) => {
        if (!live) return
        const code = e instanceof VisaError ? e.code : 'network'
        log.warn('visa userinfo failed', { code })
        setError(visaErrorText(code) ?? '')
      })
    return () => {
      live = false
    }
  }, [client, identity, loadRecords])

  /** Spec 4.G / AC-FO-9: clear the lapsed record and its keys, then start a fresh request. */
  const restart = (b: Business) => {
    const stale = records.filter((r) => r.origin === b.origin && r.status === 'pending')
    if (stale.length) {
      log.info('visa_expired_restart', { records: stale.length })
      void Promise.all(stale.map((r) => forgetBackend(r).catch((e: unknown) => log.warn('expired row cleanup failed', { code: String(e) })))).then(() => {
        setStates((s) => ({ ...s, [b.orgId]: { kind: 'new' } }))
        holdBusiness(b)
        router.push({ pathname: '/visa/setup', params: { org: b.orgId } })
      })
      return
    }
    holdBusiness(b)
    router.push({ pathname: '/visa/setup', params: { org: b.orgId } })
  }

  /**
   * AC-104: a recovery whose 72 h are up is checked, never restarted. The backend detail screen
   * owns the one check (capabilities -> activate) and its notices, so the row just opens it.
   */
  const checkRecovery = (b: Business) => {
    const rec = records.find((r) => r.origin === b.origin && r.status === 'pending' && r.approver === 'recovery')
    if (!rec) return
    router.push({ pathname: '/backend/[id]', params: { id: rec.id } })
  }

  if (error) return <Notice tone="error">{error}</Notice>
  if (!list) return <ActivityIndicator color={p.primary} accessibilityLabel="Loading your businesses" />
  return (
    <BusinessList
      businesses={list}
      states={states}
      onSetUp={(b) => {
        holdBusiness(b)
        router.push({ pathname: '/visa/setup', params: { org: b.orgId } })
      }}
      onOpen={() => router.replace('/')}
      onRestart={restart}
      onCheck={checkRecovery}
      linkTarget={(b) => linkableRecord(b, records)}
      onLink={(b, record) => {
        holdBusiness(b)
        router.push({ pathname: '/visa/link', params: { org: b.orgId, backend: record.id } })
      }}
    />
  )
}

const defaultLoadRecords = () => backendStore.list()

export function VisaSignIn({ client = visa, loadRecords = defaultLoadRecords }: { client?: ScreenClient; loadRecords?: () => Promise<BackendRecord[]> }) {
  const p = usePalette()
  const [identity, setIdentity] = useState<VisaIdentity | null>(() => client.identity())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stored, setStored] = useState(false)

  useEffect(() => {
    let live = true
    client
      .hasStoredSession()
      .then((has) => live && setStored(has))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [client])

  const signIn = async () => {
    setError('')
    setBusy(true)
    try {
      const r = await client.signIn()
      setIdentity(r.identity)
      setStored(true)
    } catch (e) {
      const code = e instanceof VisaError ? e.code : 'interrupted'
      // Codes only: never the error message (it can name a Visa error parameter), never a token.
      log.warn('visa sign-in failed', { code })
      setError(visaErrorText(code) ?? '')
    } finally {
      setBusy(false)
    }
  }

  const signOut = async () => {
    setBusy(true)
    try {
      await client.signOut()
    } catch {
      log.warn('visa sign-out failed')
    } finally {
      setIdentity(null)
      setStored(false)
      setBusy(false)
    }
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: p.bg }]} edges={['bottom', 'left', 'right']}>
      <ScrollView contentContainerStyle={styles.content}>
        {identity ? (
          <View style={{ gap: 12 }}>
            <Card>
              <Text style={[styles.factLabel, { color: p.muted }]}>Signed in to Muchiround Visa as</Text>
              <Text style={[styles.h2, { color: p.text }]}>{identity.name || identity.username || maskEmail(identity.email) || 'your Visa account'}</Text>
              {identity.email ? <Text style={[styles.body, { color: p.muted }]}>{maskEmail(identity.email)}</Text> : null}
            </Card>
            <Businesses client={client} identity={identity} loadRecords={loadRecords} />
            <Button title="Sign out of Visa" kind="secondary" onPress={signOut} disabled={busy} />
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            <Text style={[styles.body, { color: p.text }]}>
              {"Use your Muchiround Visa account. Visa opens in your browser, so HQ never sees your password. If you don't have an account yet, you can make one there."}
            </Text>
            {client.configured ? null : <Notice>{visaErrorText('not_configured')}</Notice>}
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button title={busy ? 'Waiting for Muchiround Visa…' : 'Sign in with Muchiround Visa'} onPress={signIn} disabled={busy || !client.configured} />
            {stored ? <Button title="Sign out of Visa" kind="secondary" onPress={signOut} disabled={busy} /> : null}
            <Button title="Add a server (advanced)" kind="secondary" onPress={() => router.push('/pair')} disabled={busy} />
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  )
}

function VisaSignInRoute() {
  return <VisaSignIn />
}

export default withSecureSurface(VisaSignInRoute)
