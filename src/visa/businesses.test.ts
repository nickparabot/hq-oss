import { parseBusinesses, parseOrgDescription, roleFor, holdBusiness, peekBusiness, clearBusiness } from './businesses'

describe('business list (AC-87)', () => {
  it('parses only exact hq:v1 origin descriptions', () => {
    expect(parseOrgDescription('hq:v1 origin=https://ayandas-salon.hq.ourco.example')).toEqual({ origin: 'https://ayandas-salon.hq.ourco.example', host: 'ayandas-salon.hq.ourco.example' })
    for (const bad of [
      'hq:v1 origin=http://a.example.com',
      'hq:v1 origin=https://a.example.com/',
      'hq:v1 origin=https://a.example.com:8443',
      'hq:v1 origin=https://A.example.com',
      'hq:v1 origin=https://user@a.example.com',
      ' hq:v1 origin=https://a.example.com',
      'hq:v1 origin=https://a.example.com extra',
      'hq:v2 origin=https://a.example.com',
      'hq:v1 origin=https://localhost',
      'Dura customers',
      '',
      null,
      42
    ]) {
      expect(parseOrgDescription(bad)).toBeNull()
    }
  })

  it('takes the role from organization_roles for that org only', () => {
    expect(roleFor('o1', ['o1:hq-owner'])).toBe('owner')
    expect(roleFor('o1', ['o2:hq-owner', 'o1:hq-viewer'])).toBe('viewer')
    expect(roleFor('o1', ['o1:hq-viewer', 'o1:hq-staff'])).toBe('staff')
    expect(roleFor('o1', ['o1:dura-admin'])).toBeNull()
    expect(roleFor('o1', ['o11:hq-owner'])).toBeNull()
  })

  it('builds sorted rows, drops unparsable orgs and counts them', () => {
    const list = parseBusinesses(
      {
        organization_data: [
          { id: 'orgB', name: "Zed's Garage", description: 'hq:v1 origin=https://zed.hq.ourco.example' },
          { id: 'orgA', name: "Ayanda's Mobile Salon", description: 'hq:v1 origin=https://hq-test.ourco.example' },
          { id: 'orgC', name: 'Dura', description: 'Dura riders' },
          { id: 'bad id!', name: 'X', description: 'hq:v1 origin=https://x.example.com' },
          { id: 'orgD', name: '  ', description: 'hq:v1 origin=https://d.example.com' },
          { id: 'orgA', name: 'dup', description: 'hq:v1 origin=https://dup.example.com' }
        ]
      },
      ['orgA:hq-owner', 'orgB:hq-viewer']
    )
    expect(list.businesses.map((b) => [b.orgId, b.name, b.origin, b.role])).toEqual([
      ['orgA', "Ayanda's Mobile Salon", 'https://hq-test.ourco.example', 'owner'],
      ['orgB', "Zed's Garage", 'https://zed.hq.ourco.example', 'viewer']
    ])
    expect(list.unparsable).toBe(3)
  })

  it('treats a missing organization_data as no businesses', () => {
    expect(parseBusinesses({ sub: 'u' }, [])).toEqual({ businesses: [], unparsable: 0 })
  })

  it('hands the chosen business over in memory by org id', () => {
    const b = { orgId: 'orgA', name: 'A', origin: 'https://a.example.com', host: 'a.example.com', role: 'owner' as const }
    holdBusiness(b)
    expect(peekBusiness('orgB')).toBeUndefined()
    expect(peekBusiness('orgA')).toBe(b)
    clearBusiness()
    expect(peekBusiness('orgA')).toBeUndefined()
  })
})
