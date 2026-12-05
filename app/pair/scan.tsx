/**
 * In-app QR scanner for hq-pair:v1 codes (SR-20: the pairing URI is accepted only here, never
 * from an intent filter or a deep link). The decoded secret goes to memory only (pending.ts).
 */
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera'
import { router } from 'expo-router'
import { useRef, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { holdPairing } from '../../src/pairing/pending'
import { PairingInputError, parsePairingUri } from '../../src/pairing/protocol'
import { Notice } from '../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../src/ui/buttons'
import { Icon } from '../../src/ui/icon'
import { pairStyles } from '../../src/ui/pairing'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { cameraChrome, space, useThemedStyles, type Theme } from '../../src/ui/theme'

const back = () => router.back()

function PairScan() {
  const s = useThemedStyles(pairStyles)
  const v = useThemedStyles(scanStyles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const [permission, requestPermission] = useCameraPermissions()
  const [error, setError] = useState('')
  const handled = useRef(false)

  const onScanned = ({ data }: BarcodeScanningResult) => {
    if (handled.current) return
    try {
      const input = parsePairingUri(data)
      handled.current = true
      holdPairing(input)
      router.replace('/pair/confirm')
    } catch (e) {
      // Keep scanning; say why this code was ignored.
      setError(e instanceof PairingInputError ? e.message : 'That is not an HQ pairing code.')
    }
  }

  if (!permission) return <View style={s.screen} />

  if (!permission.granted) {
    return (
      <View style={s.screen}>
        <View style={[s.content, { paddingTop: top, paddingBottom: bottom + space.xxl }]}>
          <View style={v.cameraBadge}>
            <Icon name="camera" size="lg" color="ink2" />
          </View>
          <Text style={s.title} accessibilityRole="header">
            Scan the code
          </Text>
          <Text style={s.lede}>HQ uses the camera only to read the pairing code. Nothing is recorded.</Text>
          {permission.canAskAgain ? (
            <PillButton title="Allow camera" icon="camera" onPress={() => void requestPermission()} />
          ) : (
            <Notice>Camera access is off for HQ. Turn it on in Android settings, or type the code instead.</Notice>
          )}
          <PillButton title="Type the code instead" icon="keyboard" kind="secondary" onPress={back} />
        </View>
        <FloatingHeader leading="back" onLeading={back} />
      </View>
    )
  }

  return (
    <View style={v.camera}>
      <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={onScanned} />
      <View style={[v.overlay, { paddingTop: top, paddingBottom: bottom + space.lg }]} pointerEvents="box-none">
        <View style={v.frame} accessible accessibilityLabel="Point the camera at the pairing QR code">
          {/* Four corner brackets instead of a full outline: the code reads as the subject. */}
          <View style={[v.corner, v.tl]} />
          <View style={[v.corner, v.tr]} />
          <View style={[v.corner, v.bl]} />
          <View style={[v.corner, v.br]} />
        </View>
        <View style={v.footer}>
          <View style={v.hint}>
            <Text style={v.hintText}>
              Point the camera at the QR code from <Text style={v.hintMono}>hermes hq pair</Text>
            </Text>
          </View>
          {error ? <Notice tone="error">{error}</Notice> : null}
        </View>
      </View>
      {/* Over the camera feed: no canvas fade, just the floating back circle. */}
      <FloatingHeader leading="back" onLeading={back} fade={false} />
    </View>
  )
}

const FRAME = 260
const CORNER = 44
const STROKE = 4

const scanStyles = (t: Theme) =>
  StyleSheet.create({
    camera: { flex: 1, backgroundColor: cameraChrome.backdrop },
    overlay: { flex: 1, justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: t.space.screen },
    frame: { marginTop: t.space.xxl, width: FRAME, height: FRAME },
    corner: { position: 'absolute', width: CORNER, height: CORNER, borderColor: cameraChrome.frame },
    tl: { top: 0, left: 0, borderTopWidth: STROKE, borderLeftWidth: STROKE, borderTopLeftRadius: t.radius.card },
    tr: { top: 0, right: 0, borderTopWidth: STROKE, borderRightWidth: STROKE, borderTopRightRadius: t.radius.card },
    bl: { bottom: 0, left: 0, borderBottomWidth: STROKE, borderLeftWidth: STROKE, borderBottomLeftRadius: t.radius.card },
    br: { bottom: 0, right: 0, borderBottomWidth: STROKE, borderRightWidth: STROKE, borderBottomRightRadius: t.radius.card },
    footer: { alignSelf: 'stretch', gap: t.space.sm, alignItems: 'center' },
    hint: { backgroundColor: cameraChrome.hintScrim, borderRadius: t.radius.pill, paddingHorizontal: t.space.screen, paddingVertical: t.space.sm },
    hintText: { ...t.type.callout, color: cameraChrome.hintInk, textAlign: 'center' },
    hintMono: { ...t.type.monoSmall, color: cameraChrome.hintInk },
    cameraBadge: {
      width: t.size.primaryTap,
      height: t.size.primaryTap,
      borderRadius: t.radius.circle(t.size.primaryTap),
      backgroundColor: t.colors.surface,
      alignItems: 'center',
      justifyContent: 'center'
    }
  })

// AC-82 / SR-21 (R-SCR-1): always FLAG_SECURE, set before the first render, whatever the setting.
export default withSecureSurface(PairScan)
