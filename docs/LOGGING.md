# Logging rules (SR-22, AC-64)

1. Never log tokens, pairing secrets or codes, signatures, commands, prompts or message content. Log ids and kinds: backend id, event id, session id, method name, error code, duration.
2. Only `src/log/` may call `console`. ESLint `no-console` fails everywhere else. Use:
   ```ts
   import { createLogger } from '../log'
   const log = createLogger('ws')
   log.info('connected', { backendId, ms })
   ```
3. Release builds (`__DEV__ === false`) drop `debug` and `info`. Only `warn` and `error` reach logcat.
4. Every argument is redacted before it is written (`src/log/redact.ts`), as a safety net, not a licence to pass secrets:
   - object keys matching token, secret, ticket, password, authorization, cookie, signature, private, credential, pairing, otp, code, command, content, prompt, message, text, body are replaced with `[redacted]` at any depth;
   - in strings: JWTs, `Bearer` / `Basic` / `DPoP` values, `token=` / `ticket=` / `code=` / `key=` / `sig=` / `password=` query values, `hermes-gateway-ticket.*`, `hq-pair:` URIs, PEM blocks, and any opaque run of 32+ base64/hex characters;
   - `Error` objects keep name and redacted message only, never the stack.
5. Credentials never go in URLs. The gateway URL builder (`src/hermes/gatewayWsUrl`) takes no auth parameter. WS auth rides the ticket subprotocol (SR-9).
6. No crash reporter or analytics SDK ships in v1. Adding one needs a scrubber wired to `redact()` and a Data safety form update (Legal L-6).
