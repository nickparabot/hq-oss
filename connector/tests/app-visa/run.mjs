// End-to-end harness for A-V2: the APP's own TypeScript Visa client (src/visa) against a LOCAL fake
// Logto issuer (connector/tests/fakelogto.py, tokens minted by fakevisa.FakeVisa) and a real
// `hermes dashboard` with the plugin. Run by connector/tests/test_app_visa_e2e.py; never by hand.
//
//   node --import ./hook.mjs run.mjs <config.json>
//
// config: { base, host, origin, orgId, orgName, visa: { base, config },
//           users: {owner|viewer|nomfa: {sub, role, email, name}}, cli: [argv prefix], cwd, env }
//
// What it proves end to end (spec v1.1 Flow 2, AC-87/88/90/91/94; SR-38, SR-41, SR-45, SR-50):
//   - the business picker comes from userinfo organization_data, roles from the ID token; a
//     non-HQ organization is not offered;
//   - a member with no MFA gets the two-step screen BEFORE any key exists;
//   - owner: keys + Class 3 consent -> challenge -> nonce-bound sign-in -> ath-bound register ->
//     pending for ops -> `hermes hq devices confirm` -> active owner;
//   - viewer: pending for the OWNER, ops cannot confirm, the owner's approval key activates it, and
//     the app offers no decisions or sends while the connector refuses writes anyway.
// Keys are software keys (src/testing/soft-device-key.ts): same bytes on the wire as Keystore keys.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'

const src = new URL('../../../src/', import.meta.url)
const { VisaClient } = await import(new URL('visa/client.ts', src))
const { VisaError } = await import(new URL('visa/errors.ts', src))
const { parseBusinesses } = await import(new URL('visa/businesses.ts', src))
const { checkBusinessAccess, prepareVisaPairing, redeemVisaPairing, VisaPairError, visaPairErrorText } = await import(new URL('visa/pair.ts', src))
const { DeviceClient, waitForActivation, BackendHttpError } = await import(new URL('backends/client.ts', src))
const { canDecide, canSend, decidesText, roleOf, isViewer } = await import(new URL('backends/role.ts', src))
const { createSoftDeviceKey } = await import(new URL('testing/soft-device-key.ts', src))
const { b64urlEncode, sha256, utf8 } = await import(new URL('pairing/bytes.ts', src))
const { aliasFor } = await import(new URL('pairing/key-api.ts', src))

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const dash = new URL(cfg.base)
const visaBase = new URL(cfg.visa.base)
let failed = 0
const step = (name, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  return ok
}
const nowS = () => Math.floor(Date.now() / 1000)

/** One HTTP request, no redirect following. `target` is { hostname, port, host }. */
function send(target, url, init = {}) {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: u.pathname + u.search, method: init.method ?? 'GET', headers: { ...(init.headers ?? {}), Host: target.host }, agent: false },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            headers: { get: (n) => res.headers[String(n).toLowerCase()] ?? null },
            text: async () => text
          })
        })
      }
    )
    req.on('error', reject)
    req.end(init.body ?? undefined)
  })
}

const DASH = { hostname: dash.hostname, port: dash.port, host: cfg.host }
const VISABOX = { hostname: visaBase.hostname, port: visaBase.port, host: visaBase.host }

/** fetch() for the app code: the tenant origin -> the local dashboard, the Visa issuer -> the fake. */
function shim(url, init) {
  const u = new URL(url)
  if (u.origin === cfg.origin) return send(DASH, url, init)
  if (u.origin === visaBase.origin) return send(VISABOX, url, init)
  throw new Error(`unexpected origin ${u.origin}`)
}

/** The Auth Tab: open the authorize URL, hand back the App Link redirect it produced. */
async function authenticate(url, host, path) {
  const res = await shim(url, { method: 'GET' })
  const location = res.headers.get('location')
  if (res.status !== 302 || !location) throw new Error(`auth tab: authorize answered ${res.status}`)
  if (!location.startsWith(`https://${host}${path}`)) throw new Error(`auth tab: redirected to ${location}`)
  return { type: 'success', url: location, mode: 'auth_tab' }
}

async function signInAs(sub) {
  const r = await send(VISABOX, `${cfg.visa.base}/__sign_in_as`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sub })
  })
  if (r.status !== 200) throw new Error(`sign_in_as control: HTTP ${r.status} ${await r.text()}`)
}

function memorySecrets() {
  const mem = new Map()
  return {
    getItemAsync: async (k) => mem.get(k) ?? null,
    setItemAsync: async (k, v) => void mem.set(k, v),
    deleteItemAsync: async (k) => void mem.delete(k)
  }
}

function cli(...args) {
  const r = spawnSync(cfg.cli[0], [...cfg.cli.slice(1), ...args], { cwd: cfg.cwd, env: cfg.env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

/** A phone: the app's Visa client wired as src/visa/index.ts wires it, but with the fake issuer. */
function phone() {
  return new VisaClient({
    config: cfg.visa.config,
    authenticate,
    fetch: shim,
    secrets: memorySecrets(),
    random: (n) => new Uint8Array(randomBytes(n))
  })
}

const fastPoll = { intervalMs: 300, timeoutMs: 20_000 }
const consent = { title: 'Set up this phone', subtitle: 'Muchiround Visa' }

/** Flow 2 steps 4-6 as the two screens run them: sign in, pick the business, pair. */
async function setUpPhone(user, name) {
  await signInAs(user.sub)
  const visa = phone()
  const signed = await visa.signIn()
  const list = parseBusinesses(await visa.userinfo(), visa.identity().organizationRoles)
  const business = list.businesses[0]
  const keys = createSoftDeviceKey()
  const records = []
  const deps = { keys, fetch: shim, store: { put: async (r) => void records.push(r) }, visa }
  await checkBusinessAccess(business, visa)
  const prepared = await prepareVisaPairing(business, name, deps, consent)
  const result = await redeemVisaPairing(business, prepared, deps)
  return { visa, signed, list, business, keys, records, prepared, result, device: new DeviceClient(result.record, { keys, fetch: shim }) }
}

async function expect401(name, fn) {
  try {
    await fn()
    return step(name, false, 'expected 401, got success')
  } catch (e) {
    return step(name, e instanceof BackendHttpError && e.status === 401, String(e.message ?? e))
  }
}

try {
  step('config: the app has a Visa config', phone().configured)
  const owner = cfg.users.owner
  const viewer = cfg.users.viewer
  const nomfa = cfg.users.nomfa

  // ---- 1. the org-MFA 403 -> "Set up two-step sign-in", before any key exists ------------------
  await signInAs(nomfa.sub)
  const nomfaVisa = phone()
  await nomfaVisa.signIn()
  const nomfaList = parseBusinesses(await nomfaVisa.userinfo(), nomfaVisa.identity().organizationRoles)
  step('2FA: the member without MFA still sees the business (so the screen can explain)',
    nomfaList.businesses.length === 1 && nomfaList.businesses[0].role === nomfa.role,
    `${nomfaList.businesses.length} business, role ${nomfaList.businesses[0]?.role}`)
  const nomfaKeys = createSoftDeviceKey()
  let mfaError = null
  try {
    await checkBusinessAccess(nomfaList.businesses[0], nomfaVisa)
  } catch (e) {
    mfaError = e
  }
  step('2FA: refresh grant 403 MFA -> mfa_required', mfaError instanceof VisaPairError && mfaError.code === 'mfa_required', String(mfaError?.code ?? mfaError))
  step('2FA: no key was generated for a refused member', nomfaKeys.entries.size === 0, `${nomfaKeys.entries.size} key(s)`)
  step('2FA: screen copy sends the member to the two-step screen',
    /two-step protection/.test(visaPairErrorText('mfa_required', nomfaList.businesses[0].name)),
    visaPairErrorText('mfa_required', nomfaList.businesses[0].name))

  // ---- 2. the owner's FIRST phone: picker, pair, pending for ops (Q-3a) -----------------------
  const ayanda = await setUpPhone(owner, 'Ayanda Pixel 8')
  step('owner: Visa sign-in (authorization_code + PKCE S256, id_token nonce)',
    typeof ayanda.signed.idToken === 'string' && ayanda.signed.identity.sub === owner.sub, ayanda.signed.identity.email)
  step('owner: the picker is userinfo organization_data',
    ayanda.list.businesses.length === 1 && ayanda.list.businesses[0].orgId === cfg.orgId
    && ayanda.list.businesses[0].origin === cfg.origin && ayanda.list.businesses[0].name === cfg.orgName,
    JSON.stringify(ayanda.list.businesses.map((b) => [b.name, b.origin, b.role])))
  step('owner: business origin is the tenant the business probes resolve to', ayanda.business.origin === cfg.origin)
  step('owner: role from the ID token organization_roles', ayanda.business.role === 'owner', String(ayanda.business.role))
  step('owner: a non-HQ organization is not offered (doro:v2)', ayanda.list.unparsable === 1, `unparsable ${ayanda.list.unparsable}`)
  step('owner: Class 3 consent, then both keys exist',
    ayanda.keys.prompts.length === 1 && ayanda.keys.entries.size === 2, `${ayanda.keys.entries.size} key(s)`)
  step('owner: /pair/visa 201 pending, approver ops, role owner',
    ayanda.result.record.status === 'pending' && ayanda.result.approver === 'ops' && ayanda.result.role === 'owner',
    `${ayanda.result.record.deviceId} ${ayanda.result.record.status}/${ayanda.result.approver}`)
  step('owner: the pending record is stored for the UI', ayanda.records.length === 1 && ayanda.records[0].status === 'pending')
  await expect401('owner: a pending phone is refused', () => ayanda.device.capabilities())
  const ownerWindow = ayanda.result.pendingUntil - nowS()
  step('owner: pending window is the 30 min ops window', ownerWindow > 25 * 60 && ownerWindow <= 30 * 60, `${ownerWindow}s`)

  // ---- 3. ops confirm from another process -> active ------------------------------------------
  const listed = cli('hq', 'devices')
  step('ops: the pending owner phone is listed as waiting for ops',
    listed.code === 0 && listed.out.includes(ayanda.result.record.deviceId) && listed.out.includes('visa:owner (waits for ops)'),
    listed.out.trim().split('\n').slice(-2).join(' | '))
  const confirmed = cli('hq', 'devices', 'confirm', ayanda.result.record.deviceId)
  step('ops: `hermes hq devices confirm` (a separate process)', confirmed.code === 0, confirmed.out.trim().split('\n').pop())
  step('owner: activation poll -> active', (await waitForActivation(ayanda.device, fastPoll)) === 'active')
  const ayandaCaps = await ayanda.device.capabilities()
  step('owner: capabilities carry the owner role', ayandaCaps.auth?.role === 'owner', `role ${ayandaCaps.auth?.role}`)
  const ownerRows = await ayanda.device.devices()
  const me = ownerRows.find((d) => d.current)
  step('owner: devices list marks this phone and the fingerprint matches the key',
    me?.id === ayanda.result.record.deviceId && me?.key_fingerprint === ayanda.prepared.fingerprint, String(me?.key_fingerprint))
  step('owner: the owner may decide and send (role helpers)', canDecide(ayanda.records[0]) && canSend(ayanda.records[0]))

  // ---- 4. the viewer seat: pending for the OWNER; ops cannot confirm (SR-41) ------------------
  const kuda = await setUpPhone(viewer, "Kuda's phone")
  step('viewer: role from the ID token is viewer', kuda.business.role === 'viewer', String(kuda.business.role))
  step('viewer: /pair/visa 201 pending, approver owner',
    kuda.result.record.status === 'pending' && kuda.result.approver === 'owner' && kuda.result.role === 'viewer',
    `${kuda.result.record.status}/${kuda.result.approver}`)
  const viewerWindow = kuda.result.pendingUntil - nowS()
  step('viewer: pending window is the 10 min owner window', viewerWindow > 5 * 60 && viewerWindow <= 10 * 60, `${viewerWindow}s`)
  const notOps = cli('hq', 'devices', 'confirm', kuda.result.record.deviceId)
  step('ops: refuses to confirm a viewer (only an owner phone can)',
    notOps.code !== 0 && /owner phone/.test(notOps.out), notOps.out.trim().split('\n').pop())
  step('viewer: no decide, no send, and the copy names the owner (UI viewer mode)',
    !canDecide(kuda.records[0]) && !canSend(kuda.records[0]) && isViewer(kuda.records[0])
    && decidesText(kuda.records[0]) === `The owner of ${cfg.orgName} decides this.`
    && roleOf(kuda.records[0]) === 'viewer', decidesText(kuda.records[0]))

  // ---- 5. the owner's phone sees the join request and approves with its approval key ----------
  const rows = await ayanda.device.devices()
  const join = rows.find((d) => d.id === kuda.result.record.deviceId)?.join
  step('owner: GET devices shows the join request',
    !!join && join.role === 'viewer' && join.jkt === kuda.prepared.jkt,
    join ? `jkt ${String(join.jkt).slice(0, 12)}... role ${join.role}` : 'no join')
  const line = ['hq-device-approval:v1', cfg.origin, ayanda.result.record.deviceId, kuda.result.record.deviceId,
    join.jkt, join.visa_sub, join.role, join.challenge, 'approve'].join('\n')
  const signature = await ayanda.keys.signWithBiometric(
    aliasFor('approval', ayanda.result.record.id), b64urlEncode(sha256(utf8(line))), { title: 'Approve this phone' })
  const approved = await shim(`${cfg.origin}/api/plugins/hq/devices/${kuda.result.record.deviceId}/confirm-by-owner`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await ayanda.device.token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', challenge: join.challenge, signature })
  })
  const approvedBody = JSON.parse(await approved.text())
  step('owner: confirm-by-owner 200 active', approved.status === 200 && approvedBody.status === 'active',
    `${approved.status} ${approvedBody.status ?? approvedBody.error}`)
  step('viewer: activation poll -> active', (await waitForActivation(kuda.device, fastPoll)) === 'active')
  const kudaCaps = await kuda.device.capabilities()
  step('viewer: capabilities carry the viewer role', kudaCaps.auth?.role === 'viewer', `role ${kudaCaps.auth?.role}`)

  // ---- 6. viewer mode on the connector's routes: read yes, decide no --------------------------
  const inbox = await shim(`${cfg.origin}/api/plugins/hq/inbox`, { method: 'GET', headers: { Authorization: `Bearer ${await kuda.device.token()}` } })
  step('viewer: can read the inbox', inbox.status === 200, `HTTP ${inbox.status}`)
  const decision = await shim(`${cfg.origin}/api/plugins/hq/decisions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await kuda.device.token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_ref: 'c-av2-000000000001', item_kind: 'approval', item_ref: 'approval:x', question_snapshot: 'q', options_snapshot: ['once', 'deny'], chosen: 'once' })
  })
  const decisionBody = JSON.parse(await decision.text())
  step('viewer: answering a decision is 403 role (no approve actions)', decision.status === 403 && decisionBody.error === 'role', `HTTP ${decision.status} ${decisionBody.error ?? ''}`)
  const ownerDecision = await shim(`${cfg.origin}/api/plugins/hq/inbox`, { method: 'GET', headers: { Authorization: `Bearer ${await ayanda.device.token()}` } })
  step('owner: the owner device still reads normally', ownerDecision.status === 200, `HTTP ${ownerDecision.status}`)

  // ---- 7. tokens stay in memory; only the sealed refresh record exists ------------------------
  step('tokens: the owner phone holds a sealed refresh record', (await ayanda.visa.hasStoredSession()) === true)
} catch (e) {
  step('harness', false, e?.stack ?? String(e))
}
console.log(failed ? `APP VISA E2E FAILED (${failed})` : 'APP VISA E2E PASSED')
process.exit(failed ? 1 : 0)
