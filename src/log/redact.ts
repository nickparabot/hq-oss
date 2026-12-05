/**
 * Redaction for anything that might reach logcat, a crash reporter or analytics
 * (SR-22, AC-64). See docs/LOGGING.md.
 *
 * Defence in depth only: the primary rule is "don't pass tokens, pairing secrets,
 * commands or message content to the logger at all". These patterns catch the
 * mistakes that slip through.
 */

export const REDACTED = '[redacted]'

/** Object keys whose values are always dropped, at any depth (case-insensitive, substring). */
const SENSITIVE_KEY = /token|secret|ticket|password|passwd|authorization|cookie|signature|private|credential|pairing|otp|code|command|content|prompt|message|text|body/i

// Credentials in query strings or form bodies: keep the name, drop the value.
const QUERY_CREDENTIAL = /\b(token|access_token|refresh_token|ticket|internal|code|key|sig|signature|password)=[^&\s#"']+/gi

const PATTERNS: readonly RegExp[] = [
  // JWT / JWS (header.payload.signature, base64url)
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
  // Authorization header values
  /\b(?:Bearer|Basic|DPoP)\s+[A-Za-z0-9._~+/=-]+/gi,
  // Hermes ws-ticket subprotocol value
  /hermes-gateway-ticket\.[A-Za-z0-9._~-]+/g,
  // Pairing URIs from the QR (hq-pair:...) carry a one-time secret
  /hq-pair:[^\s"']+/gi,
  // PEM blocks
  /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g,
  // Long opaque strings (>= 32 chars of base64/hex alphabet) are treated as secrets
  /\b[A-Za-z0-9_+/=-]{32,}\b/g
]

export function redactString(input: string): string {
  let out = input.replace(QUERY_CREDENTIAL, (_match, name: string) => `${name}=${REDACTED}`)
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match) => (match.includes(REDACTED) ? match : REDACTED))
  }
  return out
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return REDACTED
  if (typeof value === 'string') return redactString(value)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) }
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1))

  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(inner, depth + 1)
  }
  return out
}
