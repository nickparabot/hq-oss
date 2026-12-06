# dev-backend/local: your own HQ backend

A personal Hermes backend for testing the app on your own phone. It is the same shape as the production
backend, scaled down:

```
phone ──https──> Cloudflare tunnel ──http──> edge (Caddy + the HQ allowlist) ──> hermes:9119
                                                                                 stub-llm:8080
```

- **hermes**: the official `nousresearch/hermes-agent:v0.22.2` image (pinned by digest, amd64 and
  arm64) plus the connector from **your working tree** (`connector/hq`). Each `up` rebuilds it, so
  connector changes reach the phone on the next `bin/dev-backend up`.
- **edge**: Caddy with `dev-backend/00-hq-allowlist.caddy` copied in unmodified. Default-deny: any
  path the app doesn't use is a bare 404, and the dashboard's password login is never reachable.
- **tunnel**: a Cloudflare quick tunnel. You don't need an account, DNS or certificates. It gives you
  a random `https://<words>.trycloudflare.com`.
- **stub-llm**: canned replies, no key and no cost. Switch to a real model with your own key in `.env`.

The backend runs `hq.deployment: managed`. Every new phone needs your confirmation at the terminal,
and basic auth is refused. It publishes no ports, mounts nothing from the host and doesn't use the
Docker socket. All its state is in the `hermes-data` volume.

## Use

```bash
bin/dev-backend up                 # first run pulls about 1 GB and builds; later runs take seconds
bin/dev-backend pair "My iPhone"   # in a real terminal: QR + manual code, then confirm the phone
bin/dev-backend status             # URL, containers, auth providers, paired devices
bin/dev-backend logs hermes        # or edge / tunnel / stub-llm
bin/dev-backend hermes chat        # any hermes command inside the backend
bin/dev-backend down               # stop; devices are kept
bin/dev-backend reset              # stop and delete all state
```

In the app:

1. Tap **Scan the QR code**. It's on the first screen; once a backend is paired, find it under
   **More → Pair another backend**.
2. Scan the QR that `pair` printed, or tap **Type the code instead** and enter the backend address
   and the manual code.
3. Pass the biometric prompt.
4. Check that the fingerprint on the phone matches the one in the terminal, then answer `y` there.

### Pairing rules (the same as on every HQ backend)

- Run `pair` yourself, in an interactive terminal. It refuses without a TTY. Never run it from an
  agent or a script.
- The QR and the manual code are one-time secrets (5 minutes, single use). Don't paste them into
  chat, issues or PRs, or post screenshots of them.

## Settings (`dev-backend/local/.env`)

`up` creates `.env` from `.env.example` the first time it runs. The file is gitignored.

| Setting | Values |
|---|---|
| `HQ_MODEL_MODE` | `stub` (default), `openrouter` (+ `OPENROUTER_API_KEY`), `anthropic` (+ `ANTHROPIC_API_KEY`) |
| `HQ_MODEL` | model id for openrouter or anthropic (optional) |
| `TUNNEL_TOKEN` + `HQ_HOST` | named Cloudflare tunnel from your own account, for a stable hostname; route it to `http://edge:8080` |

The key is copied into the backend's `.env` inside the volume. It never reaches the phone.

To change any setting, edit `.env` and run `bin/dev-backend up` again.

### Stub model prompts

Type these in chat to trigger the app's different surfaces:

| Prompt | What happens |
|---|---|
| `approve x` | an approval sheet (a harmless `rm -rf` of a path that doesn't exist) |
| `ask x` | a clarify sheet |
| `tool x` | a read-only tool call |
| `slow ...` | a long stream, for testing stop and steer |

Anything else gets an echo back.

## Things to know

- **A quick-tunnel hostname lasts only while that tunnel runs.** `down` followed by `up` gives you a
  new hostname, and the phone has to pair again. This is because the device token's audience is the
  origin. Remove the old backend in the app and `devices revoke` the stale entry. Use a named tunnel
  if you'd rather not re-pair.
- **Push notifications are off by default.** Push goes through the HQ relay, and
  `hermes hq relay enrol` needs a one-time enrolment token from the relay operator. Android
  builds also need the app's Firebase config, which isn't in git. iOS push (APNs) isn't built yet.
  Chat, approvals, Board, attachments and Inbox all work without push. Voice needs a
  speech-to-text provider configured in the backend (`bin/dev-backend hermes setup`).
- **`bin/dev-backend matrix`** runs the edge test matrix (`dev-backend/test-matrix.sh`) through the
  tunnel. Measured on 2026-11-01, 95 of 97 rows pass. The two expected differences from
  `hq.ourhost.example`:
  1. Cloudflare adds `server: cloudflare`.
  2. A 300 KB `ws-ticket` body gets the backend's 401 instead of the edge's 413. Caddy enforces
     `request_body` lazily. The bytes past the cap never reach Hermes.

  The script uses GNU `base64 -w0`, so on macOS install `coreutils` first.
- The edge and allowlist are shared with production. Changing `dev-backend/00-hq-allowlist.caddy` is
  a security change and needs a Security review (SA-9). This directory only adds a local site block
  around that file.
