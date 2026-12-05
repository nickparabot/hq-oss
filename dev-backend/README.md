# dev-backend: the throwaway hq-dev backend (A1 runtime proof, A2 pairing proof)

Source of truth: Security addendum-1 (`security/deliverables/2026-10-hq-mobile-threat-model-addendum-1.md`
and `security/deliverables/2026-10-hq-addendum-1/` in the company repo, commit `de94110`).
These files are copies of it, byte-for-byte, except where marked **A1 change**.

**M1 (2026-11-01):** `00-hq-allowlist.caddy` and `test-matrix.sh` are now byte copies of
allowlist **v1.4** (`security/deliverables/2026-11-hq-media-delivery/`, company repo PR #190): v1.3
(push, decisions, briefs, Ops reads; already live) plus section 2e, the two M1 media GETs
(`docs/protocol/connector-media.md`). `hq-dev.caddy` is unchanged. Until this PR, this folder still
held v1.0 (v1.1 to v1.3 lived only in the company repo).

**D9 Projects (2026-11-03, allowlist v1.5, Anton, card t_ae233797):** authored here, in this repo.
Section 2f adds the six D9 project routes (hq-v2-chats spec Part C, C.7 edge rows, HQ-RS-12,
AC-P11): `GET projects`, `GET projects/prj_<22>/chats`, `POST projects`, `POST projects/membership`,
`PATCH projects/prj_<22>`, `DELETE projects/prj_<22>`. `GET projects/folders` (D9b) and the dashboard
file routes (`/api/files/*`, `/api/fs/*`) stay default-deny. v1.5 also adds `@raw_path_bad`: Caddy
matches the decoded and cleaned path but forwards the raw one, so `%`-escapes, `//` and dot-segments
in the path are now refused before routing. `test-matrix.sh` section K covers all of it, and
`local-harness.sh` (new) is the no-root local proof: a private Caddy on 127.0.0.1:18080 in front of
a mock upstream. It runs the matrix and checks what reached the upstream:
`./dev-backend/local-harness.sh`.

**Phase 1a questions (2026-11-06, allowlist v1.6 + v1.6a, card t_f35f681a):**
`00-hq-allowlist.caddy` and `test-matrix.sh` now match the deployed edge again. The change was live
before it was reviewed (Anton's PASS: company repo `security/reviews/2026-11-06-sa9-review-hq-allowlist-v1.6.md`,
PR #280); this PR is the missing SA-9 paperwork. Two edits, both inside existing handlers: the three
question routes added to `@rest_get` / `@rest_post` (`GET questions`, `GET questions/q_<20>`,
`POST questions/q_<20>/answer`), and v1.6a's drop of `/questions/metrics` — no client calls it,
least privilege. Ids are exactly the connector's `^q_[A-Za-z0-9_-]{20}$`, so 19 and 21 characters
still 404. `test-matrix.sh` section L is the 55-row proof and `local-harness.sh` now also asserts
that no question path other than those three shapes reaches the upstream. The file is byte-identical
to `/etc/caddy/sites.d/00-hq-allowlist.caddy` (`sha256 d57ba68f…52c6`); the stale "SA-9 review is
PENDING" sentence in the v1.6 note is left for v1.7 rather than breaking that equality for a comment.
Docket and reviewer table: `docs/protocol/edge-allowlist-a8-ops.md` (section 2g).

## `hq-app.caddy`: the public Webapp host drop-in (2026-11-17)

Not from the addendum and not part of the hq-dev stack — this is the edge drop-in for
`hq-app.ourco.example`, the public Hermes Desktop Webapp host Kuda directed on 2026-11-17. It
lives here because `00-hq-allowlist.caddy` lives here: the deployed file existed only in
`/etc/caddy/sites.d/`, so the revert had no reviewed baseline (finding **F-1** of
`security/reviews/2026-11-17-sa-review-public-webapp-host.md`, card `t_41a0285d`, company repo
PR #335). It defines a site (unlike the allowlist snippet) and imports the `hq_log` snippet from
`00-hq-allowlist.caddy`.

The file reviewed live was `sha256 89e11c64…4f66c` (2003 bytes). This copy is the **intended**
state and carries three changes that are not yet deployed — they ship together with the edge
control under **R-1** once Kuda decides it:

| Change | Finding | Where |
|---|---|---|
| `header -Server`, `header -Via` (parity with the mobile edge's `hq_headers`) | A-3 | `hq-app.caddy` |
| path-scoped CSP + `X-Frame-Options: DENY` on `/login` only | A-1 | `hq-app.caddy` |
| `HqDeviceProvider.interactive_login = False` — no dead browser sign-in button | A-2 | `connector/hq/hq_connector/provider.py` |

Until that deploy, the deployed edge is still the reviewed `89e11c64…4f66c` baseline. Changing
this file is a security change, same rule as the allowlist.

| File | From the addendum | A1 change |
|---|---|---|
| `00-hq-allowlist.caddy`, `hq-dev.caddy`, `test-matrix.sh` | yes | none |
| `hq-dev/compose.yaml`, `stub-llm.mjs`, `up.sh`, `teardown.sh` | yes | none |
| `hq-dev/config.yaml` | yes | adds `plugins.enabled: [hq-a1-devtoken]` and a comment |
| `hq-dev/a1-devtoken/` | no | **new**: the A1-only auth provider (below) |
| `hq-dev/a1-devtoken.sh` | no | **new**: install / qr / rotate / remove for it |
| `hq-dev/a1-local-e2e.sh`, `hq-dev/e2e/` | no | **new**: the network-less end-to-end proof |
| `hq-dev/hq-connector.sh` | no | **A2, new**: installs C1's hq-connector (the real `hq-device` provider) and drives pairing |

## A1 dev-token provider (retired in A2)

**Retired.** A2 removed `hq-a1-devtoken` and its key from hq-dev (`./hq-connector.sh install`
does it first, Security C-3) and installed the real `hq-device` provider. hq-dev now matches
SA-13: `/api/status` reports `auth_providers == ["hq-device"]`. `a1-devtoken.sh` stays in the
tree only so A1's history is reproducible. Its `install`, `qr` and `rotate` refuse on a stack
that has the connector (`/opt/data/plugins/hq`, Security N-13); only `remove` still runs there.
The rest of this section is the A1 rationale.

### Why there was an A1 dev-token provider

The A1 card asks for the proof in "URL-remote token mode, token entered on the device". The
addendum makes hq-dev an hq-device-only backend (SA-13) whose edge only admits bearers shaped
like an hq-device JWS (SA-4), and it refuses `?token=` (SR-9). C1's real hq-device provider does
not exist yet. `hq-a1-devtoken` bridges that gap without touching the edge or the allowlist:

- The token is a real ES256 compact JWS with the exact SA-4 header `{"alg":"ES256","typ":"hq-device+jwt"}`,
  signed by a P-256 key generated inside the container's named volume. It never leaves the volume.
- The app sends it only as `Authorization: Bearer` to `POST /api/auth/ws-ticket`, then opens
  `/api/ws` with the 30 s ticket in `Sec-WebSocket-Protocol` (SA-5). Never in a URL.
- `verify_session` pins ES256 and the exact header, requires `aud = https://hq-dev.ourhost.example`,
  `sub` in `a1-test:`, `exp - iat <= 24 h`, not expired, and the current key id.
- `rotate` revokes every token at once.
- It refuses to register unless `dashboard.public_url` is exactly `https://hq-dev.ourhost.example`
  and no password provider is configured. It cannot be switched on for agentbox's `ai`/`hq`.
- It is **not** C1: one reusable token (no per-request jti), no device binding, no hardware key.
  Delete it when C1's hq-device provider is installed on hq-dev (A2).

Deviation from the addendum to flag for Security: SA-13 says hq-device is the only provider on
hq-dev. For A1 the only provider is `hq-a1-devtoken` instead (still no password surface).

## Run order

1. (Nick, root) SA-1 first if not done. Then SA-12:
   `sudo iptables -I INPUT -i br-hqdev -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP`
2. (Linus or Nick, as kuda) `cd dev-backend/hq-dev && ./up.sh`
   (`up.sh` builds `hqdev-hermes:3ac54e1012be` from `git archive`; the isolation probe must pass.)
3. (Nick) DNS + Caddy: see the A1 PR body. Then `./dev-backend/test-matrix.sh https://hq-dev.ourhost.example` from outside.
4. (Linus or Nick) `./hq-connector.sh install`. In this order it removes any `hq-a1-devtoken`
   plugin and key, copies `connector/hq` into the volume, enables it, restarts, and checks
   `auth_providers == ["hq-device"]`, `hermes hq doctor` and the addendum §3.4 posture.
   `./hq-connector.sh status` repeats the check and lists paired devices.
5. (Nick or Kuda, at a real terminal on agentbox) `./hq-connector.sh pair "Kuda S26"`. It shows the
   QR and the manual code, waits for the phone, then shows the phone's fingerprint and asks for
   confirmation. It refuses to run without a TTY (Security C-1/C-3: never from an agent session).
   `./hq-connector.sh devices` lists devices; `devices revoke|confirm|rename <id>` manages them.
6. Teardown within 7 days of the A2 sign-off (SA-14): `./hq-connector.sh remove; ./teardown.sh`.

The A1 order (`./a1-devtoken.sh install`, `qr`) is retired. Never run it alongside step 4.

## Local proof with no network at all

`hq-dev/a1-local-e2e.sh` runs the same image, caps and limits with the stub on `--network none`
and Hermes sharing only its loopback, then runs the app's own `src/proof/runtime-proof.ts`
(plus the vendored `@hermes/shared` client) in the container's Node. It needs no root, no DNS and
no Caddy, and removes everything on exit.
