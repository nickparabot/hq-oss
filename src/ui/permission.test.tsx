/**
 * AC-78: the in-app purpose lines say exactly what the system prompts say.
 */
import { PERMISSION_TEXT } from '../../app.config'
import { PURPOSE } from './permission'

describe('permission purpose strings', () => {
  it('match app.config.ts word for word', () => {
    expect(PURPOSE.camera).toBe(PERMISSION_TEXT.camera)
    expect(PURPOSE.microphone).toBe(PERMISSION_TEXT.microphone)
  })
})
