// Chat e2e harness: the APP's own chat stack (src/chat: BackendConnection over the vendored
// gateway client, ChatSession, transcript reducer, api.ts) against a real `hermes dashboard` whose
// model is a loopback OpenAI stub (connector/tests/stub_llm.py). Run by
// connector/tests/test_chat_e2e.py; never by hand against a live box.
//
//   node --import ./hook.mjs chat.mjs <config.json>
//
// config: { base, host, origin, code, llm, cli: [argv prefix for `hermes`], cwd, env }
// Prints one PASS/FAIL line per check; exit 0 only if all passed.
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const src = new URL('../../../src/', import.meta.url)
const { parseManualCode } = await import(new URL('pairing/protocol.ts', src))
const { preparePairing, redeemPairing } = await import(new URL('pairing/flow.ts', src))
const { DeviceClient, waitForActivation } = await import(new URL('backends/client.ts', src))
const { createSoftDeviceKey } = await import(new URL('testing/soft-device-key.ts', src))
// The gateway client straight from the vendored source (src/hermes/index.ts only adds the pin).
const { JsonRpcGatewayClient } = await import(new URL('hermes/shared/src/json-rpc-gateway.ts', src))
const { BackendConnection } = await import(new URL('chat/connection.ts', src))
const { ChatSession } = await import(new URL('chat/session.ts', src))
const { RequestCenter } = await import(new URL('chat/requests.ts', src))
const { listProfiles, listSessions } = await import(new URL('chat/api.ts', src))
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
    http.get(url, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
    }).on('error', reject)
  })
}

function cli(...args) {
  const r = spawnSync(cfg.cli[0], [...cfg.cli.slice(1), ...args], { cwd: cfg.cwd, env: cfg.env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Resolve when pred(session.current) is true (checked on every change), else reject. */
function until(session, pred, ms, what) {
  return new Promise((resolve, reject) => {
    if (pred(session.current)) return resolve(session.current)
    const t = setTimeout(() => {
      off()
      const c = session.current
      const dump = c.transcript.items.slice(-6).map((i) => `${i.kind}${i.end ? `/${i.end}` : ''}${i.streaming ? '/streaming' : ''}${i.status ? `/${i.status}` : ''}:${JSON.stringify((i.text ?? i.name ?? '').slice(0, 80))}`)
      reject(new Error(`${what}: timeout after ${ms} ms; running=${c.transcript.running} queue=${c.queue.length} status=${JSON.stringify(c.transcript.status)}\n  ${dump.join('\n  ')}`))
    }, ms)
    const off = session.subscribe(() => {
      if (pred(session.current)) {
        clearTimeout(t)
        off()
        resolve(session.current)
      }
    })
  })
}

const items = (v, kind) => v.transcript.items.filter((i) => i.kind === kind)
const lastAssistant = (v) => items(v, 'assistant').at(-1)
const idle = (v) => !v.transcript.running && !v.queue.length && items(v, 'assistant').length > 0 && !lastAssistant(v).streaming

async function userTextsSeenByModel() {
  const reqs = await getJson(cfg.llm.replace(/\/v1$/, '') + '/_requests')
  return reqs.filter((r) => r.tools).map((r) => r.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))))
}

try {
  // ---- pair one phone (manual code) and confirm it -------------------------------------------
  const keys = createSoftDeviceKey()
  const input = parseManualCode(cfg.origin, cfg.code)
  const deps = { keys, fetch: fetchShim, store: { put: async () => {} } }
  const prepared = await preparePairing(input, 'chat e2e', deps, { title: 'Pair this phone' })
  const { record } = await redeemPairing(input, prepared, deps)
  const r = cli('hq', 'devices', 'confirm', record.deviceId)
  step('phone paired + confirmed', r.code === 0, record.deviceId)
  const client = new DeviceClient(record, { keys, fetch: fetchShim })
  step('activation poll', (await waitForActivation(client, { intervalMs: 300, timeoutMs: 20_000 })) === 'active')

  // ---- the app's BackendConnection over a real socket -----------------------------------------
  let liveSocket = null
  let sockets = 0
  const conn = new BackendConnection({
    client,
    createSocket: (_url, protocols) => {
      sockets += 1
      liveSocket = new WebSocket(`ws://${base.host}/api/ws`, protocols, { headers: { Host: cfg.host }, origin: `https://${cfg.host}` })
      return liveSocket
    },
    createGateway: (o) => new JsonRpcGatewayClient(o),
    wsProtocols: DeviceClient.wsProtocols
  })
  const requests = new RequestCenter()
  conn.onRequest(requests.handle)
  const states = []
  conn.onStatus((s) => states.push(s.state))
  const transport = {
    request: (m, p, t) => conn.request(m, p, t),
    onAny: (h) => conn.onAny(h),
    onReady: (h) => conn.onReady(h),
    sessionReplayBarrier: (sid) => conn.gateway.sessionReplayBarrier(sid)
  }
  const deltas = new Map()
  conn.onAny((e) => {
    if (e.type === 'message.delta') deltas.set(e.session_id, (deltas.get(e.session_id) ?? 0) + 1)
  })
  const opened = new Promise((resolve) => {
    const off = conn.onReady(() => {
      off()
      resolve()
    })
  })
  conn.start()
  await Promise.race([opened, sleep(30_000)])
  step('connection open via ws-ticket (gateway.ready)', conn.isOpen, `readyMs ${conn.current.readyMs}`)

  const profiles = await listProfiles(conn)
  step('profiles.list has the default profile', profiles.some((p) => p.isDefault), profiles.map((p) => p.name).join(','))
  const profile = ''

  // ---- 1. create on first send, stream the reply ----------------------------------------------
  let createdId = null
  const chat = new ChatSession(transport, { profile, onCreated: (id) => (createdId = id) })
  const sent = await chat.send('hello there')
  step('send: session.create + prompt.submit', sent && !!chat.current.liveId && !!createdId, `stored ${createdId}`)
  let v = await until(chat, (x) => idle(x) && /stub reply/.test(lastAssistant(x).text), 60_000, 'first reply')
  step('streamed reply lands complete', lastAssistant(v).end === 'complete' && lastAssistant(v).text.includes('hello there'), JSON.stringify(lastAssistant(v).text))
  step('reply arrived as message.delta stream', (deltas.get(chat.current.liveId) ?? 0) >= 2, `${deltas.get(chat.current.liveId)} deltas`)
  step('user item marked sent', items(v, 'user').every((u) => !u.sending))

  // ---- 2. tool call card ----------------------------------------------------------------------
  await chat.send('tool please')
  v = await until(chat, (x) => idle(x) && items(x, 'tool').length > 0 && lastAssistant(x).text.includes('tool please'), 60_000, 'tool turn')
  const tool = items(v, 'tool').at(-1)
  step('tool card: skills_list ran and finished', tool?.name === 'skills_list' && tool.status === 'done', `${tool?.name} ${tool?.status} "${tool?.summary}"`)

  // ---- 3. steer a running turn, then Stop -> Stopped ------------------------------------------
  await chat.send('slow first')
  await until(chat, (x) => x.transcript.running && /tick 2 /.test(lastAssistant(x)?.text ?? ''), 30_000, 'slow turn streaming')
  const outcome = await chat.steer('steer: be brief')
  step('steer accepted while running', outcome === 'steered' || outcome === 'queued', outcome)
  step('steer shown in transcript', items(chat.current, 'user').some((u) => u.steer && u.text === 'steer: be brief'))
  await chat.interrupt()
  v = await until(chat, (x) => !x.transcript.running && lastAssistant(x).end === 'interrupted', 30_000, 'interrupt')
  step('Stop -> turn ends interrupted (Stopped)', lastAssistant(v).end === 'interrupted' && !/tick 39/.test(lastAssistant(v).text), JSON.stringify(lastAssistant(v).text.slice(-40)))

  // ---- 4. client queue drains as the next turn ------------------------------------------------
  await sleep(500)
  await chat.send('slow second')
  await until(chat, (x) => x.transcript.running && /tick 1 /.test(lastAssistant(x)?.text ?? ''), 30_000, 'second slow turn')
  chat.enqueue('queued one')
  step('enqueue while running holds it client-side', chat.current.queue.length === 1 && chat.current.queue[0].text === 'queued one')
  v = await until(chat, (x) => idle(x) && lastAssistant(x).text.includes('queued one'), 60_000, 'queue drain')
  const users = items(v, 'user').map((u) => u.text)
  step('queue drained after the turn, in order', v.queue.length === 0 && users.indexOf('queued one') > users.indexOf('slow second'), users.join(' | '))
  const seen = await userTextsSeenByModel()
  step('model saw the queued message as its own turn', seen.some((turn) => turn.at(-1)?.split('\n')[0] === 'queued one'))
  step('model saw the steer text', seen.some((turn) => turn.some((t) => t.includes('steer: be brief'))) || outcome === 'queued', outcome)

  // ---- 5. reconnect replay: drop the socket mid-stream ----------------------------------------
  const socketsBefore = sockets
  await chat.send('slow third')
  await until(chat, (x) => x.transcript.running && /tick 3 /.test(lastAssistant(x)?.text ?? ''), 30_000, 'third slow turn')
  liveSocket.terminate()
  await sleep(1500)
  v = await until(chat, (x) => !x.transcript.running && /tick 39/.test(lastAssistant(x)?.text ?? ''), 60_000, 'replayed turn')
  const full = Array.from({ length: 40 }, (_, i) => `tick ${i} `).join('')
  step('socket dropped mid-turn, reconnected', sockets > socketsBefore && conn.isOpen && states.includes('reconnecting'), `sockets ${sockets}`)
  step('replay: no lost or duplicated deltas', lastAssistant(v).text === full && lastAssistant(v).end === 'complete', `${lastAssistant(v).text.length}/${full.length} chars`)

  // ---- 6. title, branch, archive --------------------------------------------------------------
  const ren = await chat.rename('E2E renamed chat')
  step('rename', ren.ok && chat.current.transcript.title === 'E2E renamed chat', JSON.stringify(ren))
  const other = new ChatSession(transport, { profile })
  await other.send('second chat')
  await until(other, (x) => idle(x), 60_000, 'second chat reply')
  const clash = await other.rename('E2E renamed chat')
  step('rename conflict -> friendly text', !clash.ok && clash.message === 'A session with this title already exists', JSON.stringify(clash))
  const branchId = await chat.branch()
  let list = await listSessions(conn, profile)
  const branchRow = list.find((s) => s.id === branchId)
  step('branch -> "<title> (branch)"', !!branchId && branchId !== chat.current.storedId && branchRow?.title === 'E2E renamed chat (branch)', branchRow?.title)
  step('session.list shows the chat', list.some((s) => s.id === chat.current.storedId && s.title === 'E2E renamed chat'), `${list.length} rows`)
  await other.setArchived(true)
  list = await listSessions(conn, profile)
  step('archive hides it from session.list', !list.some((s) => s.id === other.current.storedId), `${list.length} rows`)
  await other.setArchived(false)
  list = await listSessions(conn, profile)
  step('unarchive brings it back', list.some((s) => s.id === other.current.storedId))

  // ---- 7. resume from the stored id (a fresh screen) ------------------------------------------
  const reopened = new ChatSession(transport, { profile, storedId: chat.current.storedId })
  await reopened.open()
  v = reopened.current
  const resumedTexts = v.transcript.items.map((i) => `${i.kind}:${JSON.stringify((i.text ?? i.name ?? '').slice(0, 40))}`)
  step('resume restores the transcript', !v.loadError && items(v, 'user').some((u) => u.text === 'queued one') && items(v, 'assistant').some((a) => a.text.trim() === full.trim()), v.loadError || resumedTexts.join(' '))
  step('no held requests leaked', requests.all().length === 0)

  conn.dispose()
  step('dispose closes the socket', liveSocket.readyState >= 2)
} catch (e) {
  step('harness', false, e?.stack ?? String(e))
}
console.log(failed ? `CHAT E2E FAILED (${failed} of ${passed + failed})` : `CHAT E2E PASSED (${passed} checks)`)
process.exit(failed ? 1 : 0)
