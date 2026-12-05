/**
 * The app's single entry point into the vendored @hermes/shared (src/hermes/shared,
 * pinned by scripts/vendor-hermes-shared.sh). Import Hermes code from here, not from
 * '@hermes/shared' directly, so the reuse/fork split in feasibility §1.3 stays in one place.
 *
 * Do not re-export: billing-*, charge-settlement, translucency, theme-presets, skin,
 * cron-trigger-controller, update-debt (desktop/Nous-billing only).
 */
import { JsonRpcGatewayClient, isGatewayWebSocketUrl, type GatewayClientOptions } from '@hermes/shared'

import vendor from './shared/VENDOR.json'

export { JsonRpcGatewayClient, isGatewayWebSocketUrl }
export type { GatewayClientOptions }

export const HERMES_PIN = { tag: vendor.tag, sha: vendor.sha } as const

/** The dashboard's chat WebSocket path (feasibility §2.1). */
export const GATEWAY_WS_PATH = '/api/ws'

/**
 * Build the gateway WebSocket URL for a backend host. Always `wss:`. Never carries
 * a credential: auth rides the ticket subprotocol, not the URL (SR-9), so this
 * deliberately does not use upstream buildHermesWebSocketUrl's authParam.
 */
export function gatewayWsUrl(host: string, basePath = ''): string {
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) {
    throw new Error('gatewayWsUrl: host must be a bare hostname[:port]')
  }
  const base = basePath ? `/${basePath.replace(/^\/+|\/+$/g, '')}` : ''
  return `wss://${host}${base}${GATEWAY_WS_PATH}`
}

export function createGatewayClient(options: GatewayClientOptions = {}): JsonRpcGatewayClient {
  return new JsonRpcGatewayClient(options)
}
