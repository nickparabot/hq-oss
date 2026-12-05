import { HERMES_PACKAGE, licenceEntries } from './index'

describe('open-source licences (AC-61, L-4)', () => {
  it('pins the Hermes entry first with the full Nous MIT notice', () => {
    const first = licenceEntries[0]
    expect(first?.key.startsWith(`${HERMES_PACKAGE}@`)).toBe(true)
    expect(first?.license).toBe('MIT')
    expect(first?.text).toContain('Copyright (c) 2025 Nous Research')
    expect(first?.text).toContain('Permission is hereby granted, free of charge')
    expect(first?.text).toContain('THE SOFTWARE IS PROVIDED "AS IS"')
  })

  it('lists the core runtime packages, each with licence text', () => {
    const names = new Set(licenceEntries.map((e) => e.key.replace(/@[^@]+$/, '')))
    for (const name of ['react', 'react-native', 'expo', 'expo-router']) {
      expect(names.has(name)).toBe(true)
    }
    for (const entry of licenceEntries) {
      expect(entry.text.length).toBeGreaterThan(0)
    }
  })

  it('has no copyleft or unlicensed entries', () => {
    for (const entry of licenceEntries) {
      expect(entry.license).not.toMatch(/^(A|L)?GPL|UNLICENSED|UNKNOWN/i)
    }
  })
})
