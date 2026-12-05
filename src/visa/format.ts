/** `a…@example.com` (spec: emails are shown masked, as the connector stores them). */
export function maskEmail(email: string | undefined): string {
  if (!email) return ''
  const at = email.lastIndexOf('@')
  if (at < 1 || at === email.length - 1) return ''
  return `${email[0]}…${email.slice(at)}`
}
