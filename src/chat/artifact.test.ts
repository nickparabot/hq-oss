/**
 * @jest-environment node
 */
/**
 * Chat artifacts v1 (src/chat/artifact.ts): the block's limits, its text rendering, and the golden
 * fixture the box side (connector/tests/test_chart.py) is held to. The same file is read by both
 * suites, so the app and the connector can never disagree about what an old client shows.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  ARTIFACT_TOOL,
  barLabel,
  chartFallback,
  chartFromToolArgs,
  chartMax,
  clean,
  formatValue,
  LIMITS,
  parseChartArtifact,
  parseChartSpec,
  quantize,
  type ChartArtifact
} from './artifact'

interface Golden {
  rendered: { name: string; spec: Record<string, unknown>; fallback: string }[]
  refused: Record<string, unknown>[]
}

const GOLDEN: Golden = JSON.parse(readFileSync(join(__dirname, 'fixtures/chart-golden.json'), 'utf8'))

const spec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  title: 'Tester feedback',
  x: ['Speed', 'Reliability'],
  series: [{ label: 'Matters most', values: [62, 38] }],
  ...over
})

const artifactOf = (raw: Record<string, unknown>): ChartArtifact => {
  const a = parseChartArtifact({ v: 1, kind: 'chart', spec: raw })
  if (!a) throw new Error('expected a chart')
  return a
}

describe('chart golden fixture (app side)', () => {
  it('renders every case exactly as the fixture says', () => {
    expect(GOLDEN.rendered.length).toBeGreaterThanOrEqual(3)
    for (const c of GOLDEN.rendered) {
      const parsed = parseChartSpec(c.spec)
      expect(parsed).not.toBeNull()
      expect(chartFallback(artifactOf(c.spec))).toBe(c.fallback)
    }
  })

  it('refuses every spec the fixture says the box refuses', () => {
    for (const raw of GOLDEN.refused) expect(parseChartSpec(raw)).toBeNull()
  })

  it('round-trips the film shape: 80 respondents, three attributes, percentages', () => {
    const a = artifactOf({
      title: 'Tester feedback',
      subtitle: '80 respondents, 3 attributes',
      unit: '%',
      yLabel: '% of respondents',
      x: ['Speed', 'Reliability', 'Support'],
      series: [{ label: 'Matters most', values: [62, 24, 14] }],
      annotations: [{ x: 0, text: 'Speed is the top answer' }]
    })
    expect(a.spec.series[0].values).toEqual([62, 24, 14])
    expect(chartMax(a)).toBe(62)
    expect(barLabel(a, 0)).toBe('Matters most 62%')
    expect(chartFallback(a).split('\n')).toHaveLength(3)
  })
})

describe('the spec limits', () => {
  it('cleans one line: controls, bidi overrides, zero-width and runs of space go', () => {
    expect(clean('  a\u0000b\u202Ec\u200bd\n\te  ', 40)).toBe('abcd e')
    expect(clean('x'.repeat(200), LIMITS.title)).toHaveLength(LIMITS.title)
    expect(clean(42, 10)).toBe('')
  })

  it('formats values the same way the box does (half up, no trailing zeros)', () => {
    expect([62, 62.5, 0.25, 0, 1_000_000].map(formatValue)).toEqual(['62', '62.5', '0.3', '0', '1000000'])
    expect(quantize(0.25)).toBe(0.3)
    expect(quantize(12.34)).toBe(12.3)
  })

  it('refuses the whole spec when one part does not fit', () => {
    expect(parseChartSpec(spec({ title: '   ' }))).toBeNull()
    expect(parseChartSpec(spec({ x: [] }))).toBeNull()
    expect(parseChartSpec(spec({ series: [] }))).toBeNull()
    expect(parseChartSpec(spec({ series: [{ label: 's', values: [1] }] }))).toBeNull()
    expect(parseChartSpec(spec({ series: [{ label: 's', values: [1, -2] }] }))).toBeNull()
    expect(parseChartSpec(spec({ series: [{ label: 's', values: [1, Number.NaN] }] }))).toBeNull()
    expect(parseChartSpec(spec({ annotations: [{ x: 2, text: 'out of range' }] }))).toBeNull()
    expect(parseChartSpec(spec({ annotations: [{ x: 0, text: '' }] }))).toBeNull()
    expect(parseChartSpec(null)).toBeNull()
    expect(parseChartSpec([])).toBeNull()
  })

  it('caps rather than refuses a long string (a title that runs over is cut, not dropped)', () => {
    const a = artifactOf(spec({ title: 'T'.repeat(300) }))
    expect(a.spec.title).toHaveLength(LIMITS.title)
  })

  it('only knows version 1 of kind chart', () => {
    expect(parseChartArtifact({ v: 2, kind: 'chart', spec: spec() })).toBeNull()
    expect(parseChartArtifact({ v: 1, kind: 'table', spec: spec() })).toBeNull()
    expect(parseChartArtifact({ v: 1, kind: 'chart', spec: spec() })).not.toBeNull()
  })
})

describe('chartFromToolArgs (the block the hq_chart call carries)', () => {
  it('takes the tool arguments as the spec', () => {
    const a = chartFromToolArgs(spec())
    expect(a?.kind).toBe('chart')
    expect(a?.spec.x).toEqual(['Speed', 'Reliability'])
  })

  it('takes a nested block too, so an emitter can send the block as-is', () => {
    const a = chartFromToolArgs({ spec: spec() })
    expect(a?.spec.title).toBe('Tester feedback')
  })

  it('is null for anything else (the chat then shows the ordinary tool row)', () => {
    expect(chartFromToolArgs(undefined)).toBeNull()
    expect(chartFromToolArgs({})).toBeNull()
    expect(chartFromToolArgs({ title: 'x' })).toBeNull()
    expect(ARTIFACT_TOOL).toBe('hq_chart')
  })
})
