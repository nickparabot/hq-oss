# hq-connect broker (HQ Connect)

The only holder of the Composio project key. Tenant Hermes profiles reach Composio **only** through
this service, with a per-(tenant, profile) bearer; the phone reaches it with its device key (E3).
Design: `engineering/deliverables/2026-11-hq-connect-spike.md` (company repo) §2–§6, threat model
SR-C1..SR-C34, spec v1.3 (approved 2026-11-02). Containment: **R-BROKER-1** (Nick, mirrors
R-RELAY-1) — see the header of `docker-compose.yml` for where each condition is enforced.

Slice status: **E1 skeleton**, **E2 `/mcp` + Google Calendar reads** (catalogue in `hq_broker/catalog/`,
allow-lists via `hqc allow`, per-profile Composio sessions, untrusted wrapping, metadata-only
Activity, held-result stub), **E3 connect flow (broker half)** (phone routes, ConnectService, the
`catalogue` auth-config table, `hqc app-set`/`app-allow`). E6 holds, E7 events.

Pin bump: `broker/bin/catalog-regen <toolkit> <version>` (TEST key), then classify every new slug in
`reviewed.json` and re-review any tool whose upstream hash changed; `tests/test_catalog.py` fails
until you do. `broker/bin/hermes-interop` proves AC-8 against the pinned Hermes image (in bin/ci).

## Layout

| Path | What |
|---|---|
| `hq_broker/store.py` | SQLite (own volume), numbered migrations, every tenant row keyed by `tenant_id`; tenant-facing calls take a `Principal` and scope in SQL |
| `hq_broker/identity.py` | bearers (`hqcb_` + 256 bits, stored as SHA-256), opaque ids, `user_id = t_<HMAC(key, Visa org id)>` (SR-C4, AC-2) |
| `hq_broker/app.py` | Starlette ASGI app; `ROUTES` is the whole contract (anything else is 404) and drives the tenancy suite |
| `hq_broker/composio.py` | the `ComposioClient` interface and the session builder: `instant:false`, direct-tools preset, pinned versions, never `require_approval`, read-back check |
| `hq_broker/secretfile.py` | file-mounted secrets: 0400, owner root/broker, no symlinks, redacted repr |
| `hq_broker/cli.py` | `hqc` ops CLI and `serve` |
| `tests/fakes.py` | `FakeComposio`: every test uses it; it enforces the locked rules |
| `tests/test_tenancy.py` | SR-C25 / AC-6: A's bearer with B's ids → the same 404 as an unknown id |
| `hq_broker/connect.py` | E3 connect flow (enrol, start, tab, verifier, apps, disconnect); diagram in its docstring |
| `hq_broker/connect_store.py` | attempts, devices, catalogue, allow-list rows, challenges, jti replay cache |
| `hq_broker/visa.py` | Visa token verifier (from the connector's C-V1), multi-tenant: the org is pinned per call |
| `hq_broker/devicejws.py` | `hqc-enrol+jwt` (new key, self-signed, `ath`) and `hqc-req+jwt` (enrolled key, challenge, method, path, body hash) |
| `hq_broker/oidc.py` | the broker's PKCE web client for the owner check in the tab (no client secret) |
| `hq_broker/composio_http.py` | the real Composio client for `link`, `complete_auth`, list, revoke, delete (stdlib, no redirects) |
| `tests/fakevisa.py`, `tests/connectkit.py` | fake Visa issuer (ES384, Logto's org-token rules), phone and browser stand-ins |
| `tests/test_connect.py` | the E3 refusals: forged callback, replayed `session_uri`, missing cookie, staff, other tenant's owner |

## Connect flow (E3)

```
phone  POST /v1/challenge                         -> {challenge}           (single use, 120 s)
phone  POST /v1/devices/enrol  HQC-Enrol <jws>    {visa_token, id_token}  -> {device_key_id}
         visa_token: Visa org token, aud = HQC_PUBLIC_ORIGIN, organization_id = the tenant's org,
         client = HQ Native app, scope hqc:connect + hqc:approve (owner role only, G5);
         id_token nonce = b64url(SHA-256("hqc-enrol-v1" || challenge || jkt)), auth_time <= 5 min
phone  POST /v1/connect/start  HQC-Device <jws>   {app}  -> {attempt_id, start_url, expires_at}
phone  GET  /v1/apps           HQC-Device <jws>          -> {apps: [{app, state, label, connection_id}]}
phone  POST /v1/connections/{cn}/disconnect  HQC-Device  -> revoke, delete, provider checklist
tab    GET /c/<ticket>  -> burn ticket, __Host-hqc cookie, Visa /auth (prompt=none, max_age=600)
tab    GET /v/visa      -> code -> refresh -> org token for the tenant's org: must be an owner
tab    GET /v/oauth     -> Composio's callback verifier: complete_auth + id checks -> done
```

Settings (public identifiers, env): `HQC_PUBLIC_ORIGIN` (also the Visa API resource and token
audience), `HQC_VISA_ISSUER`, `HQC_VISA_NATIVE_CLIENT_ID`, `HQC_VISA_WEB_CLIENT_ID`,
`HQC_APP_DONE_URL` (the App Link `/app/connect/done`; empty = a broker "Connected" page),
`HQC_VISA_JWKS_FILE` (default `/data/visa-jwks.json`). Until origin and both client ids are set,
every connect route is a plain 404.

Before the first live connect (gates, not code): G2 sets Composio's callback verifier to
`<origin>/v/oauth` on the project; G3 the hostname; G5 creates in prod Visa the API resource
`<origin>` with `hqc:connect` and `hqc:approve` on the **owner** org role only, a web application
(PKCE, redirect URI `<origin>/v/visa`, refresh tokens always issued) and org MFA.

## Secrets (never env, image, git, build args or logs)

Three host files, owner `10002:10002`, mode `0400`, placed by hand under
`/data/hq-connect/secrets/` on the broker host and bind-mounted read-only:

| File | What |
|---|---|
| `hqc-user-id-key` | ≥ 32 random bytes (`head -c 48 /dev/urandom \| base64 -w0`). Keys `user_id`. **Losing it orphans every connection**: back it up with the other prod secrets |
| `composio-api-key` | the scoped broker key (G2) |
| `composio-webhook-secret` | from the webhook subscription (E7) |

`serve` and `check` refuse to start if any file is missing, group/other-readable or writable, and if
any `HQC_*KEY*/SECRET/TOKEN` variable carries a value instead of a `*_FILE` path.

## Ops CLI (inside the container, as the broker user)

```
docker exec <ctr> hqc tenant-add ayandas-salon --visa-org <logto org id>
docker exec <ctr> hqc profile-token ayandas-salon frontdesk   # bearer printed ONCE to stdout
docker exec <ctr> hqc rotate ayandas-salon frontdesk          # old bearer -> 401 at once
docker exec <ctr> hqc revoke ayandas-salon frontdesk          # offboarding (SR-C17)
docker exec <ctr> hqc pause ayandas-salon | hqc resume ...    # per-tenant pause: no calls (BR-38)
docker exec <ctr> hqc hold-all on|off|status                  # broker-wide hold everything (BR-38)
docker exec <ctr> hqc tenants | hqc profiles <slug>
# E3
curl -s https://visa.ourco.example/oidc/jwks | docker exec -i <ctr> hqc visa-jwks
docker exec <ctr> hqc app-set googlecalendar --auth-config ac_... --kind managed
docker exec <ctr> hqc app-allow ayandas-salon frontdesk googlecalendar
docker exec <ctr> hqc connect-link ayandas-salon googlecalendar   # one-time URL; owner signs in
docker exec <ctr> hqc connections ayandas-salon | hqc disconnect ayandas-salon <cn_...>
docker exec <ctr> hqc devices ayandas-salon | hqc device-revoke ayandas-salon <dk_...>
```

A bearer goes straight into the tenant profile's `.env` as `HQ_CONNECT_TOKEN` (E4). Never paste one
into Kanban, Basecamp, chat or a PR.

## Tests

- `broker/bin/test` — all tests (in `bin/ci`). Fake Composio, throwaway DB, real HTTP on loopback.
- `broker/bin/tenancy-check` — the tenancy suite plus the E3 connect abuse cases as a pre-release
  report (AC-85, BR-40).
- `tests/test_composio_live.py` — opt-in read-only contract check against the TEST project
  (`HQC_LIVE_CONTRACT=1` plus `COMPOSIO_API_KEY`); skipped in `bin/ci`.
- `broker/bin/container-smoke` — builds the image and proves non-root, read-only rootfs, no caps,
  limits, 0400 secrets, fail-closed, and no secret value in `docker inspect`, env, history or logs
  (AC-44, AC-1). Needs Docker; run by hand on broker changes and paste the summary in the PR.
