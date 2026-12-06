/**
 * ChartCard (src/ui/chart.tsx): the typed block's renderer. Theme-aware, phone width, one tap for a
 * bar's numbers and one for the whole text rendering — and never an empty card: a refused spec
 * shows the numbers, a running one already draws.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import { chartFallback, parseChartArtifact, type ChartArtifact } from '../chat/artifact'
import type { ArtifactItem } from '../chat/transcript'
import { PLOT_H, barHeight, chartGeometry, drawnLabels, estimateLabelWidth, labelPlacement, ChartCard, SERIES_TONES } from './chart'
import { colors, ThemeScope } from './theme'

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m)
  return (x + 0.05) / (y + 0.05)
}

const SPEC = {
  title: 'Tester feedback',
  subtitle: '80 respondents, 3 attributes',
  unit: '%',
  yLabel: '% of respondents',
  x: ['Speed', 'Reliability', 'Support'],
  series: [{ label: 'Matters most', values: [62, 24, 14] }],
  annotations: [{ x: 0, text: 'Speed is the top answer' }]
}

const artifact: ChartArtifact = parseChartArtifact({ v: 1, kind: 'chart', spec: SPEC })!
const TEXT = chartFallback(artifact)

const item = (over: Partial<ArtifactItem> = {}): ArtifactItem => ({ kind: 'artifact', id: 't1', artifact, status: 'done', ...over })

const show = (over: Partial<ArtifactItem> = {}, onCopy?: (text: string) => void, scheme: 'light' | 'dark' = 'light') =>
  render(
    <ThemeScope scheme={scheme}>
      <ChartCard item={item(over)} onCopy={onCopy} />
    </ThemeScope>
  )

describe('ChartCard', () => {
  it('draws the title, the sample, the scale and every bar', async () => {
    await show()
    expect(screen.getByText('Tester feedback')).toBeTruthy()
    expect(screen.getByText('80 respondents, 3 attributes')).toBeTruthy()
    expect(screen.getByText('% of respondents')).toBeTruthy()
    expect(screen.getByText('62%')).toBeTruthy() // the scale's top tick
    for (const [i, label] of SPEC.x.entries()) {
      expect(screen.getByText(label)).toBeTruthy()
      expect(screen.getByTestId(`chart-bar-${i}`)).toBeTruthy()
    }
    expect(screen.getByText('Speed is the top answer')).toBeTruthy()
  })

  it('names each bar for a screen reader and shows its numbers on a tap', async () => {
    await show()
    expect(screen.getByLabelText('Speed, Matters most 62%')).toBeTruthy()
    expect(screen.queryByTestId('chart-tooltip')).toBeNull()
    await fireEvent.press(screen.getByTestId('chart-bar-1'))
    expect(screen.getByTestId('chart-tooltip')).toHaveTextContent('Reliability — Matters most 24%')
    await fireEvent.press(screen.getByTestId('chart-bar-1'))
    expect(screen.queryByTestId('chart-tooltip')).toBeNull()
  })

  it('keeps the numbers one tap away, and copies the block’s own text', async () => {
    const onCopy = jest.fn()
    await show({}, onCopy)
    expect(screen.queryByTestId('chart-numbers')).toBeNull()
    await fireEvent.press(screen.getByTestId('chart-numbers-toggle'))
    expect(screen.getByTestId('chart-numbers')).toHaveTextContent(TEXT)
    await fireEvent.press(screen.getByLabelText('Copy chart numbers'))
    expect(onCopy).toHaveBeenCalledWith(TEXT)
    await fireEvent.press(screen.getByTestId('chart-numbers-toggle'))
    expect(screen.queryByTestId('chart-numbers')).toBeNull()
  })

  it('shows the text, not bars, when the box refused the spec', async () => {
    await show({ status: 'error' })
    expect(screen.queryByTestId('chart-bar-0')).toBeNull()
    expect(screen.queryByTestId('chart-numbers-toggle')).toBeNull()
    expect(screen.getByTestId('chart-numbers')).toHaveTextContent(TEXT)
  })

  it('uses the connector’s own rendering when it has one', async () => {
    await show({ fallback: 'Tester feedback\nSpeed 62%' })
    await fireEvent.press(screen.getByTestId('chart-numbers-toggle'))
    expect(screen.getByTestId('chart-numbers')).toHaveTextContent('Tester feedback\nSpeed 62%')
  })

  it('draws a grouped chart with a legend, and holds up at the widest spec the block allows', async () => {
    const wide = parseChartArtifact({
      v: 1,
      kind: 'chart',
      spec: {
        title: 'Wide',
        x: Array.from({ length: 12 }, (_, i) => `C${i}`),
        series: [0, 1, 2, 3].map((s) => ({ label: `S${s}`, values: Array.from({ length: 12 }, (_, i) => i + s) }))
      }
    })!
    await render(
      <ThemeScope scheme="dark">
        <ChartCard item={{ kind: 'artifact', id: 'w', artifact: wide, status: 'done' }} />
      </ThemeScope>
    )
    // 12 categories on a 328 dp card: 27 dp per column would be a 24 dp tap target and a "C…"
    // label, so the plot keeps 48 dp columns (and scrolls) and draws every second label.
    await fireEvent(screen.getByTestId('chart-plot'), 'layout', { nativeEvent: { layout: { width: 328, height: 200 } } })
    expect(screen.getAllByTestId(/^chart-bar-/)).toHaveLength(12)
    expect(screen.getByTestId('chart-bar-0')).toHaveStyle({ width: 48 })
    // Short labels fit a 48 dp column, so all twelve are drawn in the full column width.
    expect(screen.getByText('C0')).toHaveStyle({ width: 48 })
    expect(screen.getByText('C1')).toBeTruthy()
    expect(screen.getByText('C10')).toBeTruthy()
    expect(screen.getByText('S3')).toBeTruthy()
    expect(screen.getByLabelText('C1, S0 1, S1 2, S2 3, S3 4')).toBeTruthy()
  })

  it('sizes the 12-category label boxes from the longest label and never overlaps two', async () => {
    const long = parseChartArtifact({
      v: 1,
      kind: 'chart',
      spec: {
        title: 'Long labels',
        x: Array.from({ length: 12 }, (_, i) => `Category number ${i}`),
        series: [{ label: 'S0', values: Array.from({ length: 12 }, (_, i) => i + 1) }]
      }
    })!
    await render(
      <ThemeScope scheme="light">
        <ChartCard item={{ kind: 'artifact', id: 'l', artifact: long, status: 'done' }} />
      </ThemeScope>
    )
    await fireEvent(screen.getByTestId('chart-plot'), 'layout', { nativeEvent: { layout: { width: 328, height: 200 } } })
    // "Category number 1" measures 124 px on the rendered card (clientWidth 96 vs scrollWidth 124
    // at the old fixed stride), so the box must be at least that wide.
    await fireEvent(screen.getByTestId('chart-label-measure', { includeHiddenElements: true }), 'layout', { nativeEvent: { layout: { width: 124, height: 18 } } })
    const boxes = screen.getAllByTestId(/^chart-xlabel-/).map((box) => {
      const style = StyleSheet.flatten(box.props.style) as { left: number; width: number; textAlign: string }
      return { ...style, i: Number(box.props.testID.replace('chart-xlabel-', '')) }
    })
    expect(boxes.length).toBeGreaterThan(1)
    expect(boxes.length).toBeLessThan(12) // thinned: nine labels would not fit
    for (const box of boxes) expect(box.width).toBeGreaterThanOrEqual(124)
    for (let i = 1; i < boxes.length; i++) expect(boxes[i].left).toBeGreaterThanOrEqual(boxes[i - 1].left + boxes[i - 1].width - 0.5)
    // The first box is pinned to the left edge, so its text must be left-aligned: centred in a
    // clamped box it named a bar one column to its right.
    expect(boxes[0]).toMatchObject({ left: 0, textAlign: 'left' })
    // Every other drawn label is centred exactly on its column.
    for (const box of boxes.slice(1)) {
      expect(box.textAlign).toBe('center')
      expect(box.left + box.width / 2).toBeCloseTo(box.i * 48 + 24, 6)
    }
  })
})

describe('chartGeometry', () => {
  it('keeps 48 dp columns and derives the stride from the longest label at the 24-char limit', () => {
    expect(chartGeometry(328, 12, estimateLabelWidth(24))).toEqual({ colW: 48, contentW: 576, scroll: true, stride: 4, labelW: 192 })
  })

  it('draws every label when the longest one fits its column', () => {
    expect(chartGeometry(328, 12, estimateLabelWidth(3))).toMatchObject({ stride: 1, labelW: 48 })
    expect(chartGeometry(328, 3, estimateLabelWidth(11))).toMatchObject({ scroll: false, stride: 1 })
    expect(chartGeometry(328, 4, estimateLabelWidth(3))).toMatchObject({ scroll: false, stride: 1 })
    expect(chartGeometry(328, 6, estimateLabelWidth(3))).toMatchObject({ scroll: false, stride: 1 })
  })

  it('skips a label whose clamped box would overlap the previous one', () => {
    // At the 24-char limit: label 0 is pinned to the left edge, so label 4 (centred 192 dp later)
    // would overlap it by 72 dp; label 8 clears it.
    expect(drawnLabels(12, 48, 576, 4, 192)).toEqual([0, 8])
    // Short labels: nothing overlaps.
    expect(drawnLabels(12, 48, 576, 1, 48)).toHaveLength(12)
    // Typical 11-char labels: every second one, with the first pinned left.
    expect(drawnLabels(12, 48, 576, 2, 96)).toEqual([0, 4, 6, 8, 10])
  })

  it('keeps a label that exactly abuts the previous box at a fractional column width', () => {
    // 320 dp card, 3 labels: colW = labelW = 248/3, so left(1) is 82.66666666666666 and the
    // previous right edge 82.66666666666667 - the strict `<` dropped Reliability.
    const colW = 248 / 3
    expect(drawnLabels(3, colW, colW * 3, 1, colW)).toEqual([0, 1, 2])
    // A real overlap (150 dp boxes on a 100 dp pitch) is still skipped.
    expect(drawnLabels(3, 100, 300, 1, 150)).toEqual([0, 2])
  })
})

describe('labelPlacement', () => {
  it('centres a box that fits and aligns the text to the edge it is pinned to', () => {
    expect(labelPlacement(4, 48, 576, 96)).toEqual({ left: 168, anchor: 'center' })
    // A box exactly at the edge still fits, so it stays centred.
    expect(labelPlacement(0, 48, 576, 48)).toEqual({ left: 0, anchor: 'center' })
    // First box crosses the left edge: pinned left, text left-aligned.
    expect(labelPlacement(0, 48, 576, 192)).toEqual({ left: 0, anchor: 'left' })
    // Last box crosses the right edge: pinned right, text right-aligned.
    expect(labelPlacement(11, 48, 576, 96)).toEqual({ left: 480, anchor: 'right' })
    // At 320 dp the last of three boxes lands on the right edge only up to float noise
    // (165.33333333333334 vs maxLeft 165.33333333333331): it is centred, not right-aligned.
    const edge = labelPlacement(2, 248 / 3, 248, 248 / 3)
    expect(edge.anchor).toBe('center')
    expect(edge.left).toBeCloseTo(248 - 248 / 3, 6)
  })
})

describe('SERIES_TONES', () => {
  it('gives four distinct tones that each clear 3:1 on the surface in both themes', () => {
    expect(new Set(SERIES_TONES).size).toBe(4)
    for (const scheme of ['light', 'dark'] as const) {
      for (const tone of SERIES_TONES) {
        expect(contrast(colors[scheme][tone], colors[scheme].surface)).toBeGreaterThanOrEqual(3)
      }
    }
  })
})

describe('barHeight', () => {
  it('scales to the plot, keeps a hairline for zero and never exceeds the plot', () => {
    expect(barHeight(0, 100)).toBe(2)
    expect(barHeight(50, 100)).toBe(Math.round(PLOT_H / 2))
    expect(barHeight(100, 100)).toBe(PLOT_H)
    expect(barHeight(Number.NaN, 100)).toBe(2)
  })
})
