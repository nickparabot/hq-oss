/**
 * @jest-environment node
 *
 * SIGNOFF-UPSTREAM: a green bin/ci must not report failure because the branch was pushed with
 * `git push origin HEAD` instead of `git push -u origin HEAD`. gh signoff's is_clean() resolves
 * `@{push}` and fails hard when there is none; scripts/signoff-upstream.sh sets the upstream first.
 * Real git repos here (bare origin + a clone), no network and no gh:
 *   - branch with no upstream   -> script pushes -u, exit 0, @{push} resolves
 *   - --check on that branch    -> exit 1, nothing pushed
 *   - branch already tracking   -> exit 0, no second push
 *   - push.default=current      -> @{push} already resolves (gh signoff is happy), no push
 *   - push.default=nothing      -> no destination to invent, exit 1, manual fallback
 *   - detached HEAD             -> exit 1, message names the manual fallback
 *   - push impossible           -> exit 1, message names the manual fallback
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.resolve(__dirname, 'signoff-upstream.sh')

let dir: string
let origin: string
let work: string

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
  return r.stdout.trim()
}

function run(cwd: string, ...args: string[]) {
  const r = spawnSync(SCRIPT, args, { cwd, encoding: 'utf8', env: { ...process.env } })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

function ref(cwd: string, spec: string): string {
  const r = spawnSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', spec], {
    cwd,
    encoding: 'utf8'
  })
  return r.status === 0 ? r.stdout.trim() : ''
}

/** The ref gh signoff itself resolves (gh-signoff is_clean()). */
const pushDestOf = (cwd: string) => ref(cwd, '@{push}')
const upstreamOf = (cwd: string) => ref(cwd, '@{u}')

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-signoff-upstream-'))
  origin = path.join(dir, 'origin.git')
  work = path.join(dir, 'work')
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  git(dir, 'clone', '--quiet', origin, work)
  git(work, 'config', 'user.email', 'ci@example.test')
  git(work, 'config', 'user.name', 'CI Test')
  git(work, 'config', 'commit.gpgsign', 'false')
  // Deterministic reproduction: a plain `git push origin HEAD` must not create an upstream, whatever
  // the host's `push.autoSetupRemote` says.
  git(work, 'config', 'push.autoSetupRemote', 'false')
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n')
  git(work, 'add', 'a.txt')
  git(work, 'commit', '--quiet', '-m', 'first')
  git(work, 'push', '--quiet', '-u', 'origin', 'main')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** The PR #52 shape: the commit is on origin, but the branch records no upstream. */
function pushedWithoutUpstream(branch: string) {
  git(work, 'switch', '--quiet', '-c', branch)
  fs.writeFileSync(path.join(work, 'b.txt'), `content for ${branch}\n`)
  git(work, 'add', 'b.txt')
  git(work, 'commit', '--quiet', '-m', `commit on ${branch}`)
  git(work, 'push', '--quiet', 'origin', 'HEAD')
  expect(upstreamOf(work)).toBe('')
  expect(pushDestOf(work)).toBe('')
}

describe('scripts/signoff-upstream.sh', () => {
  it('sets the upstream when a pushed branch has none (the PR #52 case)', () => {
    pushedWithoutUpstream('feat/no-upstream')

    const r = run(work)
    expect(r.code).toBe(0)
    expect(r.out).toContain('setting an upstream')
    // Both refs resolve now; @{push} is the one gh signoff needs.
    expect(upstreamOf(work)).toBe('origin/feat/no-upstream')
    expect(pushDestOf(work)).toBe('origin/feat/no-upstream')
    // Green run, nothing new to push: the remote head is our head, so gh signoff sees no unpushed
    // commits either.
    expect(git(work, 'rev-parse', 'HEAD')).toBe(git(work, 'rev-parse', 'origin/feat/no-upstream'))
  })

  it('--check reports the missing upstream without pushing', () => {
    pushedWithoutUpstream('feat/dry')

    const r = run(work, '--check')
    expect(r.code).toBe(1)
    expect(r.out).toContain('resolves no push destination')
    expect(upstreamOf(work)).toBe('')
    // The remote branch exists only because the caller pushed it; --check added nothing.
    const heads = git(work, 'ls-remote', '--heads', 'origin')
    expect(heads).toContain('refs/heads/feat/dry')
    expect(heads.split('\n')).toHaveLength(2) // main + feat/dry, no extra ref from the script
  })

  it('is a no-op when the upstream is already set', () => {
    git(work, 'switch', '--quiet', '-c', 'feat/tracked')
    git(work, 'push', '--quiet', '-u', 'origin', 'HEAD')
    const r = run(work)
    expect(r.code).toBe(0)
    expect(r.out).toContain('push destination ok: origin/feat/tracked')
  })

  it('does not push when @{push} resolves without an upstream (push.default=current)', () => {
    // gh signoff is already happy in this shape: it checks @{push}, not @{u}. The script must not
    // turn that into a push — or into a failure when the remote is unreachable.
    pushedWithoutUpstream('feat/current-pd')
    git(work, 'config', 'push.default', 'current')
    expect(upstreamOf(work)).toBe('')
    expect(pushDestOf(work)).toBe('origin/feat/current-pd')
    const before = git(work, 'rev-parse', 'origin/feat/current-pd')

    const r = run(work)
    expect(r.code).toBe(0)
    expect(r.out).toContain('push destination ok: origin/feat/current-pd')
    expect(r.out).not.toContain('setting an upstream')
    // Nothing was pushed and no upstream was invented behind gh signoff's back.
    expect(git(work, 'rev-parse', 'origin/feat/current-pd')).toBe(before)
    expect(upstreamOf(work)).toBe('')
  })

  it('fails with the manual fallback when push.default refuses to name a destination', () => {
    pushedWithoutUpstream('feat/nothing-pd')
    git(work, 'config', 'push.default', 'nothing')
    const r = run(work)
    expect(r.code).toBe(1)
    expect(r.out).toContain('git push -u origin HEAD && gh signoff')
  })

  it('fails with the manual fallback on a detached HEAD', () => {
    git(work, 'checkout', '--quiet', '--detach')
    const r = run(work)
    expect(r.code).toBe(1)
    expect(r.out).toContain('detached')
    expect(r.out).toContain('git push -u origin HEAD && gh signoff')
  })

  it('fails with the manual fallback when the push is refused', () => {
    git(work, 'switch', '--quiet', '-c', 'feat/no-remote')
    git(work, 'remote', 'set-url', 'origin', path.join(dir, 'does-not-exist.git'))
    const r = run(work)
    expect(r.code).toBe(1)
    expect(r.out).toContain('push failed')
    expect(r.out).toContain('git push -u origin HEAD && gh signoff')
  })
})
