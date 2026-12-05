import Constants from 'expo-constants'

/** Placeholder until the public name clears Legal (L-3). Never "Hermes" (BRIEF rule 2). */
export const APP_NAME = 'HQ'

/** Legal 2.3, verbatim, with [App name] filled in. Final wording follows the final name (L-5). */
export const NON_AFFILIATION_NOTICE =
  `${APP_NAME} is an independent app made by Kudapara (Pty) Ltd. It works with Hermes Agent, ` +
  `an open-source project by Nous Research. ${APP_NAME} is not made, endorsed or supported by ` +
  'Nous Research. Hermes Agent and other names are trademarks of their respective owners.'

export function appVersion(): string {
  const version = Constants.expoConfig?.version ?? '0.0.0'
  const variant = (Constants.expoConfig?.extra as { variant?: string } | undefined)?.variant
  return variant && variant !== 'production' ? `${version} (${variant})` : version
}
