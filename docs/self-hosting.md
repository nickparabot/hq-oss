# Self-hosting: connect your own Hermes to the HQ app

This page is for you if you already run Hermes on your own server and want the HQ phone app to talk
to it. Muchiround does not run, see or reach your server: the app talks straight to a hostname you
own. Allow about 30 minutes.

## What you need

- A Linux server running **Hermes 0.23.x (0.23.4 or later)**, as a git install or the official
  Docker image. Other versions are refused (the connector is only verified on this range).
- A **dedicated hostname** for HQ, e.g. `hq.example.com`, pointing at the server (A record, plus
  AAAA if the server has IPv6). Use it for nothing else.
- **Caddy 2.11.2 or later** as the reverse proxy for that hostname. Other proxies are not supported
  yet.
- SSH access, and a terminal where you can run commands yourself.

## 1. Install the connector

From a checkout of the HQ repo, as the user that runs Hermes (not root):

```
connector/install.sh                    # git install
connector/install.sh --docker hermes    # official Docker image (container name "hermes")
```

It checks your Hermes version, copies the connector into every Hermes home (backups first) and
enables the plugin. Running it again is safe. If you add a Hermes profile later, run it again.

## 2. Configure it

```
hermes hq setup --host hq.example.com            # shows what would change; writes nothing
hermes hq setup --host hq.example.com --apply    # backs up each config.yaml, then writes
```

Setup sets the HQ hostname, `hq.deployment: selfhosted`, phone confirmation on, and
`voice.client_direct: false` in every profile (so your voice provider keys never reach a phone). It
never prints your existing config values, with one exception: the hostname of an existing
`dashboard.public_url`, which goes into your Caddy site file (never a user, path or query). A dry
run writes no config or Caddy file, though Hermes itself may still append lines to its own logs.
Options: `--profiles a,b` (which profiles the app sees),
`--dashboard-url` (only if you already have a separate dashboard hostname). In Docker, pass the same
options to the installer: `connector/install.sh --docker hermes --host hq.example.com [--apply]`
(it copies the Caddy files out of the container into the current directory).

It also writes two Caddy files into the current directory: `00-hq-allowlist.caddy` (the edge rules,
byte for byte as we ship them; setup prints its sha256) and `hq-hq.example.com.caddy` (your site).

## 3. DNS, firewall and Caddy

- DNS-only: **no CDN or proxy in front** (no Cloudflare orange cloud). It would see every request and
  could change the headers the edge relies on.
- Firewall: allow inbound 22, 80 and 443 only. With Docker, publish the dashboard as
  `127.0.0.1:9119:9119`, never `9119:9119`: Docker-published ports bypass ufw.
- Copy both Caddy files, **unmodified**, into a directory your Caddyfile imports (the allowlist must
  load first; setup prints the exact commands), then `caddy validate` and reload Caddy.
- On the HQ hostname: no `basic_auth`, no extra routes, no `log_credentials`, no wildcard site that
  also matches it. The edge refuses everything the app doesn't use, with an empty 404.
- Recommended: in Caddy's global options use `admin unix//run/caddy/admin.sock`, so local programs
  can't rewrite your edge through the admin port.

Then restart the Hermes dashboard so it loads the connector.

## 4. Check it

```
hermes hq doctor                                    # local checks: config, file modes, ports
hermes hq doctor --edge https://hq.example.com      # 36 read-only probes through your edge
```

`doctor --edge` uses fake credentials only, verifies your certificate like the phone does, and
prints PASS or FAIL per row with a fix for each failure. **Pairing stays locked until it passes on
this server** (the pass is recorded for 7 days, and again after each connector update). Then run it
once **from another machine** (a laptop, or a phone hotspot) to check that the dashboard, API and
Caddy admin ports are closed from the internet. Without Hermes on that machine:

```
python3 connector/hq/hq_connector/edge_probe.py https://hq.example.com
```

A pass means these probes behaved as expected, now, from there. It is not a penetration test.

## 5. Pair your phone

At **your own terminal** (over `ssh -t`), never from an agent, a script, cron, a Kanban worker or a
terminal pane an agent can read:

```
hermes hq pair
```

Scan the QR code in the HQ app, compare the key fingerprint on both screens, then answer `y`. The
code lasts 5 minutes and works once; don't paste or screenshot it. `pair` refuses without a real
terminal. That stops ordinary scripts and agent tools, but not a program on your server that runs as
your user and opens a terminal itself: treat your agents' shell access accordingly.

## 6. Push notifications (optional)

HQ works without push while the app is open. For push, ask us for a one-time enrolment token, then
`hermes hq relay enrol --url <relay URL>` (it prompts for the token). Our relay learns a random
backend id, your phones' push tokens, and per push a random event id and a priority bit: never
message content, your hostname, profiles or chat names. Google's FCM delivers the push. We may
refuse or withdraw enrolment to stop abuse, and delivery is not guaranteed.

## Revoke a phone

`hermes hq devices`, then `hermes hq devices revoke <id>`, **then restart the dashboard**: revoking
stops the phone's requests and chat at once, but its voice and kanban live streams close only on a
restart.

## Upgrade

Pull the new kit, run `connector/install.sh` and `hermes hq setup --host hq.example.com --apply`
again, install the new allowlist file it writes, reload Caddy, restart the dashboard and run
`doctor --edge` again. An old allowlist refuses new routes (they 404) and misses newer hardening.

## Uninstall

`hermes hq relay leave` (if enrolled), `connector/install.sh --uninstall`, remove the Caddy site
and delete the DNS record. Your config backups are listed by the uninstaller; config changes are
left in place.

## Troubleshooting

- `doctor --edge` FAIL lines carry a one-line fix each. The common ones: Caddy wasn't reloaded, the
  site block doesn't import the allowlist, a proxy or CDN is in front of Caddy, or the certificate
  isn't valid for the name.
- `doctor` says `plugin_modes` or `state_modes`: someone other than you could change the connector
  or read its keys. Run `chmod -R go-w <HERMES_HOME>/plugins/hq` and `chmod 700 <HERMES_HOME>/hq`.
- `pair` says the edge check is missing or old: run `hermes hq doctor --edge https://<host>` on the
  server.

## Security: what this does and doesn't do

- Your phone holds no passwords or API keys: a hardware-bound device key, and tokens that live at
  most 60 seconds and only work on your hostname.
- **A paired phone can do anything you can do on that Hermes**, including everything your agents
  can do. If your Hermes user can use `docker` or `sudo`, that is root on the box. Per-scope phone
  access (read-only, chat-only) doesn't exist yet. `doctor` and `pair` warn you when this applies.
- The fingerprint prompt on approvals protects against someone holding your unlocked phone; it is
  not yet enforced by your backend.
- Traffic is TLS to your server, not end-to-end: your server sees it in clear, as it always has.
- We can't vouch for your host. Your OS, Hermes, Caddy, DNS, firewall, SSH (keys only, no root
  login) and backups are yours, and so is incident response. Back up `<HERMES_HOME>/hq/` like you
  back up `.env`: it holds device keys, the audit log and the relay key.
- Supported: Hermes `>=0.23.4,<0.24`, Caddy, the allowlist unmodified. Anything else is untested.
- Found a vulnerability? Email **security@muchiround.com** (see [`SECURITY.md`](../SECURITY.md) for
  what to include, what's in scope and response times); please don't open a public issue.
