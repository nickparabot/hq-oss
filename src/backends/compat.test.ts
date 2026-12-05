/**
 * AC-14 (R9): the app's Hermes range, its parser and the messages it shows. The range must equal
 * the connector's (`plugin.yaml` requires_hermes, `constants.HERMES_RANGE`) and the AC-63 pin.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

import type { Capabilities } from './client'
import { HQ_HERMES_RANGE, checkCompat, describeRange, parseVersion, satisfies } from './compat'

const ROOT = join(__dirname, '..', '..')

describe('parseVersion', () => {
  it.each([
    ['0.23.1', [0, 23, 1]],
    ['v0.23.1', [0, 23, 1]],
    [' 0.23.10 ', [0, 23, 10]],
    ['0.23.1+canary.3', [0, 23, 1]]
  ])('%s', (raw, want) => expect(parseVersion(raw)).toEqual(want))

  it.each(['0.23', '0.23.1-rc1', 'latest', '', '1.2.3.4', 'v', '0.23.x'])('rejects %p', (raw) => expect(parseVersion(raw)).toBeNull())
  it.each([undefined, null, 22, {}])('rejects non-strings (%p)', (raw) => expect(parseVersion(raw)).toBeNull())
})

describe('satisfies', () => {
  it.each(['0.23.4', '0.23.9', '0.23.99', 'v0.23.4', '0.23.4+local'])('%s is in %s', (v) => expect(satisfies(v, HQ_HERMES_RANGE)).toBe(true))
  it.each(['0.23.3', '0.23.2', '0.23.1', '0.23.0', '0.22.9', '0.24.0', '1.0.0', '0.23.1-rc1', 'junk', ''])('%s is out', (v) => expect(satisfies(v)).toBe(false))

  it('handles every operator and a two-part bound', () => {
    expect(satisfies('1.2.3', '==1.2.3')).toBe(true)
    expect(satisfies('1.2.4', '==1.2.3')).toBe(false)
    expect(satisfies('1.2.3', '<=1.2.3')).toBe(true)
    expect(satisfies('1.2.3', '>1.2.3')).toBe(false)
    expect(satisfies('1.3.0', '>1.2')).toBe(true)
  })

  it('fails closed on a clause it cannot read', () => {
    expect(satisfies('0.23.1', '~0.23')).toBe(false)
    expect(satisfies('0.23.1', '>=0.23.1,')).toBe(false)
  })
})

describe('describeRange', () => {
  it('is the "Y–Z" of AC-14', () => expect(describeRange(HQ_HERMES_RANGE)).toBe('0.23.4–0.23.x'))
  it('rolls a major bound back', () => expect(describeRange('>=0.9.1,<1.0')).toBe('0.9.1–0.x'))
  it('shows an unusual range as written', () => expect(describeRange('==0.23.1')).toBe('==0.23.1'))
})

describe('checkCompat', () => {
  const caps = (over: Partial<Capabilities> = {}): Capabilities => ({ hermes: { version: '0.23.4' }, ...over })

  it('in range, contract matches: ok, no warning', () => {
    expect(checkCompat(caps({ contract: { backend: { available: true, match: true, drift: [] } } }))).toEqual({ ok: true, version: '0.23.4', warning: null })
  })

  it('out of range: the AC-14 sentence', () => {
    expect(checkCompat(caps({ hermes: { version: '0.23.0' } }))).toEqual({
      ok: false,
      version: '0.23.0',
      message: 'This backend runs Hermes 0.23.0; HQ needs 0.23.4–0.23.x.'
    })
    expect(checkCompat(caps({ hermes: { version: 'v0.21.0' } }))).toMatchObject({ ok: false, message: expect.stringContaining('runs Hermes 0.21.0;') })
  })

  it('a missing, junk or oversized version blocks without echoing it', () => {
    for (const version of [undefined, 'not-a-version', `0.23.1${'x'.repeat(80)}`]) {
      const c = checkCompat(caps({ hermes: { version } }))
      expect(c).toMatchObject({ ok: false, message: 'This backend runs Hermes an unknown version; HQ needs 0.23.4–0.23.x.' })
    }
    expect(checkCompat({})).toMatchObject({ ok: false })
  })

  it('drift inside the range is a warning, counted', () => {
    const one = checkCompat(caps({ hermes: { version: '0.23.4' }, contract: { backend: { match: false, drift: ['method sessions.list removed'] } } }))
    expect(one).toEqual({
      ok: true,
      version: '0.23.4',
      warning: "This backend's Hermes 0.23.4 differs from the build HQ was tested against (1 gateway change). Some chat features may fail."
    })
    const many = checkCompat(caps({ contract: { backend: { match: false, drift: ['a', 'b', 'c'] } } }))
    expect(many).toMatchObject({ ok: true, warning: expect.stringContaining('(3 gateway changes)') })
    expect(checkCompat(caps({ contract: { backend: { match: false } } }))).toMatchObject({ warning: expect.stringContaining('(0 gateway changes)') })
  })

  it('an unknown contract (null match, unavailable) is not a warning', () => {
    expect(checkCompat(caps({ contract: { backend: { available: false, match: null } } }))).toMatchObject({ ok: true, warning: null })
  })

  it('drift never overrides an out-of-range block', () => {
    expect(checkCompat(caps({ hermes: { version: '0.24.0' }, contract: { backend: { match: false, drift: ['x'] } } }))).toMatchObject({ ok: false })
  })
})

describe('one range everywhere (R9)', () => {
  it("HQ_HERMES_RANGE equals the connector's plugin.yaml requires_hermes", () => {
    const yaml = readFileSync(join(ROOT, 'connector', 'hq', 'plugin.yaml'), 'utf8')
    const m = /^requires_hermes:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(yaml)
    expect(m?.[1]).toBe(HQ_HERMES_RANGE)
  })

  it("equals the connector's constants.HERMES_RANGE", () => {
    const py = readFileSync(join(ROOT, 'connector', 'hq', 'hq_connector', 'constants.py'), 'utf8')
    expect(/^HERMES_RANGE\s*=\s*"([^"]+)"/m.exec(py)?.[1]).toBe(HQ_HERMES_RANGE)
  })

  it('equals the AC-63 app gateway contract pin', () => {
    const pin = JSON.parse(readFileSync(join(ROOT, 'connector', 'hq', 'hq_connector', 'app_contract.json'), 'utf8')) as { hermes_range?: string }
    expect(pin.hermes_range).toBe(HQ_HERMES_RANGE)
  })
})
