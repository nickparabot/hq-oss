/**
 * Dev-only route: the D0 avatar and token gallery (QA screenshots, design review). Renders nothing
 * outside development builds, and nothing links to it.
 */
import Constants from 'expo-constants'
import { Redirect } from 'expo-router'

import { AvatarGallery } from '../../src/ui/dev/avatar-gallery'

export function devGalleryEnabled(variant: unknown, dev: boolean): boolean {
  return dev || variant === 'development'
}

export default function DevAvatars() {
  const variant = (Constants.expoConfig?.extra as { variant?: string } | undefined)?.variant
  if (!devGalleryEnabled(variant, typeof __DEV__ !== 'undefined' && __DEV__)) return <Redirect href="/" />
  return <AvatarGallery />
}
