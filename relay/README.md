# hq-relay

The HQ push relay (R1, PRD S7 relay half). A small HTTPS service that turns a backend's "event `e`
happened" into a content-free FCM data message `{v, b, e, p}` for the phones paired to that
backend. It runs as its own Coolify application on the prod Coolify server, in its own container
and Docker network with its own SQLite volume (R-RELAY-1, `docs/BRIEF.md` locked ruling 13). Never
on agentbox.

- Contract (the API, auth, payload, limits, errors): [`docs/protocol/push-relay.md`](../docs/protocol/push-relay.md)
- Install on Coolify: [`docs/runbooks/relay-install.md`](../docs/runbooks/relay-install.md)

## Layout

```
relay/
  hq_relay/
    api.py          request handling (routes, auth, validation, limits, fan-out)
    server.py       stdlib threaded HTTP server; one log line per request, ids and counts only
    providers.py    PushProvider interface; FcmProvider (HTTP v1); ApnsProvider stub (I3)
    googleauth.py   service-account JWT -> OAuth access token (scope firebase.messaging only)
    credentials.py  loads the service-account JSON; refuses group/other-readable files and
                    files owned by anyone but root or the relay user (0400 then)
    store.py        SQLite: backends (hashed keys), devices (the four SR-16 fields), enrolment tokens
    ratelimit.py    in-memory sliding windows
    config.py       HQ_RELAY_* environment
    healthcheck.py  container HEALTHCHECK (GET /v1/health over loopback)
    cli.py          serve | check | admin (enrol-token, backends, test-push); refuses to run as root
  Dockerfile          pinned slim base, uid 10001, read-only-rootfs friendly, no build-time secrets
  docker-compose.yml  the Coolify app: isolation, read-only root, cap_drop ALL, key mount, limits
  .dockerignore       allowlist: only hq_relay/ and requirements.txt enter the build context
  requirements.in/.txt  cryptography, hash-pinned (pip --require-hashes, wheels only)
  tests/            pytest; fake Google OAuth + FCM on loopback, real HTTP; test_container.py
                    checks the packaging statically
  bin/test          test runner (private venv with pinned pytest + cryptography + PyYAML)
  bin/container-smoke  builds the image and proves the containment conditions on local Docker
```

## Dependencies

Python 3.12 (the image's `python:3.12.16-slim-bookworm`, pinned by digest) plus `cryptography`
(RS256 for the Google OAuth assertion), installed from `requirements.txt` with hashes. Bump the
base image and `requirements.txt` in a PR; `relay/bin/container-smoke` must pass on the bump.

## Tests

```
relay/bin/test              # all, incl. the static packaging checks (part of bin/ci)
relay/bin/test -k fcm       # a subset
relay/bin/container-smoke   # docker build + run-time containment checks (needs Docker)
```

## Environment

The image sets all of these; `docker-compose.yml` repeats them so the Coolify app is reviewable.
None of them is a secret.

| variable | image value | meaning |
|---|---|---|
| `HQ_RELAY_DB` | `/data/relay.db` | SQLite path on the `hq-relay-data` volume; directory 0700, file 0600 |
| `HQ_RELAY_FCM_CREDENTIALS` | `/run/secrets/fcm-service-account.json` | path of the read-only key mount (owner 10001, 0400) |
| `HQ_RELAY_HOST` / `HQ_RELAY_PORT` | `0.0.0.0` / `8787` | listen address inside the container (not published on the host; only the proxy on the app's own network reaches it). The code default is `127.0.0.1` |
| `HQ_RELAY_TRUST_PROXY` | `1` | behind the Coolify proxy: client address = last `X-Forwarded-For` hop |
| `HQ_RELAY_FCM_ENDPOINT` | `https://fcm.googleapis.com` | tests point it at the fake; https only, except loopback |
