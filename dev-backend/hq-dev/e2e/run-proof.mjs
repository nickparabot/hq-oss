// A1 runtime proof, Node edition: runs the app's own src/proof/runtime-proof.ts and the
// vendored @hermes/shared client (no copies, no re-implementation) against a backend.
//
//   node --import ./ts-hook.mjs run-proof.mjs <origin> <token-file> [--insecure]
//
// The token is read from a file and never printed. Exit 0 only if every step passed.
import { readFileSync } from 'node:fs'

const root = new URL(process.env.HQ_SRC_ROOT ?? '../../../src/', import.meta.url)
const { runRuntimeProof } = await import(new URL('proof/runtime-proof.ts', root))
const { JsonRpcGatewayClient } = await import(new URL('hermes/shared/src/json-rpc-gateway.ts', root))

const [origin, tokenFile, flag] = process.argv.slice(2)
if (!origin || !tokenFile) {
  console.error('usage: run-proof.mjs <origin> <token-file> [--insecure]')
  process.exit(2)
}
const token = readFileSync(tokenFile, 'utf8').trim()

const result = await runRuntimeProof(
  { origin, token, allowInsecure: flag === '--insecure' },
  {
    fetch: (url, init) => fetch(url, init),
    createClient: (options) => new JsonRpcGatewayClient(options),
    createSocket: (url, protocols) => new WebSocket(url, protocols),
    onStep: (s) => console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.name.padEnd(20)} ${String(s.ms).padStart(6)} ms  ${s.detail}`)
  }
)
console.log(`reply: ${JSON.stringify(result.reply)}`)
console.log(result.ok ? `RUNTIME PROOF PASSED (${result.deltas} deltas)` : 'RUNTIME PROOF FAILED')
process.exit(result.ok ? 0 : 1)
