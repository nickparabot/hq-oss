/**
 * Chat artifacts, v1: one block type, `chart`.
 *
 * The connector's `hq_chart` tool carries the block. Its arguments are the chart spec, and its
 * result text is exactly the text rendering `chartFallback` computes below, so a client that does
 * not know the block still shows the numbers (docs/protocol/chat-artifacts.md). That is why the
 * fallback is computed here and on the box from the same rules: `src/chat/fixtures/chart-golden.json`
 * pins both implementations to the same strings.
 *
 * Nothing here executes or fetches anything (SR-25): a spec is data. Every string is stripped of
 * control and format characters and capped before it can reach a renderer, and a spec that does not
 * fit the limits is refused whole (the app then shows the tool row, never a half-chart).
 *
 * Pure: no React, no I/O. The Node e2e harness runs this file as-is.
 */

/** The block's wire shape, as documented in docs/protocol/chat-artifacts.md. */
export const CHART_VERSION = 1
export const ARTIFACT_TOOL = 'hq_chart'

/** True for a tool whose call is itself a typed block (v1: the chart). */
export function isArtifactTool(name: string): boolean {
  return name === ARTIFACT_TOOL
}

export interface ChartSeries {
  label: string
  /** One value per x label, same order, same length. */
  values: number[]
}

export interface ChartAnnotation {
  /** Index into `x`. */
  x: number
  text: string
}

export interface ChartSpec {
  title: string
  /** The one line under the title ("80 respondents, 3 attributes"). */
  subtitle?: string
  /** Appended to every value in the text rendering and the tooltip ("%"). */
  unit?: string
  /** What the bars measure, shown above the plot ("% of respondents"). */
  yLabel?: string
  x: string[]
  series: ChartSeries[]
  annotations?: ChartAnnotation[]
}

export interface ChartArtifact {
  v: typeof CHART_VERSION
  kind: 'chart'
  spec: ChartSpec
}

/**
 * Caps, mirrored in connector/hq/hq_connector/chart.py. A phone-width chart holds this much; more
 * than this is a table, not a chart, and the tool tells the agent so.
 */
export const LIMITS = {
  title: 120,
  subtitle: 160,
  unit: 8,
  yLabel: 60,
  xLabels: 12,
  xLabel: 24,
  series: 4,
  seriesLabel: 40,
  points: 12,
  value: 1_000_000,
  annotations: 2,
  annotationText: 80
} as const

/**
 * C0/C1 controls (tab, newline and their friends aside: those collapse to a space), bidi overrides,
 * zero-width joiners, line/paragraph separators, BOM.
 */
const UNSAFE = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g

/** One line of plain text: control and format characters gone, whitespace collapsed, capped. */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(UNSAFE, '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * One decimal, rounded half up on both sides (Python's round() is banker's rounding, so the box
 * does the same arithmetic, not `round()`): two implementations, one output.
 */
export function quantize(value: number): number {
  return Math.floor(value * 10 + 0.5) / 10
}

/** "62", "62.5", "0.3": no trailing zeros, no exponent, no locale. */
export function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(quantize(value))
}

function number(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > LIMITS.value) return null
  return quantize(value)
}

function stringList(value: unknown, max: number, label: number): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return null
  const out: string[] = []
  for (const v of value) {
    const s = clean(v, label)
    if (!s) return null
    out.push(s)
  }
  return out
}

function seriesList(value: unknown, count: number): ChartSeries[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.series) return null
  const out: ChartSeries[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const s = raw as Record<string, unknown>
    const label = clean(s.label, LIMITS.seriesLabel)
    if (!Array.isArray(s.values) || s.values.length !== count) return null
    const values: number[] = []
    for (const v of s.values) {
      const n = number(v)
      if (n === null) return null
      values.push(n)
    }
    out.push({ label, values })
  }
  return out
}

function annotationList(value: unknown, count: number): ChartAnnotation[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > LIMITS.annotations) return null
  const out: ChartAnnotation[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const a = raw as Record<string, unknown>
    const text = clean(a.text, LIMITS.annotationText)
    const at = typeof a.x === 'number' && Number.isInteger(a.x) && a.x >= 0 && a.x < count ? a.x : null
    if (!text || at === null) return null
    out.push({ x: at, text })
  }
  return out
}

/**
 * The spec, validated and cleaned, or null when it does not fit (any refusal is the whole spec:
 * half a chart is worse than the text). `x` and `series` are required; every series has exactly
 * one value per x label.
 */
export function parseChartSpec(raw: unknown): ChartSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const title = clean(r.title, LIMITS.title)
  if (!title) return null
  const x = stringList(r.x, LIMITS.xLabels, LIMITS.xLabel)
  if (!x) return null
  const series = seriesList(r.series, x.length)
  if (!series) return null
  const annotations = annotationList(r.annotations, x.length)
  if (!annotations) return null
  const spec: ChartSpec = { title, x, series }
  const subtitle = clean(r.subtitle, LIMITS.subtitle)
  if (subtitle) spec.subtitle = subtitle
  const unit = clean(r.unit, LIMITS.unit)
  if (unit) spec.unit = unit
  const yLabel = clean(r.yLabel, LIMITS.yLabel)
  if (yLabel) spec.yLabel = yLabel
  if (annotations.length) spec.annotations = annotations
  return spec
}

/** A whole `artifact` block: `{v, kind: "chart", spec}`. Unknown versions and kinds are null. */
export function parseChartArtifact(raw: unknown): ChartArtifact | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.v !== CHART_VERSION || r.kind !== 'chart') return null
  const spec = parseChartSpec(r.spec)
  return spec ? { v: CHART_VERSION, kind: 'chart', spec } : null
}

/**
 * The block a `hq_chart` tool call carries. The tool's arguments ARE the spec (flat), and a nested
 * `spec` is accepted too, so a future emitter can send the block as-is.
 */
export function chartFromToolArgs(args: Record<string, unknown> | undefined | null): ChartArtifact | null {
  if (!args || typeof args !== 'object') return null
  const nested = (args as Record<string, unknown>).spec
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) return parseChartArtifact({ v: CHART_VERSION, kind: 'chart', spec: nested })
  return parseChartArtifact({ v: CHART_VERSION, kind: 'chart', spec: args })
}

/**
 * The text rendering of a chart — the block's fallback, the tool's own result on the box, and the
 * "numbers" panel behind one tap in the app. Rules (pinned by the golden fixture):
 *
 *   line 1   title, or "title — subtitle"
 *   per series  "label: X 1% · Y 2%" (the label prefix only when the series has one)
 *   per note    "Note: text"
 */
export function chartFallback(artifact: ChartArtifact): string {
  const { spec } = artifact
  const unit = spec.unit ?? ''
  const lines = [spec.subtitle ? `${spec.title} — ${spec.subtitle}` : spec.title]
  for (const s of spec.series) {
    const pairs = s.values.map((v, i) => `${spec.x[i]} ${formatValue(v)}${unit}`).join(' · ')
    lines.push(s.label ? `${s.label}: ${pairs}` : pairs)
  }
  for (const n of spec.annotations ?? []) lines.push(`Note: ${n.text}`)
  return lines.join('\n')
}

/** The largest value on the chart, for the bars' scale. 1 when everything is zero (no divide by 0). */
export function chartMax(artifact: ChartArtifact): number {
  let max = 0
  for (const s of artifact.spec.series) for (const v of s.values) if (v > max) max = v
  return max > 0 ? max : 1
}

/** "Speed 62%, Reliability 24%": one category across its series, for a bar's accessible name. */
export function barLabel(artifact: ChartArtifact, index: number): string {
  const { spec } = artifact
  const unit = spec.unit ?? ''
  return spec.series
    .map((s) => (s.label ? `${s.label} ${formatValue(s.values[index])}${unit}` : `${formatValue(s.values[index])}${unit}`))
    .join(', ')
}
