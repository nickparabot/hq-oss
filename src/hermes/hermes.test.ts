import { createGatewayClient, gatewayWsUrl, HERMES_PIN, isGatewayWebSocketUrl, JsonRpcGatewayClient } from './index'

describe('@hermes/shared vendored facade', () => {
  it('is pinned to the Hermes release the connector declares (BRIEF rule 10)', () => {
    expect(HERMES_PIN).toEqual({ tag: 'v0.23.2', sha: 'ae2a81ccc00e9b7c06301523e5bb09608397149c' })
  })

  it('builds wss gateway URLs with no credential in them (SR-9)', () => {
    expect(gatewayWsUrl('hq.example.com')).toBe('wss://hq.example.com/api/ws')
    expect(gatewayWsUrl('hq.example.com:8443', '/hermes/')).toBe('wss://hq.example.com:8443/hermes/api/ws')
    expect(() => gatewayWsUrl('http://evil/?token=x')).toThrow()
    expect(isGatewayWebSocketUrl(gatewayWsUrl('hq.example.com'))).toBe(true)
  })

  it('constructs the upstream JSON-RPC gateway client', () => {
    const client = createGatewayClient({ socketFactory: () => ({}) as WebSocket })
    expect(client).toBeInstanceOf(JsonRpcGatewayClient)
  })
})
