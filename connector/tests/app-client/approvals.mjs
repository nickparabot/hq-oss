// Approvals e2e harness (A4 / PRD S3): the APP's own decision stack (src/chat/requests.ts
// RequestCenter, src/decisions/approve.ts gate, src/decisions/sync.ts replay) over the app's
// BackendConnection against a real `hermes dashboard` whose model is the loopback stub
// (connector/tests/stub_llm.py). Run by connector/tests/test_approvals_e2e.py; never by hand
// against a live box.
//
//   node --import ./hook.mjs approvals.mjs <config.json>
//
// Wiring mirrors src/chat/runtime.ts (which needs React Native): deliver = request.answer,
// request.cancel -> cancelled(), socket not open -> clear(), every gateway.ready -> sync.
//
// Checks: approval arrives as T1 with the full command -> Deny -> the tool is refused -> approve
// once through the gate (soft Class 3 key) -> the command runs -> clarify answered -> socket
// killed mid-approval -> card stale -> reconnect replays the SAME id -> approve -> agent proceeds
// -> app "killed" mid-approval (connection + RequestCenter thrown away) -> cold start replays it
// on a fresh RequestCenter -> approve -> agent proceeds -> a second answer to a settled id is
// "expired" (AC-27).
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const src = new URL('../../../src/', import.meta.url)
const { parseManualCode } = await import(new URL('pairing/protocol.ts', src))
const { preparePairing, redeemPairing } = await import(new URL('pairing/flow.ts', src))
const { aliasFor } = await import(new URL('pairing/key-api.ts', src))
const { DeviceClient, waitForActivation } = await import(new URL('backends/client.ts', src))
const { createSoftDeviceKey } = await import(new URL('testing/soft-device-key.ts', src))
const { JsonRpcGatewayClient } = await import(new URL('hermes/shared/src/json-rpc-gateway.ts', src))
const { BackendConnection } = await import(new URL('chat/connection.ts', src))
const { ChatSession } = await import(new URL('chat/session.ts', src))
const { RequestCenter, answerVia } = await import(new URL('chat/requests.ts', src))
const { approveOnce, contentHash, DWELL_MS } = await import(new URL('decisions/approve.ts', src))
const { syncOpenRequests } = await import(new URL('decisions/sync.ts', src))
const require = createRequire(new URL('../../../package.json', import.meta.url))
const WebSocket = require('ws')

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const base = new URL(cfg.base)
let failed = 0
let passed = 0
const step = (name, ok, detail = '') => {
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  return ok
}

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
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: (n) => res.headers[n.toLowerCase()] ?? null }, text: async () => text })
        })
      }
    )
    req.on('error', reject)
    req.end(init.body ?? undefined)
  })
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      })
      .on('error', reject)
  })
}

function cli(...args) {
  const r = spawnSync(cfg.cli[0], [...cfg.cli.slice(1), ...args], { cwd: cfg.cwd, env: cfg.env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Poll `fn` until it returns a truthy value. */
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`${what}: timeout after ${ms} ms`)
    await sleep(100)
  }
}

/** The stub's text answer after the tool call for prompt `prompt` (the model's view, so it also works with no ChatSession). */
async function toolOutcome(prompt, ms = 60_000) {
  return waitFor(
    async () => {
      const reqs = await getJson(cfg.llm.replace(/\/v1$/, '') + '/_requests')
      for (const r of reqs) {
        if (!r.tools) continue
        const msgs = r.messages ?? []
        const users = msgs.filter((m) => m.role === 'user')
        const last = users.at(-1)
        const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '')
        if (text.split('\n')[0].trim() !== prompt) continue
        const tool = msgs.at(-1)
        if (tool?.role === 'tool') return typeof tool.content === 'string' ? tool.content : JSON.stringify(tool.content)
      }
      return null
    },
    ms,
    `tool result for "${prompt}"`
  )
}

// ---- pair one phone and confirm it -------------------------------------------------------------
const keys = createSoftDeviceKey()
let record
let client

/** One "app process": connection + RequestCenter wired like src/chat/runtime.ts. */
function launch() {
  const app = { sockets: 0, socket: null, states: [], syncs: 0 }
  const conn = new BackendConnection({
    client,
    createSocket: (_url, protocols) => {
      app.sockets += 1
      app.socket = new WebSocket(`ws://${base.host}/api/ws`, protocols, { headers: { Host: cfg.host }, origin: `https://${cfg.host}` })
      return app.socket
    },
    createGateway: (o) => new JsonRpcGatewayClient(o),
    wsProtocols: DeviceClient.wsProtocols
  })
  const requests = new RequestCenter({
    deliver: answerVia((method, params, timeoutMs) => conn.request(method, params, timeoutMs))
  })
  conn.onRequest(requests.handle)
  conn.on('request.cancel', (e) => {
    const p = e.payload ?? {}
    if (typeof p.id === 'string') requests.cancelled(p.id, typeof p.reason === 'string' ? p.reason : undefined)
  })
  conn.onStatus((s) => {
    app.states.push(s.state)
    if (s.state !== 'open') requests.clear()
  })
  conn.onReady(() => {
    void syncOpenRequests({ request: (m, p, t) => conn.request(m, p, t) }, requests).then(
      () => (app.syncs += 1),
      () => undefined
    )
  })
  const transport = {
    request: (m, p, t) => conn.request(m, p, t),
    onAny: (h) => conn.onAny(h),
    onReady: (h) => conn.onReady(h),
    sessionReplayBarrier: (sid) => conn.gateway.sessionReplayBarrier(sid)
  }
  Object.assign(app, { conn, requests, transport })
  conn.start()
  return app
}

async function opened(app) {
  await waitFor(() => app.conn.isOpen, 30_000, 'gateway.ready')
}

const openOf = (app, kind) => app.requests.all().filter((r) => r.kind === kind && r.state === 'open')

/**
 * The gate as the decision screen runs it: the card as shown (its content hash), read to the
 * end, dwell met, hold done, soft Class 3 key signs.
 */
async function approveViaGate(app, id) {
  const now = Date.now()
  const shown = app.requests.get(id)
  return approveOnce(
    id,
    { approvalKey: true, class3: true, keyInvalidated: false, shownAt: now - DWELL_MS, now, recentApprovals: [], slowDownAcknowledged: false, readToEnd: true, shownHash: shown ? contentHash(shown) : '' },
    {
      center: app.requests,
      origin: record.origin,
      deviceId: record.deviceId,
      sign: async (digest) => {
        await keys.signWithBiometric(aliasFor('approval', record.id), digest, { title: 'Approve this command' })
      },
      randomChallenge: () => keys.randomBytes(16),
      recordApproval: () => undefined
    }
  )
}

const REFUSED = /denied|BLOCKED|not approved|refused|user declined/i

try {
  const input = parseManualCode(cfg.origin, cfg.code)
  const deps = { keys, fetch: fetchShim, store: { put: async () => {} } }
  const prepared = await preparePairing(input, 'approvals e2e', deps, { title: 'Pair this phone' })
  ;({ record } = await redeemPairing(input, prepared, deps))
  const r = cli('hq', 'devices', 'confirm', record.deviceId)
  step('phone paired + confirmed', r.code === 0, record.deviceId)
  client = new DeviceClient(record, { keys, fetch: fetchShim })
  step('activation poll', (await waitForActivation(client, { intervalMs: 300, timeoutMs: 20_000 })) === 'active')

  let app = launch()
  await opened(app)
  step('connection open (gateway.ready, server_requests advertised by the vendored client)', app.conn.isOpen)
  const chat = new ChatSession(app.transport, { profile: '' })

  // ---- 1. approval -> Deny -> the tool is refused -------------------------------------------------
  await chat.send('approve deny-case')
  let [card] = await waitFor(() => openOf(app, 'approval').length && openOf(app, 'approval'), 60_000, 'approval card (deny)')
  step('approval held as T1 with the full command', card.tier === 'T1' && card.approval.command.includes('rm -rf hq-e2e-scratch-deny-case') && card.approval.canOnce, JSON.stringify(card.approval.command))
  step('ack: approval.received', !!(await app.conn.request('approval.received', { session_id: card.sessionId, request_id: card.approval.queueId }, 15_000).catch(() => null)), card.approval.queueId)
  step('Deny -> request.answer ok', (await app.requests.refuse(card.id)) === 'delivered')
  let out = await toolOutcome('approve deny-case')
  step('agent told the command was refused', REFUSED.test(out), JSON.stringify(out.slice(0, 160)))
  const deniedId = card.id

  // ---- 2. approval -> approve once via the gate -> the command runs ---------------------------
  await chat.send('approve once-case')
  ;[card] = await waitFor(() => openOf(app, 'approval').length && openOf(app, 'approval'), 60_000, 'approval card (once)')
  let res = await approveViaGate(app, card.id)
  step('gate: signed, then once delivered', res.ok && res.outcome === 'delivered', JSON.stringify(res))
  out = await toolOutcome('approve once-case')
  step('agent proceeded: the command ran', !REFUSED.test(out) && /exit_code|output/.test(out), JSON.stringify(out.slice(0, 160)))

  // ---- 3. clarify -------------------------------------------------------------------------------
  await chat.send('ask deploy')
  ;[card] = await waitFor(() => openOf(app, 'clarify').length && openOf(app, 'clarify'), 60_000, 'clarify card')
  const q = card.clarify.questions[0]
  // The backend sends the first choice as "staging (Recommended)"; the phone shows it bare.
  step('clarify held as T0, choices without the backend\'s "(Recommended)" suffix', card.tier === 'T0' && q?.choices.join(',') === 'staging,prod', JSON.stringify(q))
  step('clarify answered with the recommended choice', (await app.requests.answerClarify(card.id, { [q.qid]: q.choices[0] })) === 'delivered')
  out = await toolOutcome('ask deploy')
  step('agent got the answer', /"user_response": "staging"/.test(out) && /"status": "answered"/.test(out), JSON.stringify(out.slice(0, 200)))

  // ---- 4. socket killed mid-approval -> reconnect replays the same id -> approve --------------
  await chat.send('approve replay-case')
  ;[card] = await waitFor(() => openOf(app, 'approval').length && openOf(app, 'approval'), 60_000, 'approval card (replay)')
  const replayId = card.id
  const socketsBefore = app.sockets
  app.socket.terminate()
  await waitFor(() => app.requests.get(replayId)?.state === 'stale', 10_000, 'card stale after the drop')
  step('socket dropped: card stale (not answerable)', app.requests.get(replayId)?.state === 'stale')
  step('stale card refuses an answer', (await app.requests.approveOnceAfterGate(replayId, contentHash(app.requests.get(replayId)))) === 'refused')
  await waitFor(() => app.sockets > socketsBefore && app.conn.isOpen && app.requests.get(replayId)?.state === 'open', 60_000, 'replay after reconnect')
  card = app.requests.get(replayId)
  step('reconnect: same id replayed and open again', card.state === 'open' && card.replayed === true, `sockets ${app.sockets}`)
  res = await approveViaGate(app, replayId)
  step('replayed approval answered', res.ok && res.outcome === 'delivered', JSON.stringify(res))
  out = await toolOutcome('approve replay-case')
  step('agent proceeded after the replay', !REFUSED.test(out) && /exit_code|output/.test(out), JSON.stringify(out.slice(0, 160)))

  // ---- 5. app killed mid-approval -> cold start replays it on a fresh RequestCenter ----------
  await chat.send('approve cold-case')
  ;[card] = await waitFor(() => openOf(app, 'approval').length && openOf(app, 'approval'), 60_000, 'approval card (cold)')
  const coldId = card.id
  const coldSession = card.sessionId
  app.conn.dispose()
  await sleep(1000)
  const waiting = await (async () => {
    const probe = launch()
    await opened(probe)
    return probe
  })()
  app = waiting
  await waitFor(() => app.requests.get(coldId)?.state === 'open', 60_000, 'cold-start replay')
  card = app.requests.get(coldId)
  step('cold start: session.active_list -> activate -> same id replayed', card.replayed === true && card.sessionId === coldSession && card.approval.command.includes('cold-case'), `syncs ${app.syncs}`)
  res = await approveViaGate(app, coldId)
  step('cold-start approval answered', res.ok && res.outcome === 'delivered', JSON.stringify(res))
  out = await toolOutcome('approve cold-case')
  step('agent proceeded after the cold start', !REFUSED.test(out) && /exit_code|output/.test(out), JSON.stringify(out.slice(0, 160)))
  const idleAgain = await waitFor(
    async () => {
      const list = await app.conn.request('session.active_list', {}, 20_000)
      const s = (list?.sessions ?? []).find((x) => x.id === coldSession)
      return s && s.status !== 'waiting' ? s.status : null
    },
    60_000,
    'session leaves waiting'
  ).catch(() => null)
  step('session no longer waiting', !!idleAgain, String(idleAgain))

  // ---- 6. AC-27: an answer to a request that already ended is "expired" ----------------------
  const again = await app.conn.request('request.answer', { id: deniedId, result: { choice: 'once' } }, 15_000)
  step('settled request: request.answer -> expired', again?.status === 'expired', JSON.stringify(again))
  step('no cards left open', app.requests.all().filter((x) => x.state !== 'superseded').length === 0, JSON.stringify(app.requests.all().map((x) => [x.kind, x.state])))

  app.conn.dispose()
} catch (e) {
  step('harness', false, e?.stack ?? String(e))
}
console.log(failed ? `APPROVALS E2E FAILED (${failed} of ${passed + failed})` : `APPROVALS E2E PASSED (${passed} checks)`)
process.exit(failed ? 1 : 0)
