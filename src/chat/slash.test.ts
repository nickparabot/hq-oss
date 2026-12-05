/**
 * @jest-environment node
 */
import { readFileSync } from 'fs'
import { join } from 'path'

import {
  EMPTY_CATALOG,
  catalogEntries,
  filterEntries,
  isSlash,
  parseCatalog,
  passHighRiskGate,
  runSlash,
  sendSlash,
  slashPolicy,
  splitCommand,
  type Autonomy,
  type HighRisk,
  type SlashFlow,
  type SlashRpc
} from './slash'

describe('slash catalog (AC-20f)', () => {
  const raw = {
    pairs: [
      ['/model', 'Switch model'],
      ['/compress', 'Compress context'],
      ['/voice', 'Voice mode'],
      ['/model', 'duplicate'],
      ['', 'empty'],
      'junk',
      ['/usage', 'Show usage']
    ],
    commands: { voice: { desktop: 'composer-voice' }, '/compress': { desktop: 'advanced' } },
    skills: { 'deploy-app': {}, model: {} }
  }

  it('filters phone-irrelevant dispositions, dedupes and appends skills', () => {
    const e = catalogEntries(raw)
    expect(e.map((x) => `${x.kind}:${x.name}`)).toEqual(['command:model', 'command:compress', 'command:usage', 'skill:deploy-app'])
    expect(e[1].disposition).toBe('advanced')
  })

  it('handles garbage', () => {
    expect(catalogEntries(null)).toEqual([])
    expect(catalogEntries({ pairs: 'x' })).toEqual([])
  })

  it('filters prefix first, then substring/description, with a limit', () => {
    const e = catalogEntries(raw)
    expect(filterEntries(e, '/').map((x) => x.name)).toEqual(['model', 'compress', 'usage', 'deploy-app'])
    expect(filterEntries(e, '/us').map((x) => x.name)).toEqual(['usage'])
    expect(filterEntries(e, '/de').map((x) => x.name)).toEqual(['deploy-app', 'model'])
    expect(filterEntries(e, '/context').map((x) => x.name)).toEqual(['compress'])
    expect(filterEntries(e, '/', 2)).toHaveLength(2)
    expect(filterEntries(e, '/model gpt').map((x) => x.name)).toEqual(['model'])
  })

  it('isSlash / splitCommand', () => {
    expect(isSlash('/model')).toBe(true)
    expect(isSlash('  /x')).toBe(true)
    expect(isSlash('/ nope')).toBe(false)
    expect(isSlash('a/b')).toBe(false)
    expect(splitCommand('/model  gpt-5 --x')).toEqual({ name: 'model', arg: 'gpt-5 --x' })
    expect(splitCommand('/usage')).toEqual({ name: 'usage', arg: '' })
  })
})

/** A catalog shaped like hermes commands.catalog (tui_gateway/methods_tools.py _Catalog). */
const RAW = {
  pairs: [
    ['/usage', 'Show usage'],
    ['/title', 'Set a title'],
    ['/queue', 'Queue a prompt'],
    ['/yolo', 'Toggle YOLO mode'],
    ['/approvals', 'Show or set the approval mode'],
    ['/debug', 'Upload debug report'],
    ['/secret-hidden', 'hidden one'],
    ['/x', 'x'],
    ['/m', 'm'],
    ['/odd', 'odd']
  ],
  canon: { '/usage': '/usage', '/q': '/queue', '/yolo': '/yolo' },
  commands: {
    '/secret-hidden': { desktop: 'hidden' },
    '/approve': { desktop: 'messaging' },
    '/model': { desktop: 'hidden' },
    '/config': { desktop: null }
  },
  skills: { 'deploy-app': {}, yolo: {}, config: {}, approve: {} }
}
const CATALOG = parseCatalog(RAW)
const SAFE: Autonomy = { yolo: false, approvalMode: 'manual' }

function rpc(handlers: Record<string, (params: Record<string, unknown>) => unknown>): SlashRpc & { calls: [string, Record<string, unknown>][] } {
  const calls: [string, Record<string, unknown>][] = []
  return {
    calls,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = handlers[method]
      if (!h) throw new Error(`no ${method}`)
      return h(params) as T
    }
  }
}

const opts = (over: Partial<Parameters<typeof runSlash>[4]> = {}) => ({ catalog: CATALOG, autonomy: SAFE, ...over })

describe('parseCatalog: the dispatch allowlist is what the backend offers', () => {
  it('takes pairs and their aliases, never hidden commands, and adds /approve when the backend knows it', () => {
    expect([...CATALOG.commands.keys()].sort()).toEqual(['approvals', 'approve', 'debug', 'm', 'odd', 'q', 'queue', 'title', 'usage', 'x', 'yolo'])
    expect(CATALOG.commands.get('q')).toBe('queue')
  })

  it('drops skills that collide with ANY command name, allowed or not', () => {
    expect([...CATALOG.skills]).toEqual(['deploy-app'])
  })

  it('garbage gives an empty allowlist', () => {
    expect(parseCatalog(null).commands.size).toBe(0)
    expect(parseCatalog({ pairs: 'x', canon: 3, commands: [], skills: null }).commands.size).toBe(0)
  })
})

describe('slashPolicy (Security A3 B-1, VP ruling R-A3-1)', () => {
  it('refuses unknown, hidden and typo commands', () => {
    for (const t of ['/config', '/reload', '/secret-hidden', '/model gpt-5', '/yolp', '/nope now']) {
      expect(slashPolicy(t, CATALOG, SAFE, 'work')).toMatchObject({ ok: false })
    }
  })

  it('refuses everything when the catalog could not be loaded', () => {
    expect(slashPolicy('/usage', EMPTY_CATALOG, SAFE, '')).toMatchObject({ ok: false })
  })

  it('refuses multi-line / control-character input (one command per send)', () => {
    expect(slashPolicy('/title a\n/yolo', CATALOG, SAFE, '')).toEqual({ ok: false, reason: 'A slash command must be a single line.' })
    expect(slashPolicy('/title a\u2028b', CATALOG, SAFE, '')).toMatchObject({ ok: false })
  })

  it('lets ordinary catalog commands, aliases and skills through without the gate', () => {
    expect(slashPolicy('/usage', CATALOG, SAFE, '')).toEqual({ ok: true, kind: 'command', name: 'usage', canonical: 'usage', arg: '' })
    expect(slashPolicy('/Q later', CATALOG, SAFE, '')).toMatchObject({ ok: true, canonical: 'queue', arg: 'later' })
    expect(slashPolicy('/debug', CATALOG, SAFE, '')).toMatchObject({ ok: true })
    expect(slashPolicy('/deploy-app now', CATALOG, SAFE, '')).toMatchObject({ ok: true, kind: 'skill' })
  })

  it('marks /yolo, /approvals off|smart and /approve as high risk, with the exact effect and scope', () => {
    const yolo = slashPolicy('/yolo', CATALOG, SAFE, 'work')
    expect(yolo).toMatchObject({ ok: true, highRisk: { effect: '/yolo: this session runs every command without asking, until you turn it off.' } })
    const off = slashPolicy('/approvals off', CATALOG, SAFE, 'work')
    expect(off).toMatchObject({ ok: true, highRisk: { effect: '/approvals off: EVERY session on profile "work" runs without asking, until you turn it back on.' } })
    expect(slashPolicy('/approvals SMART', CATALOG, SAFE, '')).toMatchObject({ ok: true, highRisk: { action: 'approvals:smart' } })
    expect(slashPolicy('/approve always', CATALOG, SAFE, '')).toMatchObject({ ok: true, highRisk: { action: 'approve:always' } })
    expect(slashPolicy('/approve', CATALOG, SAFE, '')).toMatchObject({ ok: true, highRisk: { action: 'approve:once' } })
  })

  it('making things safer never needs the gate', () => {
    for (const t of ['/approvals', '/approvals manual', '/yolo off']) {
      const v = slashPolicy(t, CATALOG, SAFE, '')
      expect(v.ok && v.highRisk).toBeFalsy()
    }
    // /yolo while autonomy is on turns it off.
    const v = slashPolicy('/yolo', CATALOG, { yolo: true, approvalMode: 'manual' }, '')
    expect(v.ok && v.highRisk).toBeFalsy()
    expect(slashPolicy('/yolo maybe', CATALOG, SAFE, '')).toMatchObject({ ok: false })
  })
})

describe('runSlash', () => {
  it('uses slash.exec output and passes profile + session', async () => {
    const r = rpc({ 'slash.exec': () => ({ output: 'Usage: 10%', warning: 'stale' }) })
    await expect(runSlash(r, 'sid', 'work', '/usage', opts())).resolves.toEqual({ kind: 'output', text: 'warning: stale\nUsage: 10%' })
    expect(r.calls).toEqual([['slash.exec', { profile: 'work', session_id: 'sid', command: 'usage' }]])
  })

  it('maps dispatch directives (send / prefill / alias)', async () => {
    await expect(runSlash(rpc({ 'slash.exec': () => ({ type: 'send', message: 'do the thing' }) }), 's', '', '/x', opts())).resolves.toEqual({ kind: 'send', text: 'do the thing' })
    await expect(runSlash(rpc({ 'slash.exec': () => ({ type: 'prefill', message: 'draft' }) }), 's', '', '/x', opts())).resolves.toEqual({ kind: 'prefill', text: 'draft' })
    await expect(runSlash(rpc({ 'slash.exec': () => ({ type: 'alias', target: '/model' }) }), 's', '', '/m', opts())).resolves.toEqual({ kind: 'prefill', text: '/model ' })
  })

  it('sends skills straight to command.dispatch (never slash.exec, which could run a same-named command)', async () => {
    const r = rpc({ 'command.dispatch': () => ({ type: 'skill', message: 'Load skill deploy' }) })
    await expect(runSlash(r, 's', '', '/deploy-app now', opts())).resolves.toEqual({ kind: 'send', text: 'Load skill deploy' })
    expect(r.calls).toEqual([['command.dispatch', { session_id: 's', name: 'deploy-app', arg: 'now' }]])
  })

  it('falls back to command.dispatch when slash.exec fails, and reports the slash.exec error', async () => {
    const r = rpc({
      'slash.exec': () => {
        throw new Error('title too long')
      },
      'command.dispatch': () => {
        throw new Error('not a quick/plugin/skill command')
      }
    })
    await expect(runSlash(r, 's', '', '/title nope', opts())).resolves.toEqual({ kind: 'error', text: '/title failed: title too long' })
  })

  it('never throws on an unexpected dispatch reply', async () => {
    const r = rpc({
      'slash.exec': () => {
        throw new Error('x')
      },
      'command.dispatch': () => ({})
    })
    await expect(runSlash(r, 's', '', '/odd', opts())).resolves.toEqual({ kind: 'error', text: '/odd: unexpected reply' })
  })

  it('refused commands never reach the wire: /config, /reload, hidden, unknown, typos', async () => {
    for (const t of ['/config', '/reload', '/secret-hidden', '/model gpt', '/yolp', '/whatever x']) {
      const r = rpc({})
      const out = await runSlash(r, 's', 'p', t, opts())
      expect(out.kind).toBe('error')
      expect(r.calls).toEqual([])
    }
  })

  it('high-risk commands without confirmed never reach the wire', async () => {
    for (const t of ['/yolo', '/yolo on', '/approvals off', '/approvals smart', '/approve always']) {
      const r = rpc({})
      await expect(runSlash(r, 's', 'p', t, opts())).resolves.toMatchObject({ kind: 'error' })
      expect(r.calls).toEqual([])
    }
  })

  it('confirmed /yolo sets an explicit value via config.set (never the toggle) and reports the state', async () => {
    const r = rpc({ 'config.set': () => ({ key: 'yolo', value: '1' }) })
    await expect(runSlash(r, 's', 'p', '/yolo', opts({ confirmed: true }))).resolves.toMatchObject({ kind: 'output', autonomy: { sessionYolo: true } })
    expect(r.calls).toEqual([['config.set', { profile: 'p', session_id: 's', key: 'yolo', value: 'on' }]])
  })

  it('/yolo off needs no confirmation', async () => {
    const r = rpc({ 'config.set': () => ({ key: 'yolo', value: '0' }) })
    await expect(runSlash(r, 's', '', '/yolo off', opts())).resolves.toMatchObject({ kind: 'output', autonomy: { sessionYolo: false } })
    expect(r.calls[0][1]).toMatchObject({ key: 'yolo', value: 'off' })
  })

  it('/approvals reports the mode the backend says it saved', async () => {
    const r = rpc({ 'slash.exec': () => ({ output: 'Approval mode: off (persistent profile setting).' }) })
    await expect(runSlash(r, 's', '', '/approvals off', opts({ confirmed: true }))).resolves.toMatchObject({ autonomy: { approvalMode: 'off' } })
    expect(r.calls).toEqual([['slash.exec', { session_id: 's', command: 'approvals off' }]])
  })
})

describe('sendSlash: the composer path with the high-risk gate', () => {
  function flow(r: SlashRpc, over: Partial<SlashFlow> = {}) {
    const steps: string[] = []
    const f: SlashFlow = {
      rpc: r,
      profile: 'work',
      catalog: async () => CATALOG,
      autonomy: () => SAFE,
      sessionId: async () => {
        steps.push('session')
        return 'sid'
      },
      hasApprovalKey: true,
      holdToConfirm: async (risk: HighRisk) => {
        steps.push(`hold:${risk.action}`)
        return true
      },
      biometric: async (risk: HighRisk) => {
        steps.push(`bio:${risk.action}`)
      },
      ...over
    }
    return { f, steps }
  }

  it('/yolo and /approvals off reach the wire only after hold-to-confirm AND the biometric', async () => {
    const r = rpc({
      'config.set': () => {
        expect(steps).toEqual(['hold:yolo:on', 'bio:yolo:on', 'session'])
        return { value: '1' }
      },
      'slash.exec': () => ({ output: 'Approval mode: off (persistent profile setting).' })
    })
    const { f, steps } = flow(r)
    await expect(sendSlash('/yolo', f)).resolves.toMatchObject({ kind: 'output', autonomy: { sessionYolo: true } })
    expect(r.calls.map((c) => c[0])).toEqual(['config.set'])

    const second = flow(r)
    await expect(sendSlash('/approvals off', second.f)).resolves.toMatchObject({ autonomy: { approvalMode: 'off' } })
    expect(second.steps).toEqual(['hold:approvals:off', 'bio:approvals:off', 'session'])
    expect(r.calls.map((c) => c[0])).toEqual(['config.set', 'slash.exec'])
  })

  it('Cancel on the confirm sheet sends nothing and skips the biometric', async () => {
    const r = rpc({})
    const bio = jest.fn()
    const { f, steps } = flow(r, { holdToConfirm: async () => false, biometric: bio })
    await expect(sendSlash('/approvals off', f)).resolves.toEqual({ kind: 'cancelled' })
    expect(bio).not.toHaveBeenCalled()
    expect(steps).toEqual([])
    expect(r.calls).toEqual([])
  })

  it('a cancelled or failed biometric sends nothing (no PIN fallback)', async () => {
    const r = rpc({})
    const { f } = flow(r, {
      biometric: async () => {
        throw new Error('cancelled')
      }
    })
    await expect(sendSlash('/yolo', f)).resolves.toEqual({ kind: 'cancelled' })
    await expect(sendSlash('/approve always', f)).resolves.toEqual({ kind: 'cancelled' })
    expect(r.calls).toEqual([])
  })

  it('without an approval key the high-risk command is refused, nothing asked, nothing sent', async () => {
    const r = rpc({})
    const hold = jest.fn()
    const { f } = flow(r, { hasApprovalKey: false, holdToConfirm: hold })
    await expect(sendSlash('/yolo', f)).resolves.toMatchObject({ kind: 'error' })
    expect(hold).not.toHaveBeenCalled()
    expect(r.calls).toEqual([])
  })

  it('unknown and hidden commands never reach rpc.request, not even session.create', async () => {
    for (const t of ['/config', '/reload', '/secret-hidden', '/model x', '/nonsense']) {
      const r = rpc({})
      const { f, steps } = flow(r)
      await expect(sendSlash(t, f)).resolves.toMatchObject({ kind: 'error' })
      expect(r.calls).toEqual([])
      expect(steps).toEqual([])
    }
  })

  it('ordinary commands go straight through without the gate', async () => {
    const r = rpc({ 'slash.exec': () => ({ output: 'ok' }) })
    const hold = jest.fn()
    const { f } = flow(r, { holdToConfirm: hold })
    await expect(sendSlash('/usage', f)).resolves.toEqual({ kind: 'output', text: 'ok' })
    expect(hold).not.toHaveBeenCalled()
  })
})

describe('Security A3 F-1: Python whitespace can never slip a high-risk command past the gate', () => {
  const PY_SPACE = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'python-isspace.json'), 'utf8')) as { isspace: number[] }).isspace
  const HIGH_RISK = ['/approvals off', '/approvals smart', '/yolo', '/yolo on', '/approve', '/approve always', '/approve session']

  /** Every way to put `ws` into a high-risk command: before/after the slash, between, at the end. */
  function variants(ws: string): string[] {
    const out: string[] = []
    for (const cmd of HIGH_RISK) {
      const [name, ...rest] = cmd.split(' ')
      const arg = rest.join(' ')
      out.push(`${ws}${cmd}`, `/${ws}${cmd.slice(1)}`, `${cmd}${ws}`, `${cmd}${ws}${ws}`, `${ws}${cmd}${ws}`)
      if (arg) out.push(`${name}${ws}${arg}`, `${name} ${ws}${arg}`, `${name}${ws} ${arg}`)
      else out.push(`${name}${ws}`)
    }
    return out
  }

  it('the reported bypass: "/approvals off" + U+0085 is refused, not ungated', () => {
    const v = slashPolicy('/approvals off\u0085', CATALOG, SAFE, 'work')
    expect(v.ok).toBe(false)
    expect(slashPolicy('/approvals off\u001c', CATALOG, SAFE, 'work').ok).toBe(false)
    expect(slashPolicy('/approvals\u0085off', CATALOG, SAFE, 'work').ok).toBe(false)
    expect(slashPolicy('/approvals of\u200bf', CATALOG, SAFE, 'work').ok).toBe(false)
  })

  it('an /approvals argument the phone does not recognise is refused, not assumed safe', () => {
    expect(slashPolicy('/approvals ofF!', CATALOG, SAFE, '')).toMatchObject({ ok: false })
    expect(slashPolicy('/approvals o\u0301ff', CATALOG, SAFE, '')).toMatchObject({ ok: false })
  })

  it('every Python whitespace codepoint, anywhere: slashPolicy refuses or gates, never passes ungated', () => {
    for (const cp of PY_SPACE) {
      for (const t of variants(String.fromCodePoint(cp))) {
        const v = slashPolicy(t, CATALOG, SAFE, 'work')
        if (v.ok) expect({ t, highRisk: !!v.highRisk }).toEqual({ t, highRisk: true })
      }
    }
  })

  it('every Python whitespace codepoint, anywhere: runSlash without confirmation never calls rpc.request', async () => {
    for (const cp of PY_SPACE) {
      for (const t of variants(String.fromCodePoint(cp))) {
        const r = rpc({})
        await expect(runSlash(r, 's', 'p', t, opts())).resolves.toMatchObject({ kind: 'error' })
        expect({ t, calls: r.calls }).toEqual({ t, calls: [] })
      }
    }
  })

  it('every Python whitespace codepoint, anywhere: sendSlash reaches rpc.request only after hold AND biometric', async () => {
    for (const cp of PY_SPACE) {
      for (const t of variants(String.fromCodePoint(cp))) {
        const steps: string[] = []
        const r = rpc({
          'config.set': () => {
            steps.push('wire')
            return { value: '1' }
          },
          'slash.exec': () => {
            steps.push('wire')
            return { output: 'ok' }
          }
        })
        await sendSlash(t, {
          rpc: r,
          profile: 'work',
          catalog: async () => CATALOG,
          autonomy: () => SAFE,
          sessionId: async () => 'sid',
          hasApprovalKey: true,
          holdToConfirm: async () => {
            steps.push('hold')
            return true
          },
          biometric: async () => {
            steps.push('bio')
          }
        })
        if (r.calls.length) expect({ t, steps }).toEqual({ t, steps: ['hold', 'bio', 'wire'] })
        else expect({ t, steps: steps.filter((s) => s === 'wire') }).toEqual({ t, steps: [] })
      }
    }
  })

  it('what goes on the wire is the classified command, Python-split', async () => {
    const r = rpc({ 'slash.exec': () => ({ output: 'Approval mode: off (persistent profile setting).' }) })
    await runSlash(r, 's', '', ' /approvals \t off \t', opts({ confirmed: true }))
    expect(r.calls).toEqual([['slash.exec', { session_id: 's', command: 'approvals off' }]])
  })

  it('isSlash sees a slash command behind Python-only whitespace, so it takes the slash path', () => {
    expect(isSlash('\u0085/approvals off')).toBe(true)
    expect(isSlash('\u001f/yolo')).toBe(true)
    expect(splitCommand('/approvals\u0085off\u0085')).toEqual({ name: 'approvals', arg: 'off' })
  })
})

describe('passHighRiskGate', () => {
  const risk: HighRisk = { title: 't', effect: 'e', action: 'a' }
  it('confirmed only when the hold and the biometric both succeed', async () => {
    await expect(passHighRiskGate(risk, { hasApprovalKey: true, holdToConfirm: async () => true, biometric: async () => undefined })).resolves.toBe('confirmed')
    await expect(passHighRiskGate(risk, { hasApprovalKey: true, holdToConfirm: async () => false, biometric: async () => undefined })).resolves.toBe('cancelled')
    await expect(
      passHighRiskGate(risk, {
        hasApprovalKey: true,
        holdToConfirm: async () => true,
        biometric: async () => {
          throw new Error('lockout')
        }
      })
    ).resolves.toBe('cancelled')
    await expect(passHighRiskGate(risk, { hasApprovalKey: false, holdToConfirm: async () => true, biometric: async () => undefined })).resolves.toBe('no-key')
  })
})
