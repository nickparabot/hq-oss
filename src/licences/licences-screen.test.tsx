import { fireEvent, render, screen } from '@testing-library/react-native'

import Licences from '../../app/licences'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  // D6b: the screen pads under a FloatingHeader (useSafeAreaInsets).
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

describe('Open-source licences screen (AC-61)', () => {
  it('opens on the Hermes entry with the full Nous Research MIT notice', async () => {
    await render(<Licences />)
    expect(screen.getByText('Hermes Agent (@hermes/shared)')).toBeTruthy()
    expect(screen.getByText(/Copyright \(c\) 2025 Nous Research/)).toBeTruthy()
  })

  it('collapses the open entry on tap', async () => {
    await render(<Licences />)
    await fireEvent.press(screen.getByText('Hermes Agent (@hermes/shared)'))
    expect(screen.queryByText(/Copyright \(c\) 2025 Nous Research/)).toBeNull()
  })
})
