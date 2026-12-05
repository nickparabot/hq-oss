import { render, screen } from '@testing-library/react-native'

import { devGalleryEnabled } from '../../../app/dev/avatars'
import { AvatarGallery } from './avatar-gallery'

describe('D0 avatar gallery (QA fixture)', () => {
  it('shows every named agent, the human and the states in both themes', async () => {
    await render(<AvatarGallery />)
    expect(screen.getByTestId('gallery-light')).toBeTruthy()
    expect(screen.getByTestId('gallery-dark')).toBeTruthy()
    for (const name of ['Nick', 'Linus', 'Meredith', 'Warren', 'Leila', 'Alex', 'Harvey', 'Anton', 'Eileen', 'Kuda']) {
      expect(screen.getAllByLabelText(name).length).toBeGreaterThanOrEqual(2)
    }
    expect(screen.getAllByLabelText('Linus, working')).toHaveLength(2)
    expect(screen.getAllByLabelText('Linus, waiting on you, 12')).toHaveLength(2)
  })

  it('is reachable only in development builds', () => {
    expect(devGalleryEnabled('development', false)).toBe(true)
    expect(devGalleryEnabled('preview', false)).toBe(false)
    expect(devGalleryEnabled('production', false)).toBe(false)
    expect(devGalleryEnabled('preview', true)).toBe(true)
  })
})
