/**
 * Security A3 B-2 (link confirm shows the real host) and the R-A3-1 UI: the high-risk confirm
 * sheet (hold to confirm, Cancel sends nothing) and the "Autonomy on" banner.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import { Linking } from 'react-native'
import * as dialogs from './dialog-store'

import { AutonomyBanner } from './chat'
import { HighRiskSheet, linkTarget, openExternal } from './sheet'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

describe('linkTarget (B-2: the title is the host the browser opens)', () => {
  it('refuses userinfo spoofs, the backslash variants and anything not http(s)/mailto', () => {
    for (const url of [
      'https://accounts.google.com:443@evil.example/login',
      'https://google.com@evil.example/',
      'https://user:pass@evil.example/',
      'https://evil.example\\@google.com/',
      'https:\\\\evil.example',
      'https://a@b@c.example/',
      'http://@evil.example',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>',
      'file:///etc/passwd',
      'intent://evil#Intent;end',
      'ftp://files.example',
      '//evil.example/x',
      'https://',
      'https://evil .example/',
      'https://exa\u0000mple.com/',
      'https://аpple.com/',
      'https://example.com:99999/',
      'mailto:a@b.com,c@d.com',
      'mailto:"Google" <x@evil.example>',
      ''
    ]) {
      expect([url, linkTarget(url)]).toEqual([url, null])
    }
  })

  it('shows the real, lowercased host for ordinary links, with ports, IPv6 and punycode', () => {
    expect(linkTarget('https://Docs.Example.com/a?b=1#c')).toEqual({ host: 'docs.example.com', url: 'https://Docs.Example.com/a?b=1#c' })
    expect(linkTarget('  http://example.com:8080  ')).toEqual({ host: 'example.com', url: 'http://example.com:8080' })
    expect(linkTarget('https://[::1]:3000/x')).toEqual({ host: '[::1]', url: 'https://[::1]:3000/x' })
    expect(linkTarget('https://xn--80ak6aa92e.com/')).toEqual({ host: 'xn--80ak6aa92e.com', url: 'https://xn--80ak6aa92e.com/' })
    expect(linkTarget('https://en.wikipedia.org/wiki/Café')).toMatchObject({ host: 'en.wikipedia.org' })
    // An "@" after the authority is path, not userinfo.
    expect(linkTarget('https://example.com/@user')).toMatchObject({ host: 'example.com' })
    expect(linkTarget('mailto:Team@Example.com?subject=hi')).toEqual({ host: 'team@example.com', url: 'mailto:Team@Example.com?subject=hi' })
  })

  it('openExternal titles the dialog with the real host and refuses the spoof without opening', () => {
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation(() => undefined)
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    openExternal('https://accounts.google.com:443@evil.example/login')
    expect(alert).toHaveBeenLastCalledWith("Can't open this link", 'HQ only opens web and email links.')
    openExternal('https://evil.example/login')
    expect(alert.mock.lastCall?.[0]).toBe('evil.example')
    expect(open).not.toHaveBeenCalled()
    alert.mockRestore()
    open.mockRestore()
  })
})

describe('HighRiskSheet (R-A3-1: hold to confirm, Cancel sends nothing)', () => {
  const effect = '/approvals off: EVERY session on profile "work" runs without asking, until you turn it back on.'

  it('states the effect; a tap does nothing, a hold confirms', async () => {
    const onConfirm = jest.fn()
    const onCancel = jest.fn()
    await render(<HighRiskSheet title="Turn off approvals for the profile?" effect={effect} onConfirm={onConfirm} onCancel={onCancel} />)
    expect(screen.getByText(effect)).toBeTruthy()
    const hold = screen.getByTestId('high-risk-hold')
    await fireEvent.press(hold)
    expect(onConfirm).not.toHaveBeenCalled()
    await fireEvent(hold, 'longPress')
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('Cancel cancels', async () => {
    const onConfirm = jest.fn()
    const onCancel = jest.fn()
    await render(<HighRiskSheet title="t" effect={effect} onConfirm={onConfirm} onCancel={onCancel} />)
    await fireEvent.press(screen.getByText('Cancel'))
    expect(onCancel).toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('AutonomyBanner (R-A3-1)', () => {
  it('shows while autonomy is on, with the scope, and Turn off fires with no extra step', async () => {
    const onTurnOff = jest.fn()
    const view = await render(<AutonomyBanner yolo approvalMode="off" profile="work" busy={false} onTurnOff={onTurnOff} />)
    expect(screen.getByText('Autonomy on: commands run without asking.')).toBeTruthy()
    expect(screen.getByText('Approvals are off for every chat on profile work.')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Turn off autonomy'))
    expect(onTurnOff).toHaveBeenCalledTimes(1)
    await view.rerender(<AutonomyBanner yolo approvalMode="manual" profile="" busy={false} onTurnOff={onTurnOff} />)
    expect(screen.getByText('This chat only.')).toBeTruthy()
  })

  it('is not shown when autonomy is off', async () => {
    await render(<AutonomyBanner yolo={false} approvalMode="manual" profile="" busy={false} onTurnOff={jest.fn()} />)
    expect(screen.queryByTestId('autonomy-banner')).toBeNull()
  })
})
