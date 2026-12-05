/**
 * Dev-only route: the D1 primitives showcase (QA screenshots, design review). Redirects home
 * outside development builds, and nothing links to it.
 */
import Constants from 'expo-constants'
import { Redirect } from 'expo-router'

import { PrimitivesShowcase } from '../../src/ui/dev/primitives-showcase'
import { devGalleryEnabled } from './avatars'

export default function DevPrimitives() {
  const variant = (Constants.expoConfig?.extra as { variant?: string } | undefined)?.variant
  if (!devGalleryEnabled(variant, typeof __DEV__ !== 'undefined' && __DEV__)) return <Redirect href="/" />
  return <PrimitivesShowcase />
}
