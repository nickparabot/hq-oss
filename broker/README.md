# hq-connect broker (HQ Connect)

The only holder of the Composio project key. Tenant Hermes profiles reach Composio **only** through
this service, with a per-(tenant, profile) bearer; the phone reaches it with its device key (E3).
Design: `engineering/deliverables/2026-11-hq-connect-spike.md` (company repo) §2–§6, threat model
SR-C1..SR-C34, spec v1.3 (approved 2026-11-02). Containment: **R-BROKER-1** (Nick, mirrors
R-RELAY-1) — see the header of `docker-compose.yml` for where each condition is enforced.

Slice status: **E1 skeleton** (this). E2 adds `/mcp`, E3 the connect flow and phone routes, E6 holds,
E7 the Composio webhook and event ingestion.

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
```

A bearer goes straight into the tenant profile's `.env` as `HQ_CONNECT_TOKEN` (E4). Never paste one
into Kanban, Basecamp, chat or a PR.

## Tests

- `broker/bin/test` — all tests (in `bin/ci`). Fake Composio, throwaway DB, real HTTP on loopback.
- `broker/bin/tenancy-check` — the tenancy suite as a pre-release report (AC-85).
- `broker/bin/container-smoke` — builds the image and proves non-root, read-only rootfs, no caps,
  limits, 0400 secrets, fail-closed, and no secret value in `docker inspect`, env, history or logs
  (AC-44, AC-1). Needs Docker; run by hand on broker changes and paste the summary in the PR.
