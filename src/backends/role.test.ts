import { canActOn, canAnswerClarify, canDecide, canSend, decidesText, isViewer, roleFromCapabilities, roleOf } from './role'

describe('roles in the app (spec 3.1, AC-90)', () => {
  it('a CLI-paired device (no role) keeps full operator scope', () => {
    expect(roleOf({})).toBe('operator')
    expect(roleOf(null)).toBe('operator')
    expect([canDecide({}), canSend({}), canAnswerClarify({})]).toEqual([true, true, true])
  })

  it.each([
    ['owner', true, true, true],
    ['staff', false, true, true],
    ['viewer', false, false, false]
  ] as const)('%s: decide=%s clarify=%s send=%s', (role, decide, clarify, send) => {
    const r = { role }
    expect(canDecide(r)).toBe(decide)
    expect(canAnswerClarify(r)).toBe(clarify)
    expect(canSend(r)).toBe(send)
    expect(isViewer(r)).toBe(role === 'viewer')
  })

  it('canActOn: staff answers clarify only; viewers nothing; owners everything', () => {
    expect(canActOn({ role: 'staff' }, 'clarify', 'T0')).toBe(true)
    expect(canActOn({ role: 'staff' }, 'approval', 'T1')).toBe(false)
    expect(canActOn({ role: 'staff' }, 'sudo', 'RO')).toBe(false)
    expect(canActOn({ role: 'staff' }, 'kanban')).toBe(false)
    expect(canActOn({ role: 'viewer' }, 'clarify', 'T0')).toBe(false)
    for (const k of ['approval', 'clarify', 'sudo', 'secret', 'kanban']) expect(canActOn({ role: 'owner' }, k)).toBe(true)
  })

  it('reads capabilities.auth.role, ignoring anything unknown', () => {
    expect(roleFromCapabilities({ auth: { role: 'viewer' } })).toBe('viewer')
    expect(roleFromCapabilities({ auth: { role: 'operator' } })).toBeNull()
    expect(roleFromCapabilities({})).toBeNull()
  })

  it('names the business in "decides this"', () => {
    expect(decidesText({ business: "Ayanda's Mobile Salon" })).toBe("The owner of Ayanda's Mobile Salon decides this.")
    expect(decidesText({})).toBe('The owner decides this.')
  })
})
