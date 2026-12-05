# Runbook: install hq-connector on agentbox (dogfood, `hq.ourhost.example`)

Owner: **Nick** runs every step. Linus wrote it and does not run it: no agent session touches the
live Hermes, Caddy or DNS for this install. Kuda takes part in step 9 (the phone).

When: after the A3 PR (chat core) is merged to `main`. The connector at that commit is the one
installed. Total time is about 30 minutes, most of it waiting for DNS and the certificate.

Sources (do not re-decide anything here; they win if this runbook disagrees):

- Security addendum-1: `security/deliverables/2026-10-hq-mobile-threat-model-addendum-1.md` §1.3
  and `security/deliverables/2026-10-hq-addendum-1/{00-hq-allowlist.caddy,hq.caddy}` in the company
  repo (commit `de94110`).
- `connector/README.md` (config keys, revoke behaviour) and `docs/protocol/pairing.md`.

## Hard rules

1. **C-3: no `a1-devtoken` on agentbox, ever.** The A1 dev-token provider
   (`dev-backend/hq-dev/a1-devtoken/`, plugin name `hq-a1-devtoken`) was only for the throwaway
   hq-dev container and is retired. It must never be copied into `~/.hermes/plugins`, enabled in
   `~/.hermes/config.yaml`, or have a key under `~/.hermes`. It also refuses to register on any host
   except `hq-dev.ourhost.example`, but that is a backstop, not the control. Steps 1 and 4 check this.
2. **Pairing only from a real terminal, by a human** (Security C-1/C-3). Run `hermes hq pair` from
   an interactive SSH session (`ssh -t`). Never from an agent, cron job, Kanban worker or tmux pane an
   agent can read. The QR code and the manual code are one-time secrets: never paste them into
   Kanban, Basecamp, chat or a PR.
3. **No pairing before the outside test matrix passes 97/97** (SA-8).
4. **Caddy files go in unmodified.** Any change to `00-hq-allowlist.caddy` or `hq.caddy` is a
   security change and needs a PR reviewed by Anton (SA-9). No `basic_auth`, no extra routes and no
   `log_credentials` on `hq.ourhost.example` (SA-2).
5. Do not roll back SA-1 (the `basic_auth {` fix on `ai.ourhost.example`) for any reason.

## What agentbox looks like today (checked 2026-10-29, read-only)

| Item | State |
|---|---|
| Hermes | v0.23.4 (`3ac54e1012be`), `~/.hermes/hermes-agent` |
| Dashboard | `hermes-dashboard.service` (**user** unit, user `user`) on `127.0.0.1:9119` |
| Dashboard auth | `auth_required: true`, `auth_providers: ["basic"]` |
| `dashboard.public_url` | `https://ai.ourhost.example` |
| `voice.client_direct` | `false` |
| `plugins.enabled` | no `hq` |
| `~/.hermes/hq` | absent (no connector state yet) |
| Caddy | v2.11.2. `/etc/caddy/Caddyfile` ends with `import /etc/caddy/sites.d/*.caddy`. `ai.ourhost.example` has `basic_auth {` (SA-1 done). Reload through the admin API on `127.0.0.1:2019` |
| `/etc/caddy/sites.d/` | owned by `user`. Has `00-hq-allowlist.caddy` (byte-identical to addendum-1) and `hq-dev.caddy`. No `hq.caddy` yet |

If any of these differ when you start, stop and ask on the card.

## Step 0: get the exact connector

```bash
cd ~/work/hq && git fetch -q origin && git checkout --detach origin/main
git log -1 --format='%H %s'          # write this SHA on the card: it is what you install
test -f connector/hq/plugin.yaml && grep requires_hermes connector/hq/plugin.yaml
# expected: requires_hermes: ">=0.23.4,<0.24"
```

## Step 1: preflight (read-only)

```bash
hermes --version | head -1                       # Hermes Agent v0.23.4 ...
curl -s -H 'Host: ai.ourhost.example' http://127.0.0.1:9119/api/status \
  | python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["auth_required"], s["auth_providers"])'
# expected: True ['basic']

# C-3: nothing from A1 anywhere in the live home
ls ~/.hermes/plugins/
test ! -e ~/.hermes/plugins/hq-a1-devtoken && test ! -e ~/.hermes/hq-a1 && echo "C-3 ok"
grep -n 'a1-devtoken' ~/.hermes/config.yaml || echo "C-3 config ok"

# SA-1 still in place
grep -n 'basic_auth' /etc/caddy/Caddyfile           # must show `basic_auth {` (no path matcher)
```

## Step 2: back up

```bash
cp -p ~/.hermes/config.yaml ~/.hermes/config.yaml.bak-hq-$(date +%F)
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-hq-$(date +%F)
```

## Step 3: copy the plugin

```bash
rm -rf ~/.hermes/plugins/hq
mkdir -p ~/.hermes/plugins
tar -C ~/work/hq/connector --exclude=__pycache__ --exclude='*.pyc' -cf - hq | tar -C ~/.hermes/plugins -xf -
ls ~/.hermes/plugins/hq                      # plugin.yaml __init__.py dashboard hq_connector
```

The plugin creates its own state in `~/.hermes/hq/` (directory 0700, `hq.db` and `audit.log` 0600)
on first use. Do not create it by hand.

## Step 4: config

Edit `~/.hermes/config.yaml` by hand (do not use an agent):

1. Add a top-level `hq:` block:

   ```yaml
   hq:
     public_origin: https://hq.ourhost.example   # device-token audience; must match the hostname exactly
     deployment: dogfood                      # agentbox keeps the `basic` provider for ai.ourhost.example
     require_confirmation: true               # every new phone needs `confirm` at the terminal
   ```

2. Add `hq` to `plugins.enabled`. Leave the rest of the list alone, and make sure `hq` is **not**
   in `plugins.disabled`:

   ```yaml
   plugins:
     enabled:
       - compound-engineering-plugin
       - homeassistant
       - hq
   ```

3. Leave `dashboard.public_url: 'https://ai.ourhost.example'` and `voice.client_direct: false` as they
   are. The connector refuses to start if either one changes.

Then check the connector's view of it, and repeat the C-3 check:

```bash
hermes hq doctor
# expected: public_origin: https://hq.ourhost.example   deployment: dogfood
#           WARN  basic_provider_present: ...   (expected on agentbox: dogfood keeps `basic` for ai)
#           OK: the connector can be enabled.
# Any ERROR line, or "REFUSING": stop. Restore the backup (Rollback C) and post the output on the card.
grep -n 'a1-devtoken' ~/.hermes/config.yaml || echo "C-3 config ok"
```

## Step 5: restart the dashboard

The unit is a **user** unit: `/home/user/.config/systemd/user/hermes-dashboard.service`. There is no
system unit, so `sudo systemctl restart hermes-dashboard` fails with "Unit not found" — use `--user`
(no `sudo`), as below. Restarting also drops any Metro bundler or tunnel started as a child of the
unit (`KillMode=mixed`); restart those afterwards.

```bash
systemctl --user restart hermes-dashboard
sleep 5; systemctl --user is-active hermes-dashboard
curl -s -H 'Host: ai.ourhost.example' http://127.0.0.1:9119/api/status \
  | python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["auth_required"], sorted(s["auth_providers"]))'
# expected: True ['basic', 'hq-device']
journalctl --user -u hermes-dashboard -n 50 --no-pager | grep -i -E 'hq|error'   # no tracebacks
```

From outside, `ai.ourhost.example` must still be behind Caddy's basic auth (SA-1 checks):
`https://ai.ourhost.example/login`, `/api/status` and `/` each return **401**.

The messaging gateway (`hermes-gateway.service`) does not serve the app. Do not restart it for this.

This restart is also step 1 of the after-merge release checklist (`docs/CI.md`, "After the merge: the
release checklist"): a merge that touches `connector/` changes files, not the running process, and the
same restart is what loads new `plugins/hq` code for the phone app. The checklist's step 2 covers the
other half — a new `/api/plugins/hq/*` route needs an edge allowlist entry or it 404s before the
connector sees it.

## Step 6: DNS (Nick)

Create an **A record `hq.ourhost.example → 198.51.100.20`** (agentbox). No AAAA record. Then:

```bash
dig +short hq.ourhost.example A        # 198.51.100.20
dig +short hq.ourhost.example AAAA     # empty
```

Expect the name to show up in Certificate Transparency logs and get scanned within hours. The
design assumes that: everything the allowlist does not name returns a bare 404.

## Step 7: Caddy site block

`00-hq-allowlist.caddy` is already installed. Install `hq.caddy` from addendum-1 unmodified:

```bash
cd ~/work/company-repo && git fetch -q origin
git show origin/master:security/deliverables/2026-10-hq-addendum-1/hq.caddy > /tmp/hq.caddy
# The allowlist on disk must still be the addendum's (same sha256):
git show origin/master:security/deliverables/2026-10-hq-addendum-1/00-hq-allowlist.caddy | sha256sum
sha256sum /etc/caddy/sites.d/00-hq-allowlist.caddy
install -m 0644 /tmp/hq.caddy /etc/caddy/sites.d/hq.caddy && rm /tmp/hq.caddy

caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile     # admin API, 127.0.0.1:2019
journalctl -u caddy -n 30 --no-pager | grep -i -E 'hq.ourhost.example|certificate|error'
```

If `validate` fails on file permissions (for example the `/var/log/caddy` log writer), run that one
command with `sudo`. The reload still goes through the admin API.

`caddy validate` matters: `caddy adapt` does not compile the regexps. Wait until the log shows a
certificate obtained for `hq.ourhost.example` before step 8.

The site block sends `Host: ai.ourhost.example` upstream (the dashboard's single trusted host), strips
cookies and `Origin`, and returns a bare 404 for everything except the device-key routes, the
pairing route and the ticketed WebSockets.

## Step 8: outside test matrix (SA-8): the gate before any pairing

From a machine **outside** agentbox (laptop, phone hotspot, a VPS), using this repo's copy (it adds
`--http1.1` to the WebSocket rows, because curl negotiates HTTP/2 over TLS and cannot upgrade there):

```bash
./dev-backend/test-matrix.sh https://hq.ourhost.example
# last line must be:  RESULT: 97 passed, 0 failed
```

Paste the whole output on the card. Fake credentials only. Then re-run the SA-1 checks for `ai` (step
5). If any row fails, do not pair. Use Rollback A and post the failing rows for Anton.

What the matrix proves: `/login`, `/auth/*`, the SPA, `/api/pty`, `/api/config*`, `/api/env*`,
`/api/status`, `/api/audio/voice-config` and `/api/plugins/hq/admin/*` all return 404. Cookies,
Basic auth, `basic`-shaped bearers, HS256 headers and pair tokens on non-pair paths get 404.
`?token=`/`?internal=` get 400. Well-shaped fake device tokens reach the backend and get 401
(REST) or 403 (WS).

## Step 9: pair Kuda's phone (Nick at a real terminal, Kuda with the phone)

```bash
ssh -t user@agentbox                     # interactive session, not an agent pane
hermes hq pair --label "Kuda S26 Ultra"
```

1. The terminal shows a QR code and a manual code, valid for 5 minutes and usable once.
2. On the phone: HQ → Pair a backend → scan the QR (or type the manual code). The phone asks for the
   Class 3 biometric.
3. The terminal shows the phone's key fingerprint. Compare it with the fingerprint shown on the
   phone. Confirm only if they match. If you are interrupted, the device stays **pending**: use
   `hermes hq devices confirm <id>` after comparing, or `--deny`.
4. Check: `hermes hq devices` lists the phone as `active`, and `~/.hermes/hq/audit.log` has a
   `pair_redeem` line (and no codes or tokens).

## Step 10: smoke test on the phone (Kuda)

1. The Chats tab lists the profiles, and the default profile's sessions load.
2. New chat → "hello" → the reply streams in. Stop a long reply → it ends with "Stopped".
3. While a reply is running, type a follow-up and tap Queue → it runs as the next turn. Typing and
   tapping Steer instead nudges the running turn (shown as a steer bubble).
4. Turn on airplane mode for about 5 s during a reply, then turn it off → the reply resumes without
   gaps (reconnect replay).
5. Rename the chat, branch it, archive it and unarchive it.
6. More → this backend → Devices shows this phone as the current one.
7. Autonomy: type `/yolo` → the confirm sheet states the effect → hold → fingerprint → the "Autonomy
   on" banner appears. Tap Turn off (no fingerprint) → the banner goes. Cancel at the sheet or at
   the fingerprint sends nothing. `/config` is refused on the phone. Rules: `docs/CHAT.md`.

The same flow runs on every PR as `connector/tests/test_chat_e2e.py` against a real dashboard with a
stub model, so a failure here points at the network path or the edge, not the chat code.

## Rollback

Pick the smallest one that fixes the problem.

**A. Take the hostname off the internet (edge only).** The connector and the devices stay as they
are.

```bash
rm /etc/caddy/sites.d/hq.caddy
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

Leave `00-hq-allowlist.caddy` in place: `hq-dev.caddy` imports it. Never undo SA-1.

**B. Lost or compromised phone.**

```bash
hermes hq devices                         # find the id
hermes hq devices revoke <device_id>
systemctl --user restart hermes-dashboard   # also drops its kanban-events/audio streams (see below)
```

**C. Turn the connector off.**

```bash
cp -p ~/.hermes/config.yaml.bak-hq-<date> ~/.hermes/config.yaml   # or remove `hq` from plugins.enabled and the hq: block
systemctl --user restart hermes-dashboard
curl -s -H 'Host: ai.ourhost.example' http://127.0.0.1:9119/api/status \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["auth_providers"])'   # ['basic']
rm -rf ~/.hermes/plugins/hq
```

Keep `~/.hermes/hq/` (device table and audit log) unless Anton says otherwise. To archive it:
`tar -C ~/.hermes -czf ~/hq-state-$(date +%F).tgz hq && rm -rf ~/.hermes/hq`. Do Rollback A as
well, or the hostname will serve 401s from a backend that no longer knows the routes.

**D. Remove the name.** Delete the `hq.ourhost.example` A record (after A).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Everything on `hq.ourhost.example` is 404, even pairing | `hq.caddy` not loaded (reload skipped or failed `validate`), or the request shape is off (pairing must be `POST` with a `hq-pair+jwt` bearer) |
| Pairing or REST 401 with a good phone | `hq.public_origin` is not exactly `https://hq.ourhost.example` (token `aud`), or the phone clock is off by more than a minute |
| 400 from the dashboard | the Host rewrite is missing: `hq.caddy` must pass `ai.ourhost.example` upstream |
| `hermes hq doctor` says REFUSING | read the ERROR lines: usually `voice.client_direct` unset/true in a profile, `dashboard.public_url` changed, or Hermes outside `>=0.23.1,<0.24` |
| Phone says "This phone was removed from the backend" | it was revoked. Pair again (step 9) |
| A reply stops updating after a network blip and never recovers | report it on the card with the time. The app re-attaches with `session.activate` and catches up from the replay ring. If the ring was exceeded it reloads the chat |

## Known limits (accepted for dogfood)

- **Revoke does not close kanban-events or audio sockets** (Hermes core does not track them). Revoke,
  then restart the dashboard (Rollback B). This is a public-launch blocker (SR-7).
- `ai.ourhost.example/login` lists `hq-device` as a sign-in option. That page sits behind Caddy basic
  auth and is never routed on `hq`.
- No history paging over the wire yet (AC-59): a resumed chat loads the stored transcript once, and
  the phone pages it locally 30 items at a time.
