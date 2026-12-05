import { render, screen } from '@testing-library/react-native'
import { AccessibilityInfo, StyleSheet } from 'react-native'

import { AgentAvatar, avatarLabel, badgeText, clampAvatarSize, SHAPE_BOX, workingArcGeometry } from './agent-avatar'
import { AGENT_SHAPES } from './agent-identity'

describe('AgentAvatar', () => {
  it('labels the agent and its state for screen readers', async () => {
    await render(<AgentAvatar profile="linus" state="working" />)
    expect(screen.getByLabelText('Linus, working')).toBeTruthy()
    expect(screen.getByTestId('avatar-working-arc')).toBeTruthy()
  })

  it('names Nick for the default profile, idle with no arc or badge', async () => {
    await render(<AgentAvatar profile="default" />)
    expect(screen.getByLabelText('Nick')).toBeTruthy()
    expect(screen.queryByTestId('avatar-working-arc')).toBeNull()
    expect(screen.queryByTestId('avatar-waiting-badge')).toBeNull()
  })

  it('shows the waiting count as a badge and in the label', async () => {
    await render(<AgentAvatar profile="meredith" state="waiting" count={3} />)
    expect(screen.getByLabelText('Meredith, waiting on you, 3')).toBeTruthy()
    expect(screen.getByTestId('avatar-waiting-badge')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()
  })

  it('renders the human as initials', async () => {
    await render(<AgentAvatar human={{ name: 'Kuda', initials: 'KP' }} />)
    expect(screen.getByLabelText('Kuda')).toBeTruthy()
    expect(screen.getByText('KP')).toBeTruthy()
  })

  it('can be decorative (the row names the agent)', async () => {
    await render(<AgentAvatar profile="warren" decorative />)
    expect(screen.queryByLabelText('Warren')).toBeNull()
  })

  it('keeps the working arc (standing still) under reduce motion', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true)
    await render(<AgentAvatar profile="alex" state="working" />)
    expect(screen.getByLabelText('Alex, working')).toBeTruthy()
    expect(screen.getByTestId('avatar-working-arc')).toBeTruthy()
  })

  it('clamps size to 20..96 and caps the badge text', () => {
    expect([clampAvatarSize(4), clampAvatarSize(40.4), clampAvatarSize(400), clampAvatarSize(Number.NaN)]).toEqual([20, 40, 96, 40])
    expect([badgeText(0), badgeText(7), badgeText(100)]).toEqual(['0', '7', '99+'])
    expect(avatarLabel('Linus')).toBe('Linus')
    expect(avatarLabel('Linus', 'waiting')).toBe('Linus, waiting on you')
  })

  describe('working arc geometry (D2.1: it was drawn as a stray crescent at the lower right)', () => {
    const shapes = [...AGENT_SHAPES, 'human' as const]

    it.each(shapes)('%s: the ring is centred on the shape bounding box and clears it evenly', (shape) => {
      for (const size of [20, 40, 56, 96]) {
        const g = workingArcGeometry(shape, size)
        const [x0, y0, x1, y1] = SHAPE_BOX[shape].map((v) => (v * size) / 100)
        // The ring box's centre (its rotation origin) is the bounding box's centre.
        expect(g.left + g.outer / 2).toBeCloseTo((x0 + x1) / 2, 6)
        expect(g.top + g.outer / 2).toBeCloseTo((y0 + y1) / 2, 6)
        expect(g.c).toBeCloseTo(g.outer / 2, 6)
        // Inner edge of the stroke clears every side of the box by at least the gap.
        const inner = g.r - g.stroke / 2
        for (const [px, py] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [x - g.cx, y - g.cy])) {
          expect(Math.abs(px)).toBeLessThan(inner)
          expect(Math.abs(py)).toBeLessThan(inner)
        }
        // The whole stroke fits inside the box it is drawn in.
        expect(g.r + g.stroke / 2).toBeCloseTo(g.outer / 2, 6)
      }
    })

    it('every shape box sits inside the 100-unit viewBox, near its centre', () => {
      for (const shape of shapes) {
        const [x0, y0, x1, y1] = SHAPE_BOX[shape]
        expect(x0).toBeGreaterThanOrEqual(0)
        expect(y0).toBeGreaterThanOrEqual(0)
        expect(x1).toBeLessThanOrEqual(100)
        expect(y1).toBeLessThanOrEqual(100)
        expect(Math.abs((x0 + x1) / 2 - 50)).toBeLessThan(5)
        expect(Math.abs((y0 + y1) / 2 - 50)).toBeLessThan(5)
      }
    })

    it('the rendered ring uses that geometry: Linus (squircle) at 56 dp is concentric with the face', async () => {
      await render(<AgentAvatar profile="linus" size={56} state="working" />)
      const g = workingArcGeometry('squircle', 56)
      const st = StyleSheet.flatten(screen.getByTestId('avatar-working-arc').props.style)
      expect(st).toMatchObject({ position: 'absolute', left: g.left, top: g.top, width: g.outer, height: g.outer })
      expect(st.left + g.outer / 2).toBeCloseTo(28, 6)
      expect(st.top + g.outer / 2).toBeCloseTo(28, 6)
      expect(screen.getByTestId('avatar-working-track', { includeHiddenElements: true })).toBeTruthy()
    })
  })
})
