/**
 * @jest-environment node
 */
import {
  AttachmentError,
  checkSize,
  classify,
  composePrompt,
  decodedLength,
  detachImages,
  displayText,
  LIMITS,
  MIB,
  needsProgress,
  safeMime,
  safeName,
  sizeLabel,
  sniff,
  uploadAttachment,
  uploadErrorMessage,
  uploadTimeoutMs,
  type AttachIo,
  type AttachRpc,
  type Attachment
} from './attachments'

const bytes = (...xs: (number | string)[]) => new Uint8Array(xs.flatMap((x) => (typeof x === 'string' ? [...x].map((c) => c.charCodeAt(0)) : [x])))

const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0)
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
const PDF = bytes('%PDF-1.7')

describe('sniff (magic bytes)', () => {
  it.each([
    ['jpeg', JPEG],
    ['png', PNG],
    ['gif', bytes('GIF89a')],
    ['gif', bytes('GIF87a')],
    ['webp', bytes('RIFF', 0, 0, 0, 0, 'WEBP')],
    ['heic', bytes(0, 0, 0, 0x18, 'ftypheic')],
    ['heic', bytes(0, 0, 0, 0x18, 'ftypavif')],
    ['bmp', bytes('BM')],
    ['pdf', PDF]
  ])('%s', (want, head) => expect(sniff(head)).toBe(want))

  it('unknown or too-short heads are null', () => {
    expect(sniff(bytes('hello world'))).toBeNull()
    expect(sniff(bytes(0xff, 0xd8))).toBeNull()
    expect(sniff(new Uint8Array())).toBeNull()
    expect(sniff(bytes('RIFF', 0, 0, 0, 0, 'WAVE'))).toBeNull()
  })
})

describe('classify', () => {
  it('trusts bytes over the declared type', () => {
    expect(classify(PNG, 'application/octet-stream', 'x.bin')).toEqual({ kind: 'image', mime: 'image/png' })
    expect(classify(PDF, 'text/plain', 'notes.txt')).toEqual({ kind: 'pdf', mime: 'application/pdf' })
  })

  it('refuses a declared image or PDF the bytes do not back up', () => {
    expect(() => classify(bytes('MZ'), 'image/jpeg', 'cat.jpg')).toThrow(AttachmentError)
    expect(() => classify(bytes('MZ'), 'image/jpeg', 'cat.jpg')).toThrow("isn't the image it says it is")
    expect(() => classify(bytes('PK'), 'application/pdf', 'doc')).toThrow("isn't the PDF it says it is")
    expect(() => classify(bytes('PK'), '', 'renamed.PDF')).toThrow('PDF')
  })

  it('anything else is a file with a safe MIME type', () => {
    expect(classify(bytes('PK', 3, 4), 'application/zip', 'a.zip')).toEqual({ kind: 'file', mime: 'application/zip' })
    expect(classify(bytes('a,b'), 'text/csv; charset=utf-8', 'a.csv')).toEqual({ kind: 'file', mime: 'text/csv' })
    expect(classify(bytes('x'), 'text/html,<script>', 'a')).toEqual({ kind: 'file', mime: 'application/octet-stream' })
  })
})

describe('names, mimes, sizes', () => {
  it('safeMime keeps only a plain type/subtype', () => {
    expect(safeMime('Image/PNG')).toBe('image/png')
    expect(safeMime('')).toBe('application/octet-stream')
    expect(safeMime('text/plain;base64,AAA')).toBe('text/plain')
    expect(safeMime('a/b,c')).toBe('application/octet-stream')
  })

  it('safeName drops paths, control and bidi characters, leading dots; keeps the extension when cut', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd')
    expect(safeName('C:\\Users\\me\\a.txt')).toBe('a.txt')
    expect(safeName('evil\u202Egnp.exe')).toBe('evilgnp.exe')
    expect(safeName('a\nb\u0000c')).toBe('abc')
    expect(safeName('.hidden')).toBe('hidden')
    expect(safeName('   ')).toBe('attachment')
    const long = safeName(`${'x'.repeat(300)}.pdf`)
    expect(long).toHaveLength(120)
    expect(long.endsWith('.pdf')).toBe(true)
  })

  it('sizeLabel', () => {
    expect(sizeLabel(12)).toBe('12 bytes')
    expect(sizeLabel(820 * 1024)).toBe('820 KB')
    expect(sizeLabel(3.4 * MIB)).toBe('3.4 MB')
    expect(sizeLabel(25 * MIB)).toBe('25 MB')
  })

  it('caps per kind (AC-36), with the limit in the message', () => {
    expect(LIMITS).toMatchObject({ image: 25 * MIB, pdf: 50 * MIB, file: 25 * MIB })
    expect(() => checkSize('image', 25 * MIB, 'a.jpg')).not.toThrow()
    expect(() => checkSize('image', 25 * MIB + 1, 'a.jpg')).toThrow('Images can be up to 25 MB')
    expect(() => checkSize('file', 25 * MIB + 1, 'a.zip')).toThrow('Files can be up to 25 MB')
    expect(() => checkSize('pdf', 50 * MIB, 'a.pdf')).not.toThrow()
    expect(() => checkSize('pdf', 50 * MIB + 1, 'a.pdf')).toThrow('PDFs can be up to 50 MB')
    expect(() => checkSize('file', 0, 'e')).toThrow('is empty')
    expect(() => checkSize('file', Number.NaN, 'e')).toThrow('is empty')
  })

  it('progress shows only over 1 MB (AC-38); timeouts scale and cap', () => {
    expect(needsProgress({ size: MIB })).toBe(false)
    expect(needsProgress({ size: MIB + 1 })).toBe(true)
    expect(uploadTimeoutMs(1)).toBe(40_000)
    expect(uploadTimeoutMs(500 * MIB)).toBe(300_000)
  })

  it('decodedLength matches Buffer', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100]) {
      expect(decodedLength(Buffer.alloc(n, 7).toString('base64'))).toBe(n)
    }
  })
})

// ── upload ──────────────────────────────────────────────────────────────────

function rpc(handlers: Record<string, (p: Record<string, unknown>) => unknown>) {
  const calls: [string, Record<string, unknown>][] = []
  const r: AttachRpc & { calls: typeof calls } = {
    calls,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = handlers[method]
      if (!h) throw new Error(`unexpected ${method}`)
      return (await h(params)) as T
    }
  }
  return r
}

function io(content: Buffer, onDisk = content.length): AttachIo & { reads: number } {
  const o = {
    reads: 0,
    sizeOf: async () => onDisk,
    readBase64: async () => {
      o.reads += 1
      return content.toString('base64')
    }
  }
  return o
}

function att(kind: Attachment['kind'], size: number, extra: Partial<Attachment> = {}): Attachment {
  return { id: 'a1', kind, name: kind === 'pdf' ? 'doc.pdf' : kind === 'image' ? 'cat.jpg' : 'notes.txt', mime: kind === 'pdf' ? 'application/pdf' : kind === 'image' ? 'image/jpeg' : 'text/plain', size, uri: 'file:///cache/x', status: 'ready', ...extra }
}

describe('uploadAttachment', () => {
  it('image → image.attach_bytes with base64, never a path', async () => {
    const body = Buffer.from('jpegdata')
    const r = rpc({ 'image.attach_bytes': () => ({ attached: true, path: '/gw/img1.jpg', text: '[image 1]' }) })
    const up = await uploadAttachment(r, 's1', att('image', body.length), io(body))
    expect(up).toEqual({ imagePaths: ['/gw/img1.jpg'], promptText: '[image 1]' })
    expect(r.calls).toEqual([['image.attach_bytes', { session_id: 's1', content_base64: body.toString('base64'), filename: 'cat.jpg' }]])
    expect(JSON.stringify(r.calls)).not.toContain('"path"')
  })

  it('pdf → pdf.attach; pages become queued image paths', async () => {
    const body = Buffer.from('%PDF-1.7 ...')
    const r = rpc({ 'pdf.attach': () => ({ attached: true, pages: [{ path: '/gw/p1.png' }, { path: '/gw/p2.png' }], text: '[PDF doc.pdf]' }) })
    const up = await uploadAttachment(r, 's1', att('pdf', body.length), io(body))
    expect(up).toEqual({ imagePaths: ['/gw/p1.png', '/gw/p2.png'], promptText: '[PDF doc.pdf]', pages: 2 })
    expect(r.calls[0][1]).toEqual({ session_id: 's1', content_base64: body.toString('base64'), filename: 'doc.pdf' })
  })

  it('file → file.attach with a data URL; the ref must be an @file: ref', async () => {
    const body = Buffer.from('hello')
    const r = rpc({ 'file.attach': () => ({ attached: true, ref_text: '@file:uploads/notes.txt' }) })
    const up = await uploadAttachment(r, 's1', att('file', body.length, { mime: 'text/html,<x>' }), io(body))
    expect(up).toEqual({ imagePaths: [], promptText: '@file:uploads/notes.txt' })
    expect(r.calls[0][1]).toEqual({ session_id: 's1', data_url: `data:application/octet-stream;base64,${body.toString('base64')}`, name: 'notes.txt' })

    const bad = rpc({ 'file.attach': () => ({ attached: true, ref_text: '/etc/passwd' }) })
    await expect(uploadAttachment(bad, 's1', att('file', body.length), io(body))).rejects.toThrow('did not take the file')
  })

  it('refuses over-cap files before reading them, and re-checks the size on disk and after reading', async () => {
    const r = rpc({})
    const big = io(Buffer.from('x'))
    await expect(uploadAttachment(r, 's1', att('file', 25 * MIB + 1), big)).rejects.toThrow('up to 25 MB')
    expect(big.reads).toBe(0)

    const grew = io(Buffer.from('x'), 26 * MIB)
    await expect(uploadAttachment(r, 's1', att('file', 10), grew)).rejects.toThrow('up to 25 MB')
    expect(grew.reads).toBe(0)

    // sizeOf lies; the decoded length is checked too.
    const lied = io(Buffer.alloc(26 * MIB), 10)
    await expect(uploadAttachment(r, 's1', att('file', 10), lied)).rejects.toThrow('up to 25 MB')
    expect(r.calls).toEqual([])
  })

  it('maps gateway errors to what the user sees', async () => {
    const err = (code: number) => Object.assign(new Error('boom'), { code })
    const body = Buffer.from('%PDF-')
    const r = rpc({ 'pdf.attach': () => Promise.reject(err(5028)) })
    await expect(uploadAttachment(r, 's1', att('pdf', body.length), io(body))).rejects.toMatchObject({ code: 'upload', message: "This backend can't read PDFs yet." })
    expect(uploadErrorMessage('image', err(4018))).toBe("The backend refused it: it's over 25 MB.")
    expect(uploadErrorMessage('pdf', err(4018))).toBe("The backend refused this PDF: it's over 50 MB.")
    expect(uploadErrorMessage('image', err(4016))).toBe("The backend doesn't accept this image type.")
    expect(uploadErrorMessage('file', err(4017))).toBe("The backend couldn't read this file.")
    expect(uploadErrorMessage('file', new Error('x'.repeat(500)))).toHaveLength('Upload failed: '.length + 160)
  })

  it('attached:false or a missing path is a failure', async () => {
    const body = Buffer.from('jpeg')
    const r = rpc({ 'image.attach_bytes': () => ({ attached: false, message: 'nope' }) })
    await expect(uploadAttachment(r, 's1', att('image', body.length), io(body))).rejects.toThrow('nope')
    const r2 = rpc({ 'pdf.attach': () => ({ attached: true, pages: [] }) })
    await expect(uploadAttachment(r2, 's1', att('pdf', body.length), io(body))).rejects.toThrow('did not read any pages')
  })
})

describe('detach, prompt, display', () => {
  it('detachImages detaches each path and swallows errors', async () => {
    let n = 0
    const r = rpc({
      'image.detach': () => {
        n += 1
        if (n === 1) throw new Error('gone')
        return {}
      }
    })
    await detachImages(r, 's1', ['/a', '/b'])
    expect(r.calls).toEqual([
      ['image.detach', { session_id: 's1', path: '/a' }],
      ['image.detach', { session_id: 's1', path: '/b' }]
    ])
  })

  it('composePrompt and displayText', () => {
    expect(composePrompt('  hi  ', [])).toBe('hi')
    expect(composePrompt('hi', ['@file:a', ' '])).toBe('hi\n\n@file:a')
    expect(composePrompt('', ['[img]'])).toBe('[img]')
    expect(displayText('look', [{ kind: 'image', name: 'a.jpg' }, { kind: 'pdf', name: 'b.pdf' }, { kind: 'file', name: 'c.txt' }])).toBe('look\n\nImage: a.jpg\nPDF: b.pdf\nFile: c.txt')
  })
})
