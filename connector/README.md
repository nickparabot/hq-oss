# hq-connector

A Hermes user plugin (`hermes >=0.23.1,<0.24`) that serves the HQ mobile app. It provides:

* the **`hq-device` dashboard-auth provider**: ES256 device tokens (60 s or less, single-use
  `jti`), checks for revoked and pending devices, and on revoke closes the device's `/api/ws`
  (chat) sockets. Its kanban-events and audio sockets are **not** closed (see "Revoking a device");
* **pairing**: a one-time QR code plus a manual code (5 min, single use), redeemed on the token
  route `POST /api/plugins/hq/pair/redeem`, with operator confirmation;
* **Muchiround Visa pairing** (HQ D11 C-V2, off unless `hq.visa.enabled`): the token routes
  `POST /api/plugins/hq/pair/visa/challenge` and `POST /api/plugins/hq/pair/visa` verify the phone's
  Visa tokens offline against a static JWKS file and create a device with a role (owner, staff,
  viewer). The **first owner phone** of a tenant whose org MFA is ops-attested
  (`hq.visa.first_owner_auto_adopt: true` + a recorded `first_owner_mfa_attested_at`) is created
  **active** in that request (SR-43 / PO-1, `approved_by: visa:first-owner`); every other phone is
  created pending — an owner phone's Class 3 approval-key signature
  (`POST devices/{id}/confirm-by-owner`), or, on a tenant with no attestation, ops
  (`hermes hq devices confirm`, the fallback). Roles are enforced on the connector's own routes only;
  Hermes routes need SR-8 (pairing.md 10.6);
* the **device table**: SQLite at `$HERMES_HOME/hq/hq.db` (directory 0700, file 0600), plus an
  allowlisted audit log at `$HERMES_HOME/hq/audit.log`;
* the **`hermes hq` CLI**: `pair`, `devices [revoke|confirm|rename]` and `doctor`;
* **start-up self-checks**: the connector refuses to enable when `voice.client_direct` is true or
  unset (root or any profile), when `dashboard.public_url` is unset, loopback or not https, when
  `hq.public_origin` is invalid, when the Hermes version is out of range, when the gate is off, or
  (managed only) when basic auth is present.

The wire protocol is in [`docs/protocol/pairing.md`](../docs/protocol/pairing.md). Push, inbox and
the decision log (C2) are in [`docs/protocol/connector-push.md`](../docs/protocol/connector-push.md):
hooks in every process write a content-free outbox; one sender in the dashboard process delivers it
to the relay (`hermes hq relay enrol|status|rotate|leave`, `hermes hq push status|test`,
`hermes hq decisions`). Hooks only fire in profiles that load the plugin: install it in each
profile whose approvals or Kanban blocks should push.

## Layout

```
connector/
  hq/                    the plugin directory (this is what gets installed)
    plugin.yaml          name hq, requires_hermes ">=0.23.1,<0.24"
    __init__.py          register(ctx): provider + CLI + token route
    dashboard/           manifest.json + plugin_api.py (mounted at /api/plugins/hq/)
    hq_connector/        core (loaded once as `hermes_hq_connector`)
      _vendor/qrcodegen  Nayuki QR Code generator (MIT), unmodified
  tests/                 pytest suite, reference client (hqclient.py), e2e boot shim
  bin/test               test runner
```

## Configuration (root `config.yaml`)

```yaml
hq:
  public_origin: https://hq.ourhost.example   # device-token `aud`; the HQ hostname
  deployment: dogfood                      # dogfood (default, Muchiround's server only) | selfhosted | managed
  require_confirmation: true               # always on for selfhosted and managed
voice:
  client_direct: false                     # required (A.3)
dashboard:
  public_url: https://ai.ourhost.example      # required, https, not loopback
plugins:
  enabled: [hq]
```

On your own server (bring-your-own Hermes), don't edit this by hand: `connector/install.sh` copies
the plugin and `hermes hq setup --host <hq hostname>` prints the changes (`--apply` writes them,
with backups, and sets `deployment: selfhosted`). It also writes the Caddy files for the hostname.
Setup never pairs: run `hermes hq pair` yourself at a real terminal.

With `deployment: selfhosted`, `hermes hq doctor` adds the BYO host checks (dev-token plugin absent,
plugin and state file modes, dashboard and API server binds, Caddy admin port, clock, relay key age,
stale devices; `--byo` runs them on any deployment, `--edge-file PATH` compares an installed
allowlist with the kit's). `hermes hq doctor --edge https://<host>` probes the edge with 36 read-only
rows and records the result; `hermes hq pair` and `devices confirm` refuse without a passing record
less than 7 days old and without a real terminal. The operator guide is
[`docs/self-hosting.md`](../docs/self-hosting.md); the ids (BYO-n, E-n) are the Security baseline's.

## Integrations and asks (C3, optional, read-only)

GitHub PR status (through the backend's own `gh` login) and Coolify deploy status. Both are off
until configured, both read only allowlisted repos and apps, and no token, path or URL ever
reaches the phone. A merge or deploy **ask** is a decision delivered to the asking agent, which runs
its own gate. The connector never calls a merge or deploy API (R6, `tests/test_integrations_r6.py`).

```yaml
hq:
  integrations:
    github: {enabled: true, repos: [example-org/hq]}
    deploy:
      enabled: true
      provider: coolify
      base_url: https://coolify.example.com
      token_file: ~/.config/hq/coolify-token     # 0600, a read-only Coolify token
      apps: {zim-platform: {uuid: abcd1234, environment: production}}
```

```
hermes hq integrations [--json]       what is on, and why not (never secrets)
hermes hq ask merge --repo OWNER/NAME --pr N --sha HEAD --recommend approve --reason "..."
hermes hq ask deploy --app NAME [--env production] --commit SHA40 --recommend approve --reason "..."
hermes hq ask wait <ask_id>           exit 0 when answered, 3 on timeout
hermes hq ask done|declined <ask_id>  report the agent's own gate result (AC-30)
```

Routes, the ask lifecycle and the edge allowlist rows are in
[`docs/protocol/connector-integrations.md`](../docs/protocol/connector-integrations.md).
`connector/bin/contract` checks the app gateway contract manifest (AC-63).

## Install (later; Nick runs it on agentbox, not part of C1)

Copy `connector/hq` to `$HERMES_HOME/plugins/hq`, add `hq` to `plugins.enabled`, set the
config above, run `hermes hq doctor`, then restart the dashboard. The agentbox steps (Caddy, DNS, the
outside test matrix, pairing, rollback) are in [`docs/runbooks/agentbox-install.md`](../docs/runbooks/agentbox-install.md). **The test suite never installs
anything** into `~/.hermes` or a profile.

## Revoking a device

```
hermes hq devices                      # find the device id
hermes hq devices revoke <device_id>   # or DELETE /api/plugins/hq/devices/<id> from another device
```

What a revoke does, at once: the device's tokens are refused (401), its unused ws-tickets are
purged, its REST requests get 401, and the dashboard closes its chat (`/api/ws`) sockets with code
4403 within about a second (also when the revoke comes from the CLI in another process).

What it does **not** do: Hermes core does not track the kanban-events and audio WebSockets, so a
revoked device keeps any such stream it already has open. The kanban stream is a read-only event
feed; the audio streams can run up STT/TTS spend. Neither can run commands or approve anything.

**Lost or compromised device: revoke it, then restart the dashboard.** The restart drops every
socket; the revoked device cannot open new ones. The revoke command and the DELETE response
(`sockets_not_closed`, `note`) both say this. Until core tracks those sockets this is a
public-launch blocker (SR-7); it is accepted for dogfood.

## Tests

```
connector/bin/test                 # everything, including the real-dashboard e2e test
connector/bin/test -m 'not e2e'    # unit/integration only
```

`bin/test` uses the interpreter and packages of the installed `hermes` launcher (the managed
environment in `~/.hermes/installs/*/facts.json`; override with `HERMES_PYTHON`). It reads those
packages and never changes them. Pytest goes in a private venv, `connector/.venv`. Every test runs
against a throwaway `HERMES_HOME` under `~/.cache/hq-connector-tests`. The runner refuses to use a
path under `~/.hermes`, and a session guard fails the run if `~/.hermes/hq` changes. Each run gets
its own `mkdtemp` dir `~/.cache/hq-connector-tests/run.XXXXXXXX` (pytest `--basetemp` plus the
fallback `HERMES_HOME`), removed on exit (`HQ_KEEP_TEST_RUN=1` keeps it for debugging; dirs left by
a hard kill are swept after a day). Two runs never share e2e dirs: the old fixed `run/` basetemp was
wiped by whichever pytest started second.

* `test_e2e_dashboard.py` boots a real `hermes dashboard` (gate on, managed posture) with the
  plugin copied into the throwaway home. It then runs pair (CLI) → redeem → pending refused →
  confirm (CLI) → device bearer → `jti` replay refused → ws-ticket → `/api/ws` `gateway.ready` →
  revoke (CLI, another process) → socket closed 4403 → 401.
  `tests/e2e_hermes.py` runs the real `hermes_cli.main`. It skips only the bootstrap's per-data-root
  dependency sync, which would otherwise build a whole environment for the throwaway home.
* `test_app_client_e2e.py` and `test_chat_e2e.py` run the app's own TypeScript in Node against
  the same kind of dashboard: pairing/revoke, and the chat stack (create, stream, tool card, steer,
  Stop, queue drain, socket drop + replay, rename/branch/archive, resume). The chat test points the
  model at `stub_llm.py`, a loopback OpenAI stub, so it needs no provider key.
* `test_contract_hermes.py` pins the Hermes seams the connector uses. Private seams are checked
  by source, so a patch release that moves one fails here first.

The root `bin/ci` runs this suite as the "Connector: pytest" step.
