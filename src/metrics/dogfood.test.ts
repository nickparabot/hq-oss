import { DogfoodMetrics, MAX_BLOB_BYTES, MAX_SAMPLES, METRICS_KEY, MIN_SAMPLES, parseMetrics, percentile } from './dogfood'

function setup() {
  const map = new Map<string, string>()
  let t = 1_000_000
  const m = new DogfoodMetrics({ getItemAsync: async (k) => map.get(k) ?? null, setItemAsync: async (k, v) => void map.set(k, v) }, () => t)
  return { m, map, advance: (ms: number) => (t += ms) }
}

describe('dogfood metrics (M-6..M-9, AC-62)', () => {
  it('counts sessions and crashes (a cold start after a foreground death)', async () => {
    const { m } = setup()
    await m.coldStart()
    await m.appState('background')
    await m.appState('active')
    // The app dies here (no background), then starts again.
    await m.coldStart()
    const s = await m.summary()
    expect(s.sessions).toBe(3)
    expect(s.crashFreePct).toBe(66.7)
  })

  it('reports push p95, reconnect p50 and slow-downs per week', async () => {
    const { m, advance } = setup()
    for (let i = 1; i <= 20; i += 1) await m.pushLatency(i * 1000)
    await m.pushLatency(-5)
    await m.reconnect(800)
    await m.reconnect(1200)
    await m.reconnect(3000)
    await m.slowDown()
    advance(8 * 86_400_000)
    await m.slowDown()
    const s = await m.summary()
    expect(s.pushP95Ms).toBe(19_000)
    expect(s.pushSamples).toBe(20)
    expect(s.reconnectP50Ms).toBe(1200)
    expect(s.slowDownsThisWeek).toBe(1)
    expect(s.slowDownsPerWeek).toBe(1.8)
  })

  it('stores numbers only and survives junk', async () => {
    const { m, map } = setup()
    map.set(METRICS_KEY, '{not json')
    await m.reconnect(100)
    const stored = JSON.parse(map.get(METRICS_KEY) ?? '{}')
    expect(Object.keys(stored).sort()).toEqual(['crashes', 'open', 'pushMs', 'reconnectMs', 'sessions', 'since', 'slowDowns', 'v'])
    expect(stored.reconnectMs).toEqual([100])
    expect(percentile([], 50)).toBeNull()
  })

  it('keeps the stored blob under 2 KB in the worst case (Anton A8 N-8)', async () => {
    const { m, map, advance } = setup()
    advance(1_793_000_000_000) // a real epoch-ms clock: 13-digit timestamps
    for (let i = 0; i < 9999; i += 1) await m.coldStart() // big counters
    for (let i = 0; i < MAX_SAMPLES + 10; i += 1) {
      await m.pushLatency(86_399_999)
      await m.reconnect(599_999)
    }
    let longest = 0
    for (let i = 0; i < 400; i += 1) {
      advance(60_000)
      await m.slowDown()
      longest = Math.max(longest, (map.get(METRICS_KEY) ?? '').length)
    }
    const raw = map.get(METRICS_KEY) ?? ''
    expect(longest).toBeLessThanOrEqual(MAX_BLOB_BYTES)
    expect(new TextEncoder().encode(raw).length).toBeLessThan(2048)
    const d = parseMetrics(raw, 0)
    expect(d.pushMs.length).toBeGreaterThanOrEqual(MIN_SAMPLES)
    expect(d.reconnectMs.length).toBeGreaterThanOrEqual(MIN_SAMPLES)
    expect(d.slowDowns.length).toBeGreaterThan(80)
    const s = await m.summary()
    expect(s.sessions).toBe(9999)
    expect(s.pushP95Ms).toBe(86_399_999)
    // An ordinary week stays untrimmed.
    const fresh = setup()
    for (let i = 0; i < MAX_SAMPLES; i += 1) await fresh.m.pushLatency(1234)
    expect((await fresh.m.summary()).pushSamples).toBe(MAX_SAMPLES)
  })
})
