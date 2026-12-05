// End-to-end harness: the APP's own TypeScript (src/pairing, src/backends) against a real
// hq-connector dashboard. Run by connector/tests/test_app_client_e2e.py; never by hand on a live box.
//
//   node --import ./hook.mjs run.mjs <config.json>
//
// config: { base, host, origin, uri, code, cli: [argv prefix for `hermes`], env: {...} }
//   uri   phone A pairs by QR (hq-pair:v1 URI)
//   code  phone B pairs by manual code
// Keys are software keys (src/testing/soft-device-key.ts); on the phone they are Keystore keys,
// the bytes on the wire are identical. Prints one line per step; exit 0 only if all passed.
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const src = new URL('../../../src/', import.meta.url)
const { parsePairingUri, parseManualCode } = await import(new URL('pairing/protocol.ts', src))
const { preparePairing, redeemPairing, PairError } = await import(new URL('pairing/flow.ts', src))
const { DeviceClient, BackendHttpError, waitForActivation, CLOSE_REVOKED } = await import(new URL('backends/client.ts', src))
const { createSoftDeviceKey } = await import(new URL('testing/soft-device-key.ts', src))
const { syncRegistration } = await import(new URL('push/pipeline.ts', src))
const { PushBook } = await import(new URL('push/store.ts', src))
const { enabledChannels, defaultPrefs } = await import(new URL('push/policy.ts', src))
const { parseInbox } = await import(new URL('push/wire.ts', src))
const { parseMediaFeature } = await import(new URL('media/wire.ts', src))
const require = createRequire(new URL('../../../package.json', import.meta.url))
const WebSocket = require('ws')

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const base = new URL(cfg.base)
let failed = 0
const step = (name, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  return ok
}

/** fetch() for the app code: origin -> the local dashboard, with the public Host header. */
function fetchShim(url, init) {
  const u = new URL(url)
  if (u.origin !== cfg.origin) throw new Error(`unexpected origin ${u.origin}`)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: base.hostname, port: base.port, path: u.pathname + u.search, method: init.method, headers: { ...init.headers, Host: cfg.host } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          const text = buf.toString('utf8')
          const arrayBuffer = async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: (n) => res.headers[n.toLowerCase()] ?? null }, text: async () => text, arrayBuffer })
        })
      }
    )
    req.on('error', reject)
    req.end(init.body ?? undefined)
  })
}

function cli(...args) {
  const r = spawnSync(cfg.cli[0], [...cfg.cli.slice(1), ...args], { cwd: cfg.cwd, env: cfg.env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

function openGateway(client, ticket) {
  const ws = new WebSocket(`ws://${base.host}/api/ws`, DeviceClient.wsProtocols(ticket), { headers: { Host: cfg.host }, origin: `https://${cfg.host}` })
  const frames = []
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)))
  const first = new Promise((resolve, reject) => {
    ws.on('message', (data) => {
      frames.push(String(data))
      resolve(String(data))
    })
    ws.on('error', reject)
    ws.on('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: HTTP ${res.statusCode}`)))
  })
  return { ws, first, closed }
}

const timeout = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`${what}: timeout`)), ms))])
const fastPoll = { intervalMs: 300, timeoutMs: 20_000 }

async function pairOne(label, input, keys) {
  const records = []
  const store = { put: async (r) => records.push(r) }
  const deps = { keys, fetch: fetchShim, store }
  const prepared = await preparePairing(input, label, deps, { title: 'Pair this phone' })
  step(`${label}: keys + Class 3 consent`, keys.prompts.length === 1 && prepared.approvalKey, `fingerprint ${prepared.fingerprint}`)
  const { record } = await redeemPairing(input, prepared, deps)
  step(`${label}: redeem (${input.via})`, record.status === 'pending' && records.length === 1, `device ${record.deviceId}, status ${record.status}`)
  return { record, prepared, client: new DeviceClient(record, { keys, fetch: fetchShim }) }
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
  // ---- phone A: QR ------------------------------------------------------------------------
  const keysA = createSoftDeviceKey()
  const a = await pairOne('phoneA', parsePairingUri(cfg.uri, { allowInsecure: false }), keysA)
  await expect401('phoneA: pending device refused', () => a.client.capabilities())

  // Replaying the same QR from another phone is refused (single use).
  const keysX = createSoftDeviceKey()
  try {
    await pairOne('phoneX', parsePairingUri(cfg.uri), keysX)
    step('reused QR refused', false, 'second redeem succeeded')
  } catch (e) {
    step('reused QR refused', e instanceof PairError && e.code === 'pairing_unavailable', e.code)
  }
  step('failed pairing deleted both keys', keysX.entries.size === 0, `${keysX.entries.size} key(s) left`)

  let r = cli('hq', 'devices', 'confirm', a.record.deviceId)
  step('operator confirms phoneA (CLI)', r.code === 0, r.out.trim().split('\n').pop())
  step('phoneA: activation poll', (await waitForActivation(a.client, fastPoll)) === 'active')

  const caps = await a.client.capabilities()
  step('phoneA: capabilities with device token', caps.session?.device_id === a.record.deviceId && caps.auth?.scope === 'operator', `connector ${caps.connector?.version}, hermes ${caps.hermes?.version}`)
  // Server fingerprint == app fingerprint (pairing.md §5).
  const listA = await a.client.devices()
  const meA = listA.find((d) => d.current)
  step('phoneA: devices list marks current, fingerprints match', meA?.id === a.record.deviceId && meA?.key_fingerprint === a.prepared.fingerprint, `${meA?.key_fingerprint}`)

  // ---- A6 push routes, through the app's own pipeline (docs/protocol/connector-push.md) ---------
  {
    const mem = new Map()
    const book = new PushBook({ getItemAsync: async (k) => mem.get(k) ?? null, setItemAsync: async (k, v) => void mem.set(k, v), deleteItemAsync: async (k) => void mem.delete(k) })
    const token = 'fcm-e2e-' + 'x'.repeat(40)
    const state = await syncRegistration({ record: { ...a.record, id: 'a' }, token, provider: 'fcm', channels: enabledChannels(defaultPrefs()), book, api: a.client })
    // This throwaway backend is not enrolled with a relay, so the registration is stored but pending.
    step('phoneA: push registration (app pipeline)', state === 'relay_pending' || state === 'registered', state)
    step('phoneA: token never stored on the phone side', ![...mem.values()].some((v) => v.includes(token)))
    const inbox = parseInbox(await a.client.inbox())
    step('phoneA: GET inbox parses (Inbox v1)', inbox !== null && Array.isArray(inbox.items), `${inbox?.items.length} item(s)`)
    try {
      await a.client.event('evt_does_not_exist_000')
      step('phoneA: unknown event is 404 event_gone', false, 'got 200')
    } catch (e) {
      step('phoneA: unknown event is 404 event_gone', e instanceof BackendHttpError && e.status === 404 && e.code === 'event_gone', String(e.message ?? e))
    }
    const removed = await a.client.pushUnregister()
    step('phoneA: push unregister', removed?.removed === true, JSON.stringify(removed))
  }

  // ---- M1 agent media: manifest + content by opaque id, the app's own client (R-MEDIA-1) --------
  let mediaIdA = null
  if (cfg.media) {
    const m = cfg.media
    step('phoneA: capabilities.features.media', parseMediaFeature(caps)?.chunkBytes === 8 * 1024 * 1024)
    const manifest = await a.client.mediaManifest(m.session_id, '')
    const [png, big, gone] = manifest.items
    step('phoneA: media manifest lists the delivered files', manifest.items.length === 3 && png?.available && big?.available && gone?.available === false, manifest.items.map((i) => `${i.kind}:${i.available}`).join(' '))
    step('phoneA: manifest carries no path', !JSON.stringify(manifest).includes(m.home) && !JSON.stringify(manifest).includes('/cache/'))
    const whole = await a.client.mediaChunk(png.id)
    step('phoneA: whole small file (200)', whole.status === 200 && Buffer.from(whole.bytes).toString('base64') === m.png_b64 && whole.mime === 'image/png' && whole.etag === png.etag)
    const first = await a.client.mediaChunk(big.id, { start: 0 }, big.etag)
    const last = await a.client.mediaChunk(big.id, { start: big.size - 16 }, big.etag)
    step('phoneA: big file in Range chunks (206, 8 MiB cap)', first.status === 206 && first.bytes.byteLength === 8 * 1024 * 1024 && first.total === big.size && last.bytes.byteLength === 16 && Buffer.from(last.bytes).toString('utf8') === m.big_tail, `${first.start}-${first.end}/${first.total}`)
    try {
      await a.client.mediaChunk(big.id)
      step('phoneA: no Range on a >8 MiB file is 400 range_required', false, 'got 200')
    } catch (e) {
      step('phoneA: no Range on a >8 MiB file is 400 range_required', e instanceof BackendHttpError && e.status === 400 && e.code === 'range_required', String(e.message ?? e))
    }
    mediaIdA = png.id
  }

  // ---- phone B: manual code ----------------------------------------------------------------
  const keysB = createSoftDeviceKey()
  const b = await pairOne('phoneB', parseManualCode(cfg.origin, cfg.code), keysB)
  r = cli('hq', 'devices', 'confirm', b.record.deviceId)
  step('operator confirms phoneB (CLI)', r.code === 0)
  step('phoneB: activation poll', (await waitForActivation(b.client, fastPoll)) === 'active')
  if (mediaIdA) {
    try {
      await b.client.mediaChunk(mediaIdA)
      step("phoneB: phoneA's media id is 404 (ids are per device)", false, 'got 200')
    } catch (e) {
      step("phoneB: phoneA's media id is 404 (ids are per device)", e instanceof BackendHttpError && e.status === 404 && e.code === 'not_found', String(e.message ?? e))
    }
  }

  // ---- ws-ticket subprotocol -> gateway.ready, for both --------------------------------------
  const gwB = openGateway(b.client, await b.client.wsTicket())
  const firstB = await timeout(gwB.first, 30_000, 'phoneB gateway.ready')
  step('phoneB: /api/ws via ticket subprotocol -> gateway.ready', firstB.includes('gateway.ready') && gwB.ws.protocol === 'hermes-gateway-v1', `subprotocol ${gwB.ws.protocol}`)

  // ---- phoneA revokes phoneB from the app: live socket 4403, next connect refused -----------
  await a.client.revoke(b.record.deviceId)
  const codeB = await timeout(gwB.closed, 15_000, 'phoneB close')
  step('phoneA revokes phoneB (DELETE devices/{id}): live socket closed', codeB === CLOSE_REVOKED, `close code ${codeB}`)
  await expect401('phoneB: next connect (ws-ticket) refused after revoke', () => b.client.wsTicket())
  await expect401('phoneB: REST refused after revoke', () => b.client.capabilities())

  // ---- operator revokes phoneA from the CLI: live socket 4403, next connect refused ---------
  const gwA = openGateway(a.client, await a.client.wsTicket())
  await timeout(gwA.first, 30_000, 'phoneA gateway.ready')
  step('phoneA: /api/ws gateway.ready', true)
  r = cli('hq', 'devices', 'revoke', a.record.deviceId)
  step('operator revokes phoneA (CLI, another process)', r.code === 0)
  const codeA = await timeout(gwA.closed, 15_000, 'phoneA close')
  step('phoneA: live socket closed by CLI revoke', codeA === CLOSE_REVOKED, `close code ${codeA}`)
  await expect401('phoneA: next connect (ws-ticket) refused after revoke', () => a.client.wsTicket())
  if (mediaIdA) await expect401('phoneA: media refused after CLI revoke', () => a.client.mediaChunk(mediaIdA))
} catch (e) {
  step('harness', false, e?.stack ?? String(e))
}
console.log(failed ? `APP CLIENT E2E FAILED (${failed})` : 'APP CLIENT E2E PASSED')
process.exit(failed ? 1 : 0)
