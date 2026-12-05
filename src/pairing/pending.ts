/**
 * Hands the scanned/typed pairing input from the scan screen to the confirm screen in memory.
 * The QR secret never goes into a route param, storage or a log; it is dropped after one read
 * or after the 5-minute pairing lifetime.
 */
import type { PairingInput } from './protocol'

const MAX_AGE_MS = 5 * 60_000
let held: { input: PairingInput; at: number } | undefined

export function holdPairing(input: PairingInput, now = Date.now()): void {
  held = { input, at: now }
}

export function peekPairing(now = Date.now()): PairingInput | undefined {
  if (held && now - held.at > MAX_AGE_MS) held = undefined
  return held?.input
}

/** Drop the held input (after redeem, cancel or unmount). */
export function clearPairing(): void {
  held = undefined
}
