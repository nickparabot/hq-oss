/**
 * ChartCard: the one typed block v1 has, drawn natively (SR-25 — no HTML, no WebView, no library).
 *
 *   Tester feedback                                       <- title
 *   80 respondents, 3 attributes                          <- subtitle
 *   % of respondents                                 100% <- what the bars measure, and the scale
 *   ▁▂▃  bars, grouped per category, monochrome            <- the summary
 *   Speed   Reliability   Support                          <- x labels
 *   · Speed is the top answer                              <- annotation (at most two)
 *   [ Show numbers ]                                       <- the numbers, one tap away
 *
 * Progressive disclosure (README §5.6, the card's design gate): the bars are the answer; a tap on a
 * bar names its values, and "Show numbers" opens the block's own text rendering — the same text an
 * app that does not know the block shows, so nothing here is invented on the phone.
 *
 * Bars are plain Views, not SVG: no new native dependency, no gesture layer, and every bar is a
 * labelled control the full plot height and at least 48 dp wide (Android's tap guidance; the plot
 * scrolls sideways rather than squeeze a column below that, so 12 categories still give 48 dp
 * targets). Theme tokens only; no colour beyond the ink tiers (README §5: monochrome chrome,
 * colour only in agents and small status accents), and the four series tones are distinct steps
 * rather than one tone at four opacities.
 *
 * Label boxes are sized from the longest label's real caption width, not a fixed guess: a hidden
 * copy of that label reports its width through onLayout, and every `stride`-th label is drawn in a
 * box at least that wide (so a 24-char label still reads in full instead of every label ellipsing to
 * the same "Category num…"). A label whose box would overlap the one before it is skipped rather
 * than drawn on top of it, and a box pinned to an edge aligns its text to that edge instead of
 * centring it (which would name a bar up to half a label away). A bar's full label is always in its
 * accessibility name and its tooltip.
 */
import { memo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native'

import { barLabel, chartFallback, chartMax, formatValue, type ChartArtifact } from '../chat/artifact'
import type { ArtifactItem } from '../chat/transcript'
import { useThemedStyles, type Theme } from './theme'

/** Plot height in dp: short enough to read with a reply on a 360 dp phone. */
export const PLOT_H = 132

/** One category column is at least this wide (Android's 48 dp tap target); below it the plot scrolls. */
export const MIN_COLUMN = 48

/** The x labels' horizontal padding, per side (see `xLabel` below); a box must fit text + this. */
export const LABEL_PAD = 2

/**
 * Advance per character (em) used for the longest label's width until the hidden measure reports
 * the real one: deliberately above the system font's average (~0.52 em at 13 px), because
 * over-estimating only thins labels while under-estimating truncates them.
 */
const CHAR_EM = 0.58

/** Width in dp of a caption label of `chars` characters, before the hidden Text measures it. */
export function estimateLabelWidth(chars: number, fontSize = 13): number {
  return Math.ceil(chars * fontSize * CHAR_EM) + LABEL_PAD * 2
}

/** A zero value still shows a hairline, so "no data" never looks like a missing bar. */
const ZERO_BAR = 2

export function barHeight(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) return ZERO_BAR
  return Math.max(ZERO_BAR + 1, Math.round((value / max) * PLOT_H))
}

/**
 * Column geometry for `count` categories in `available` dp: each column is at least MIN_COLUMN
 * wide (so the plot scrolls instead of shrinking tap targets), and labels are thinned to every
 * `stride`-th one in a `labelW`-wide box wide enough for the widest label (`widestLabel` dp,
 * measured from the real text).
 */
export function chartGeometry(available: number, count: number, widestLabel: number) {
  const width = Math.max(1, available)
  const colW = Math.max(MIN_COLUMN, width / count)
  const contentW = colW * count
  const scroll = contentW > width + 0.5
  const stride = Math.max(1, Math.ceil(Math.max(1, widestLabel) / colW - 1e-9))
  const labelW = Math.min(stride * colW, contentW)
  return { colW, contentW, scroll, stride, labelW }
}

/** How a label's text sits in its box: centred on its column, or aligned to a clamped edge. */
export type LabelAnchor = 'left' | 'center' | 'right'

/**
 * Sub-pixel slack for edge and overlap tests: a box that exactly touches the content edge or the
 * previous box is not outside it, and fractional column widths make the two values differ in the
 * last float bit (82.66666666666666 vs 82.66666666666667 at a 320 dp card with three labels).
 */
export const LABEL_EPSILON = 0.5

/**
 * Box left edge and text anchoring for column `i`: centred on the column when the box fits inside
 * the content, otherwise pinned to the edge it crossed with the text aligned to that same edge.
 * A centred box that is clamped would otherwise put the text up to half a label away from the bar
 * it names (the first label read 48 dp to the right of bar 0).
 */
export function labelPlacement(
  i: number,
  colW: number,
  contentW: number,
  labelW: number
): { left: number; anchor: LabelAnchor } {
  const centred = i * colW + colW / 2 - labelW / 2
  const maxLeft = Math.max(0, contentW - labelW)
  const left = Math.min(Math.max(centred, 0), maxLeft)
  if (centred < -LABEL_EPSILON) return { left, anchor: 'left' }
  if (centred > maxLeft + LABEL_EPSILON) return { left, anchor: 'right' }
  return { left, anchor: 'center' }
}

/** Left edge of a label box for column `i` (see `labelPlacement`). */
export function labelLeft(i: number, colW: number, contentW: number, labelW: number): number {
  return labelPlacement(i, colW, contentW, labelW).left
}

/**
 * Indices of the labels actually drawn: every `stride`-th, skipping any whose box would overlap
 * the previous drawn one (the edge clamp can push a box inward by up to half a label).
 */
export function drawnLabels(count: number, colW: number, contentW: number, stride: number, labelW: number): number[] {
  const drawn: number[] = []
  let prevRight = Number.NEGATIVE_INFINITY
  for (let i = 0; i < count; i += stride) {
    const left = labelLeft(i, colW, contentW, labelW)
    if (left < prevRight - LABEL_EPSILON) continue
    drawn.push(i)
    prevRight = left + labelW
  }
  return drawn
}

/**
 * Bars of a multi-series chart, darkest first: four distinct ink steps, never one tone at four
 * opacities (series 4 at half opacity was 1.96:1 on the surface). `ink4` is graphics-only and
 * clears 3:1 on the surface in both themes (theme.test.ts).
 */
export const SERIES_TONES = ['ink', 'ink2', 'ink3', 'ink4'] as const

export interface ChartCardProps {
  item: ArtifactItem
  /** Copies the block's text rendering (the chat's own copy handler). */
  onCopy?: (text: string) => void
}

export const ChartCard = memo(function ChartCard({ item, onCopy }: ChartCardProps) {
  const s = useThemedStyles(styles)
  const artifact: ChartArtifact = item.artifact
  const { spec } = artifact
  const [selected, setSelected] = useState<number | null>(null)
  const [numbers, setNumbers] = useState(false)
  const [width, setWidth] = useState(0)
  const [labelWidth, setLabelWidth] = useState(0)
  const window = useWindowDimensions()
  // The card is the screen minus the 20 dp screen margin and the 16 dp card padding on each side;
  // onLayout replaces this estimate with the real width before the first paint on device.
  const available = width > 0 ? width : Math.max(120, window.width - 72)
  // The widest label governs the stride: its real caption width once the hidden Text measures it,
  // and a deliberately generous estimate before that.
  const longest = spec.x.reduce((a, b) => (b.length > a.length ? b : a), '')
  const widest = labelWidth > 0 ? labelWidth : estimateLabelWidth(longest.length)
  const { colW, contentW, scroll, stride, labelW } = chartGeometry(available, spec.x.length, widest)
  const shown = drawnLabels(spec.x.length, colW, contentW, stride, labelW)
  const text = item.fallback || chartFallback(artifact)
  const max = chartMax(artifact)
  // The box refused the spec (or the turn died before it answered): show the numbers, never bars
  // the connector did not accept.
  const refused = item.status === 'error'
  const open = numbers || refused
  const unit = spec.unit ?? ''
  const multi = spec.series.length > 1
  return (
    <View style={s.card} testID="chart-card" accessibilityLabel={`Chart: ${spec.title}`}>
      <Text style={s.title} accessibilityRole="header">
        {spec.title}
      </Text>
      {spec.subtitle ? <Text style={s.subtitle}>{spec.subtitle}</Text> : null}
      {refused ? (
        <Text style={s.caption}>The chart could not be drawn on this phone. The numbers:</Text>
      ) : (
        <>
          <View style={s.scaleRow}>
            <Text style={s.caption} numberOfLines={1}>
              {spec.yLabel ?? ''}
            </Text>
            <Text style={s.caption}>
              {formatValue(max)}
              {unit}
            </Text>
          </View>
          <View style={s.plotWrap} onLayout={(e) => setWidth(e.nativeEvent.layout.width)} testID="chart-plot">
            {/* The widest label, laid out off-screen: its width is what the boxes must fit. */}
            <Text
              style={[s.xLabel, s.measure]}
              accessible={false}
              aria-hidden
              importantForAccessibility="no-hide-descendants"
              onLayout={(e) => setLabelWidth(e.nativeEvent.layout.width)}
              testID="chart-label-measure"
            >
              {longest}
            </Text>
            <ScrollView
              horizontal
              scrollEnabled={scroll}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ width: contentW }}
              testID="chart-scroll"
            >
              <View style={{ width: contentW }}>
                <View style={s.plot}>
                  <View style={s.topLine} />
                  <View style={s.columns}>
                    {spec.x.map((label, i) => (
                      <Pressable
                        key={label + i}
                        onPress={() => setSelected(selected === i ? null : i)}
                        accessibilityRole="button"
                        accessibilityLabel={`${label}, ${barLabel(artifact, i)}`}
                        accessibilityHint="Shows this bar's numbers"
                        accessibilityState={{ selected: selected === i }}
                        testID={`chart-bar-${i}`}
                        style={[s.column, { width: colW }]}
                      >
                        <View style={s.bars}>
                          {spec.series.map((serie, j) => (
                            <View
                              key={serie.label + j}
                              style={[
                                s.bar,
                                {
                                  height: barHeight(serie.values[i], max),
                                  backgroundColor: s.palette[SERIES_TONES[j] ?? 'ink4']
                                },
                                selected === i && s.barOn
                              ]}
                            />
                          ))}
                        </View>
                      </Pressable>
                    ))}
                  </View>
                  <View style={s.baseline} />
                </View>
                <View style={s.labels} accessible={false}>
                  {spec.x.map((label, i) => {
                    if (!shown.includes(i)) return null
                    const place = labelPlacement(i, colW, contentW, labelW)
                    return (
                      <Text
                        key={label + i}
                        style={[
                          s.xLabel,
                          { left: place.left, width: labelW, textAlign: place.anchor },
                          selected === i && s.xLabelOn
                        ]}
                        numberOfLines={1}
                        testID={`chart-xlabel-${i}`}
                      >
                        {label}
                      </Text>
                    )
                  })}
                </View>
              </View>
            </ScrollView>
          </View>
          {multi ? (
            <View style={s.legend} accessible={false}>
              {spec.series.map((serie, j) => (
                <View key={serie.label + j} style={s.legendItem}>
                  <View style={[s.swatch, { backgroundColor: s.palette[SERIES_TONES[j] ?? 'ink4'] }]} />
                  <Text style={s.legendText} numberOfLines={1}>
                    {serie.label}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
          {selected !== null ? (
            <Text style={s.tip} accessibilityLiveRegion="polite" testID="chart-tooltip">
              {`${spec.x[selected]} — ${barLabel(artifact, selected)}`}
            </Text>
          ) : null}
          {(spec.annotations ?? []).map((note, i) => (
            <View key={note.text + i} style={s.noteRow}>
              <View style={s.dot} />
              <Text style={s.note}>{note.text}</Text>
            </View>
          ))}
        </>
      )}
      <View style={s.footer}>
        {refused ? null : (
          <Pressable
            onPress={() => setNumbers(!numbers)}
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={open ? 'Hide numbers' : 'Show numbers'}
            testID="chart-numbers-toggle"
            style={({ pressed }) => [s.action, pressed && s.pressed]}
          >
            <Text style={s.actionText}>{open ? 'Hide numbers' : 'Show numbers'}</Text>
          </Pressable>
        )}
        {onCopy ? (
          <Pressable
            onPress={() => onCopy(text)}
            accessibilityRole="button"
            accessibilityLabel="Copy chart numbers"
            style={({ pressed }) => [s.action, pressed && s.pressed]}
          >
            <Text style={s.actionText}>Copy</Text>
          </Pressable>
        ) : null}
      </View>
      {open ? (
        <Text selectable style={s.numbers} testID="chart-numbers">
          {text}
        </Text>
      ) : null}
    </View>
  )
})

const styles = (t: Theme) => {
  const c = t.colors
  return {
    palette: c,
    ...StyleSheet.create({
      card: { alignSelf: 'stretch', borderRadius: t.radius.card, backgroundColor: c.surface, padding: t.space.md, gap: t.space.xxs },
      title: { ...t.type.bodyMedium, color: c.ink },
      subtitle: { ...t.type.caption, color: c.ink2 },
      caption: { ...t.type.caption, color: c.ink3, flexShrink: 1 },
      scaleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: t.space.xs, marginTop: t.space.xs },
      plotWrap: { marginTop: t.space.xxs },
      plot: { height: PLOT_H, justifyContent: 'flex-end' },
      topLine: { position: 'absolute', left: 0, right: 0, top: 0, height: StyleSheet.hairlineWidth, backgroundColor: c.hairline },
      columns: { flexDirection: 'row', alignItems: 'flex-end', height: PLOT_H },
      column: { height: PLOT_H, justifyContent: 'flex-end', paddingHorizontal: 2 },
      bars: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: 2 },
      bar: { flex: 1, maxWidth: 16, borderTopLeftRadius: 3, borderTopRightRadius: 3 },
      barOn: { borderWidth: StyleSheet.hairlineWidth, borderColor: c.ink },
      baseline: { position: 'absolute', left: 0, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: c.ink3 },
      labels: { position: 'relative', height: t.type.caption.lineHeight ?? 18, marginTop: t.space.xxs },
      xLabel: { position: 'absolute', ...t.type.caption, color: c.ink2, textAlign: 'center', paddingHorizontal: LABEL_PAD },
      measure: { left: -9999, top: 0, opacity: 0 },
      xLabelOn: { color: c.ink },
      legend: { flexDirection: 'row', flexWrap: 'wrap', gap: t.space.sm, marginTop: t.space.xxs },
      legendItem: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, maxWidth: '50%' },
      swatch: { width: 10, height: 10, borderRadius: 2 },
      legendText: { ...t.type.caption, color: c.ink2, flexShrink: 1 },
      tip: { ...t.type.calloutMedium, color: c.ink, marginTop: t.space.xxs },
      noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: t.space.xxs, marginTop: t.space.xxs },
      dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: c.ink3, marginTop: 6 },
      note: { ...t.type.caption, color: c.ink2, flex: 1, minWidth: 0 },
      footer: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, marginTop: t.space.xxs },
      action: { minHeight: t.size.tap, minWidth: 64, justifyContent: 'center', paddingHorizontal: t.space.xxs },
      actionText: { ...t.type.calloutMedium, color: c.ink },
      pressed: { opacity: 0.6 },
      numbers: { ...t.type.callout, color: c.ink2, paddingTop: t.space.xxs }
    })
  }
}
