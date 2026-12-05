/**
 * Pairing entry (B.2.3 step 2). Scan the QR code from `hermes hq pair` (primary), or type the
 * backend address and the manual code (progressive disclosure). The hq-pair: URI is accepted
 * only from the in-app scanner or this form, never from an intent (SR-20).
 */
import { router } from 'expo-router'
import { useState } from 'react'
import { Text, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'

import { holdPairing } from '../../src/pairing/pending'
import { PairingInputError, parseManualCode } from '../../src/pairing/protocol'
import { Notice, useTheme } from '../../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../../src/ui/buttons'
import { pairStyles } from '../../src/ui/pairing'
import { withSecureSurface } from '../../src/ui/secure-surface'
import { useThemedStyles } from '../../src/ui/theme'

const back = () => router.back()

function PairStart() {
  const s = useThemedStyles(pairStyles)
  const { colors: c } = useTheme()
  const top = useFloatingHeaderInset()
  const [manual, setManual] = useState(false)
  const [origin, setOrigin] = useState('https://')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')

  const submitCode = () => {
    setError('')
    try {
      holdPairing(parseManualCode(origin, code))
      setCode('')
      router.push('/pair/confirm')
    } catch (e) {
      setError(e instanceof PairingInputError ? e.message : 'That code did not work.')
    }
  }

  return (
    <View style={s.screen}>
      {/* A3.1: scrolls the focused field above the keyboard (edge-to-edge safe). */}
      <KeyboardAwareScrollView contentContainerStyle={[s.content, { paddingTop: top }]} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        <Text style={s.title} accessibilityRole="header">
          Pair a backend
        </Text>
        <Text style={s.lede}>
          On the computer that runs the backend, run <Text style={s.mono}>hermes hq pair</Text>. It shows a QR code and a code you can type. Both
          work once, for 5 minutes.
        </Text>
        {/* One primary at a time: Scan until the typed-code form opens, then Continue. */}
        <PillButton title="Scan the QR code" icon="scanQr" kind={manual ? 'secondary' : 'primary'} onPress={() => router.push('/pair/scan')} />

        {!manual ? (
          <PillButton title="Type the code instead" icon="keyboard" kind="secondary" onPress={() => setManual(true)} />
        ) : (
          <View style={s.group}>
            <Text style={s.label}>Backend address</Text>
            <TextInput
              style={s.field}
              value={origin}
              onChangeText={setOrigin}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              accessibilityLabel="Backend address"
              placeholder="https://hq.example.com"
              placeholderTextColor={c.ink3}
            />
            <Text style={s.label}>Code</Text>
            <TextInput
              style={[s.field, s.fieldMono]}
              value={code}
              onChangeText={setCode}
              autoCapitalize="characters"
              autoCorrect={false}
              importantForAutofill="no"
              accessibilityLabel="Pairing code"
              placeholder="ABCD1234-EFGH5-JK678"
              placeholderTextColor={c.ink3}
            />
            {error ? <Notice tone="error">{error}</Notice> : null}
            <PillButton title="Continue" onPress={submitCode} disabled={code.replace(/[\s-]/g, '').length < 18} />
          </View>
        )}
      </KeyboardAwareScrollView>
      <FloatingHeader leading="back" onLeading={back} />
    </View>
  )
}

// AC-82 / SR-21 (R-SCR-1): always FLAG_SECURE, set before the first render, whatever the setting.
export default withSecureSurface(PairStart)
