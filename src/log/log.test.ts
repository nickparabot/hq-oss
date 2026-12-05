import { configureLogger, createLogger, resetLogger, type LogLevel } from './index'
import { REDACTED, redact, redactString } from './redact'

describe('redactString', () => {
  it.each([
    ['Authorization: Bearer abc.def-ghi', 'Authorization: [redacted]'],
    ['wss://hq.example.com/api/ws?ticket=s3cr3t&x=1', 'wss://hq.example.com/api/ws?ticket=[redacted]&x=1'],
    ['GET /x?token=abc', 'GET /x?token=[redacted]'],
    ['proto hermes-gateway-ticket.AbC123_-', 'proto [redacted]'],
    ['scanned hq-pair:v1?h=host&s=abcdef', 'scanned [redacted]'],
    ['jwt eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkZXYifQ.c2lnbmF0dXJlLXZhbHVl', 'jwt [redacted]']
  ])('redacts %s', (input, expected) => {
    expect(redactString(input)).toBe(expected)
  })

  it('redacts long opaque strings', () => {
    expect(redactString(`key ${'a'.repeat(40)} end`)).toBe('key [redacted] end')
  })

  it('leaves ordinary text alone', () => {
    expect(redactString('connected to backend b_12 in 140 ms')).toBe('connected to backend b_12 in 140 ms')
  })
})

describe('redact', () => {
  it('drops sensitive keys at any depth', () => {
    expect(
      redact({ backendId: 'b1', auth: { accessToken: 'x', deviceId: 'd1' }, command: 'rm -rf /', message: 'hi' })
    ).toEqual({ backendId: 'b1', auth: { accessToken: REDACTED, deviceId: 'd1' }, command: REDACTED, message: REDACTED })
  })

  it('redacts error messages and drops stacks', () => {
    const out = redact(new Error('failed ?token=abc')) as Record<string, unknown>
    expect(out).toEqual({ name: 'Error', message: 'failed ?token=[redacted]' })
  })
})

describe('logger', () => {
  afterEach(() => resetLogger())

  function capture(dev: boolean) {
    const lines: { level: LogLevel; scope: string; args: unknown[] }[] = []
    configureLogger({ dev, sink: (level, scope, args) => lines.push({ level, scope, args }) })
    return lines
  }

  it('drops debug and info in release builds', () => {
    const lines = capture(false)
    const log = createLogger('test')
    log.debug('a')
    log.info('b')
    log.warn('c')
    log.error('d')
    expect(lines.map((l) => l.level)).toEqual(['warn', 'error'])
  })

  it('keeps debug in dev builds but still redacts', () => {
    const lines = capture(true)
    createLogger('ws').debug('dial', 'wss://h/api/ws?ticket=abc', { token: 't' })
    expect(lines).toEqual([
      { level: 'debug', scope: 'ws', args: ['dial', 'wss://h/api/ws?ticket=[redacted]', { token: REDACTED }] }
    ])
  })
})
