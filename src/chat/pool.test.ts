import { MAX_SOCKETS, SocketPool, type PoolEntry } from './pool'

class Fake implements PoolEntry {
  readonly backendId: string
  running = false
  disposed = false
  private readonly fns = new Set<() => void>()
  constructor(id: string) {
    this.backendId = id
  }
  streaming() {
    return this.running
  }
  watch(fn: () => void) {
    this.fns.add(fn)
    return () => this.fns.delete(fn)
  }
  dispose() {
    this.disposed = true
  }
  finish() {
    this.running = false
    for (const fn of this.fns) fn()
  }
}

function setup() {
  const pool = new SocketPool<Fake>()
  const opened: Fake[] = []
  const get = (id: string) =>
    pool.acquire(id, () => {
      const f = new Fake(id)
      opened.push(f)
      return f
    })
  return { pool, opened, get }
}

describe('A7 socket pool (AC-9, G6)', () => {
  it('only the foreground backend holds a socket: switching closes an idle one', () => {
    const { pool, get } = setup()
    const a = get('a')
    get('b')
    expect(a.disposed).toBe(true)
    expect(pool.all().map((e) => e.backendId)).toEqual(['b'])
  })

  it('a backend still streaming a turn keeps its socket until the turn ends (cap 2)', () => {
    const { pool, get } = setup()
    const a = get('a')
    a.running = true
    get('b')
    expect(a.disposed).toBe(false)
    expect(pool.all().map((e) => e.backendId)).toEqual(['b', 'a'])
    expect(pool.all().length).toBeLessThanOrEqual(MAX_SOCKETS)
    a.finish()
    expect(a.disposed).toBe(true)
    expect(pool.all().map((e) => e.backendId)).toEqual(['b'])
  })

  it('never more than 2: a third backend closes the older draining socket', () => {
    const { pool, get } = setup()
    const a = get('a')
    a.running = true
    const b = get('b')
    b.running = true
    get('c')
    expect(a.disposed).toBe(true)
    expect(b.disposed).toBe(false)
    expect(pool.all().map((e) => e.backendId)).toEqual(['c', 'b'])
  })

  it('switching back to the draining backend reuses its socket (no reconnect)', () => {
    const { pool, get, opened } = setup()
    const a = get('a')
    a.running = true
    get('b')
    const again = get('a')
    expect(again).toBe(a)
    expect(opened.map((f) => f.backendId)).toEqual(['a', 'b'])
    expect(pool.foreground()).toBe(a)
    // b was idle, so it closed when a came back.
    expect(opened[1].disposed).toBe(true)
    // a's old idle watcher is gone: finishing its turn now doesn't close the foreground.
    a.finish()
    expect(a.disposed).toBe(false)
  })

  it('closing one backend closes only its socket', () => {
    const { pool, get } = setup()
    const a = get('a')
    a.running = true
    const b = get('b')
    pool.close('a')
    expect(a.disposed).toBe(true)
    expect(b.disposed).toBe(false)
    pool.close('zzz')
    expect(pool.all()).toEqual([b])
    pool.close('b')
    expect(b.disposed).toBe(true)
    expect(pool.all()).toEqual([])
  })

  it('dropSecond (app in the background) closes the draining socket, keeps the foreground', () => {
    const { pool, get } = setup()
    const a = get('a')
    a.running = true
    const b = get('b')
    pool.dropSecond()
    expect(a.disposed).toBe(true)
    expect(pool.all()).toEqual([b])
  })
})
