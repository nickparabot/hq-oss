/**
 * @jest-environment node
 *
 * CI-LOCK: one bin/ci per host. Two `bin/ci --lock-only` dry runs against a private lock file:
 * the second waits (and says who it waits for), gives up after HQ_CI_LOCK_TIMEOUT, and gets the
 * lock as soon as the holder exits, including when the holder is killed by a signal.
 * Also: connector/bin/test uses a fresh pytest run dir every time (HQ_TEST_DRY=1 prints it).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '..')
const CI = path.join(ROOT, 'bin/ci')

let dir: string
let lock: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-ci-lock-'))
  lock = path.join(dir, 'hq-ci.lock')
})

type Run = { child: ChildProcess; out: () => string; done: Promise<number | null> }
const live: Run[] = []

afterEach(async () => {
  // SIGTERM, not SIGKILL: bin/ci's trap then stops its own step, so nothing keeps our pipes open.
  for (const r of live.splice(0)) {
    if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGTERM')
    await r.done
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

function lockOnly(env: Record<string, string>): Run {
  const child = spawn(CI, ['--lock-only'], {
    cwd: ROOT,
    env: { ...process.env, HQ_CI_LOCK: lock, HQ_CI_LOCK_POLL: '1', ...env }
  })
  let buf = ''
  child.stdout?.on('data', (d) => (buf += String(d)))
  child.stderr?.on('data', (d) => (buf += String(d)))
  const done = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  const run = { child, out: () => buf, done }
  live.push(run)
  return run
}

async function until(pred: () => boolean, ms = 10000): Promise<void> {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe('bin/ci host lock', () => {
  it('the second run waits for the first, names its pid, then gets the lock', async () => {
    const a = lockOnly({ HQ_CI_LOCK_HOLD: '3' })
    await until(() => a.out().includes('host CI lock acquired'))
    const b = lockOnly({ HQ_CI_LOCK_TIMEOUT: '30' })
    await until(() => b.out().includes('waiting for another bin/ci'))
    expect(b.out()).toContain(`waiting for another bin/ci (pid ${a.child.pid}:`)
    expect(b.out()).not.toContain('host CI lock acquired')

    expect(await a.done).toBe(0)
    expect(await b.done).toBe(0)
    expect(b.out()).toContain('host CI lock acquired')
    const aReleased = a.out().indexOf('lock-only: releasing')
    expect(aReleased).toBeGreaterThan(-1)
  }, 20000)

  it('gives up after HQ_CI_LOCK_TIMEOUT with a clear message', async () => {
    const a = lockOnly({ HQ_CI_LOCK_HOLD: '8' })
    await until(() => a.out().includes('host CI lock acquired'))
    const b = lockOnly({ HQ_CI_LOCK_TIMEOUT: '2' })
    expect(await b.done).toBe(1)
    expect(b.out()).toMatch(/gave up after 2s waiting for the host CI lock/)
    expect(b.out()).not.toContain('host CI lock acquired')
  }, 20000)

  it('releases the lock when the holder is killed by a signal, and stops its step', async () => {
    // A hold value unique to this run (e.g. 120.391204712), so the pgrep below only matches the
    // holder's own step, never an unrelated `sleep 120` elsewhere on the host.
    const hold = `120.${process.pid}${Math.floor(Math.random() * 1e5)}`
    const a = lockOnly({ HQ_CI_LOCK_HOLD: hold })
    await until(() => a.out().includes('host CI lock acquired'))
    const b = lockOnly({ HQ_CI_LOCK_TIMEOUT: '30' })
    await until(() => b.out().includes('waiting for another bin/ci'))
    const t0 = Date.now()
    a.child.kill('SIGTERM')
    expect(await a.done).not.toBe(0)
    expect(await b.done).toBe(0)
    expect(Date.now() - t0).toBeLessThan(5000)
    // The holder's `sleep <hold>` step must not survive it.
    const ps = spawnSync('pgrep', ['-f', `^sleep ${hold.replace('.', '\\.')}$`], { encoding: 'utf8' })
    expect(ps.stdout.trim()).toBe('')
  }, 20000)

  it('rejects unknown arguments before touching the lock', () => {
    const r = spawnSync(CI, ['--nope'], { cwd: ROOT, env: { ...process.env, HQ_CI_LOCK: lock }, encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(fs.existsSync(lock)).toBe(false)
  })
})

describe('connector/bin/test run dir', () => {
  it('is a fresh directory per run under HQ_TEST_ROOT, never the shared run/', () => {
    // Not under os.tmpdir(): agent TMPDIRs live under ~/.hermes, which the runner refuses.
    const cache = path.join(os.homedir(), '.cache')
    fs.mkdirSync(cache, { recursive: true })
    const root = fs.mkdtempSync(path.join(cache, 'hq-ci-lock-test-'))
    const run = () =>
      spawnSync(path.join(ROOT, 'connector/bin/test'), [], {
        cwd: ROOT,
        env: { ...process.env, HQ_TEST_ROOT: root, HQ_TEST_DRY: '1' },
        encoding: 'utf8'
      })
    const dirs = [run(), run()].map((r) => {
      expect(r.stderr).toBe('')
      expect(r.status).toBe(0)
      const m = /^run dir: (.+)$/m.exec(r.stdout)
      expect(m).not.toBeNull()
      return (m as RegExpExecArray)[1]
    })
    try {
      expect(dirs[0]).not.toBe(dirs[1])
      for (const d of dirs) {
        expect(path.dirname(d)).toBe(root)
        expect(path.basename(d)).toMatch(/^run\.[A-Za-z0-9]{6,}$/)
        expect(fs.statSync(d).isDirectory()).toBe(true)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
