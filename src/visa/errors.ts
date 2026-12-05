/**
 * Stable error codes for the Visa client, and the words the app shows for them (spec v1.1 Flow 2
 * error table). Messages never carry a token, a code or an email.
 */
export type VisaErrorCode =
  | 'not_configured' // this build has no App Link host, so no way back from Visa
  | 'unsupported' // no native module (iOS until an I-slice)
  | 'no_browser' // no browser with Custom Tabs
  | 'busy' // a sign-in is already open
  | 'cancelled' // the user closed Visa's page
  | 'denied' // Visa answered error=access_denied
  | 'link_unverified' // Auth Tab: Chrome could not verify the App Link host (assetlinks.json)
  | 'callback' // the redirect was malformed, or for another request
  | 'state_mismatch'
  | 'iss_mismatch'
  | 'visa_error' // Visa answered with another error= on the redirect
  | 'network' // no connection, timeout, or Visa unreachable
  | 'token' // a token response or token failed validation
  | 'nonce'
  | 'clock' // a token's times only make sense with a wrong phone clock
  | 'auth_stale' // auth_time older than the request: Visa did not honour prompt=login
  | 'no_refresh_token'
  | 'session_expired' // refresh token missing, expired, revoked, or reused (rotation)
  | 'mfa_required' // 403 "organization requires MFA" (spike F-5, AC-94)
  | 'not_member' // 403: not a member of that organization
  | 'forbidden'
  | 'server' // 5xx or an unexpected answer
  | 'interrupted' // the app was closed during sign-in

export class VisaError extends Error {
  readonly code: VisaErrorCode
  constructor(code: VisaErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'VisaError'
    this.code = code
  }
}

/** What the sign-in screen says. null = say nothing (the user cancelled on purpose). */
export function visaErrorText(code: VisaErrorCode): string | null {
  switch (code) {
    case 'cancelled':
      return null
    case 'not_configured':
      return "This version of HQ can't sign in with Muchiround Visa yet."
    case 'unsupported':
      return 'Signing in with Muchiround Visa works on Android only for now.'
    case 'no_browser':
      return 'Signing in needs Chrome or another browser that supports Custom Tabs. Install or update one, then try again.'
    case 'network':
      return "Can't reach Muchiround Visa. Check your connection and try again."
    case 'clock':
      return "Your phone's date and time are wrong. Fix them in Settings, then try again."
    case 'mfa_required':
      return 'Your account needs two-step protection before you can use this business.'
    case 'not_member':
      return "Your account isn't a member of this business any more. Ask the owner."
    case 'session_expired':
      return 'Please sign in again.'
    case 'denied':
      return 'Sign-in was stopped on the Muchiround Visa page. Try again.'
    case 'link_unverified':
      return "HQ couldn't finish signing in: its sign-in link isn't verified on this phone yet. Please tell Muchiround."
    case 'busy':
      return 'Sign-in is already open.'
    case 'interrupted':
      return 'Sign-in was interrupted. Try again.'
    default:
      return "Couldn't sign in with Muchiround Visa. Try again."
  }
}
