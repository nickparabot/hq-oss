# Contributing to HQ (start here)

Everything you need is in this repo. Nothing for HQ lives in another repo except Hermes itself,
which is public and pinned. Read `docs/BRIEF.md` (the locked rulings and the contributor rules)
before your first PR.

## What's where

| Path | What it is |
|---|---|
| `app/`, `src/`, `modules/`, `plugins/` | the mobile app (Expo SDK 58). `modules/` holds the native Expo modules (Kotlin + Swift) |
| `connector/hq/` | **the HQ plugin for Hermes** (`hq-connector`). It adds `hermes hq ...`, the `hq-device` login and the `/api/plugins/hq/` routes. Installing it is what makes `hermes hq pair` exist; stock Hermes doesn't have the command |
| `connector/tests/` | connector tests, plus `hqclient.py`, a reference client that speaks the app's protocol |
| `relay/` | the push relay service (runs on our server; you don't need it to test) |
| `dev-backend/local/` + `bin/dev-backend` | **your own backend**: Hermes + the connector + the edge allowlist, in Docker |
| `dev-backend/` (the rest) | the edge allowlist and test matrix shared with production, and the retired A1/A2 test stack |
| `docs/protocol/` | wire protocols: pairing, push, integrations, briefs |
| `docs/specs/` | snapshots of the PRD, the feasibility study and the programme brief (AC-*, G1 to G12, D-*/R-*) |
| `bin/setup`, `bin/ci` | toolchain setup, and the local CI that gates every PR |

## 1. Set up (once)

```bash
git clone https://github.com/example-org/hq.git && cd hq
bin/setup          # checks the toolchain, runs npm ci, sets up CI's pinned Hermes
```

`bin/setup` tells you what's missing, with the install command for macOS or Linux:

| Tool | Why |
|---|---|
| Node 26 + npm | app, Jest, the Expo export and prebuild |
| uv | CI's own Hermes v0.22.2 venv at `~/.cache/hq/hermes-agent-v0.22.2` (it never touches `~/.hermes`) |
| gh, logged in, plus `gh extension install basecamp/gh-signoff` | `bin/ci` ends with `gh signoff` |
| gitleaks (recommended) | the secret scan |
| coreutils on macOS (recommended) | `sha256sum` and GNU `base64` |
| Docker Desktop or OrbStack | `bin/dev-backend` |
| Xcode + CocoaPods (macOS) | building the app onto an iPhone |

## 2. Run your own backend

The app needs a Hermes with the connector installed, reachable over HTTPS. Never pair a test phone to
someone else's backend. Run your own:

```bash
bin/dev-backend up                 # prints https://<words>.trycloudflare.com
bin/dev-backend pair "My iPhone"   # run it yourself, in a real terminal: QR + code, then confirm
```

By default it uses a stub model, which needs no key and costs nothing. To get real replies, put your
own OpenRouter or Anthropic key in `dev-backend/local/.env`. The details, including the stub prompts
that trigger approvals and clarify sheets, are in `dev-backend/local/README.md`.

`hermes hq pair` is the command that runs inside that backend: it prints a one-time QR code and a
manual code (5 minutes, single use), waits for the phone to redeem it, then asks you to confirm the
phone's key fingerprint. `bin/dev-backend pair` runs it for you. The protocol is in
`docs/protocol/pairing.md`.

To use the connector on a Hermes you already run, outside Docker:

1. Install Hermes v0.22.x. The connector declares `>=0.22.2,<0.23` and refuses any other version.
2. Copy `connector/hq` to `$HERMES_HOME/plugins/hq`.
3. Add the `hq:` block from `connector/README.md` to your config and enable the plugin.
4. Set `dashboard.public_url` to a public https URL.
5. Put an allowlisting proxy in front. `dev-backend/00-hq-allowlist.caddy` is the exact list
   (the same one `bin/dev-backend` puts in front of your Docker backend), and
   `dev-backend/local/README.md` shows the whole shape.

Docker is far less work.

## 3. Build the app onto your phone

The development variant (`HQ Dev`, `com.example.hq.dev`) is a dev client: native code is built
once, and JS comes from Metro.

```bash
# iOS (macOS + Xcode). Sign with your own Apple ID / team in Xcode; the project's account is not used.
APP_VARIANT=development npx expo run:ios --device
# Android
APP_VARIANT=development npx expo run:android --device
# afterwards, for JS-only changes
APP_VARIANT=development npx expo start --dev-client
```

`android/` and `ios/` are generated and must never be committed (G1). `bin/ci` fails if they are.

Push needs a Firebase config and a relay enrolment, and neither is in git. The app works without
push. Don't add `google-services.json` or `GoogleService-Info.plist` to the tree: CI's secret scan
rejects them.

## 4. Gate and PR

```bash
git switch -c feat/<slice>-<what>          # never commit to main
CI_SIGNOFF=0 bin/ci                        # iterate
git push -u origin HEAD && gh pr create    # then, on a clean pushed tree:
bin/ci                                     # full run, ends with gh signoff on the PR head
```

- A PR is mergeable only with a green `signoff` status on its head commit. An empty GitHub Actions
  run is not green.
- The maintainer merges after the gate. Contributors stop at "gate green + signoff, ready to merge".
- Changes to keys or login (`modules/hq-device-key`, `connector/`, pairing, tokens) and to the edge
  allowlist also get a Security read before merge.
- `main` can't be branch-protected on this account. Pushing to it directly bypasses review and will
  be reverted.
- `bin/ci` is the only CI, and it runs entirely on your machine. It is exercised daily on Linux. If a
  step fails on macOS because of a tool difference rather than your change, say so on the PR and
  the maintainer reruns the gate on Linux.

## Getting help

Ask on your PR or open an issue. Mention `@example-org`.
