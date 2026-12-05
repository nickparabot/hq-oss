/**
 * The only module allowed to call `console` (ESLint `no-console` everywhere else).
 * Rules (docs/LOGGING.md, SR-22, AC-64):
 *  - never pass tokens, pairing secrets, commands or message content; log ids and kinds;
 *  - debug/info are dropped in release builds (`__DEV__ === false`);
 *  - every argument is redacted before it is written.
 */
import { redact } from './redact'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogSink {
  (level: LogLevel, scope: string, args: unknown[]): void
}

const consoleSink: LogSink = (level, scope, args) => {
  const write = level === 'debug' ? console.debug : level === 'info' ? console.info : level === 'warn' ? console.warn : console.error
  write(`[${scope}]`, ...args)
}

let sink: LogSink = consoleSink
let isDev: boolean = typeof __DEV__ === 'undefined' ? false : __DEV__

/** Test seam. */
export function configureLogger(options: { sink?: LogSink; dev?: boolean }): void {
  if (options.sink) sink = options.sink
  if (options.dev !== undefined) isDev = options.dev
}

export function resetLogger(): void {
  sink = consoleSink
  isDev = typeof __DEV__ === 'undefined' ? false : __DEV__
}

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  if (!isDev && (level === 'debug' || level === 'info')) return
  sink(level, scope, args.map((arg) => redact(arg)))
}

export interface Logger {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export function createLogger(scope: string): Logger {
  return {
    debug: (...args) => emit('debug', scope, args),
    info: (...args) => emit('info', scope, args),
    warn: (...args) => emit('warn', scope, args),
    error: (...args) => emit('error', scope, args)
  }
}
