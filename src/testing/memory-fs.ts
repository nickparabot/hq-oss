/**
 * An in-memory stand-in for the parts of expo-file-system's `File` / `Directory` / `Paths` API the
 * app uses (src/media/storage.ts, src/media/app.ts), so app-level tests can look at exactly what
 * would be on disk. Tests only:
 *
 *   jest.mock('expo-file-system', () => jest.requireActual('../testing/memory-fs').expoFileSystem)
 *
 * `memoryDisk` is the shared state: `files` (path → bytes) and `dirs` (paths).
 */

const files = new Map<string, Uint8Array>()
const dirs = new Set<string>(['/doc', '/cache'])

export const memoryDisk = {
  files,
  dirs,
  reset(): void {
    files.clear()
    dirs.clear()
    dirs.add('/doc')
    dirs.add('/cache')
  },
  /** Every file path under a directory path, sorted. */
  under(prefix: string): string[] {
    return [...files.keys()].filter((p) => p.startsWith(`${prefix}/`)).sort()
  }
}

type Part = string | { uri: string }

function pathOf(parts: Part[]): string {
  const segs: string[] = []
  for (const p of parts) {
    const raw = typeof p === 'string' ? p : p.uri
    const s = raw.replace(/^file:\/\//, '')
    if (s.startsWith('/')) segs.length = 0
    for (const x of s.split('/')) if (x) segs.push(x)
  }
  return `/${segs.join('/')}`
}

const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1)

export class Directory {
  readonly path: string
  constructor(...parts: Part[]) {
    this.path = pathOf(parts)
  }
  get uri(): string {
    return `file://${this.path}/`
  }
  get name(): string {
    return base(this.path)
  }
  get exists(): boolean {
    return dirs.has(this.path)
  }
  create(opts: { intermediates?: boolean; idempotent?: boolean } = {}): void {
    if (dirs.has(this.path)) {
      if (!opts.idempotent) throw new Error(`exists: ${this.path}`)
      return
    }
    if (!dirs.has(parent(this.path)) && !opts.intermediates) throw new Error(`no parent: ${this.path}`)
    for (let p = this.path; p !== '/' && !dirs.has(p); p = parent(p)) dirs.add(p)
  }
  delete(): void {
    if (!dirs.has(this.path)) throw new Error(`missing: ${this.path}`)
    for (const d of [...dirs]) if (d === this.path || d.startsWith(`${this.path}/`)) dirs.delete(d)
    for (const f of [...files.keys()]) if (f.startsWith(`${this.path}/`)) files.delete(f)
  }
  list(): (File | Directory)[] {
    const out: (File | Directory)[] = []
    for (const d of dirs) if (parent(d) === this.path && d !== this.path) out.push(new Directory(d))
    for (const f of files.keys()) if (parent(f) === this.path) out.push(new File(f))
    return out
  }
}

export class File {
  readonly path: string
  constructor(...parts: Part[]) {
    this.path = pathOf(parts)
  }
  get uri(): string {
    return `file://${this.path}`
  }
  get name(): string {
    return base(this.path)
  }
  get exists(): boolean {
    return files.has(this.path)
  }
  get parentDirectory(): Directory {
    return new Directory(parent(this.path))
  }
  create(): void {
    if (!dirs.has(parent(this.path))) throw new Error(`no parent: ${this.path}`)
    if (files.has(this.path)) throw new Error(`exists: ${this.path}`)
    files.set(this.path, new Uint8Array(0))
  }
  write(content: Uint8Array | string): void {
    if (!dirs.has(parent(this.path))) throw new Error(`no parent: ${this.path}`)
    files.set(this.path, typeof content === 'string' ? new TextEncoder().encode(content) : content.slice())
  }
  async bytes(): Promise<Uint8Array> {
    const b = files.get(this.path)
    if (!b) throw new Error(`missing: ${this.path}`)
    return b.slice()
  }
  delete(): void {
    if (!files.delete(this.path)) throw new Error(`missing: ${this.path}`)
  }
  move(to: File): void {
    const b = files.get(this.path)
    if (!b) throw new Error(`missing: ${this.path}`)
    files.delete(this.path)
    files.set(to.path, b)
  }
}

export const Paths = {
  document: new Directory('/doc'),
  cache: new Directory('/cache')
}

export const expoFileSystem = { File, Directory, Paths }
