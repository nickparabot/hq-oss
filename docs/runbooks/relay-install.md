# Runbook: install the HQ push relay on the Coolify server (R1, R-RELAY-1)

Owner: **Nick** does the Coolify, DNS and verification steps. **Kuda** does the two credential steps
by hand (the Firebase key in step 2 and, later, the enrolment token handover in step 8), because
those secrets must never pass through agentbox or an agent session. Linus wrote this runbook and
runs none of it.

When: after the R1 PR is merged to `main`, and only with Kuda's go on the hold card. Time: about
45 minutes, most of it Firebase setup and waiting for DNS and the certificate. Spend: none; it
runs on the existing prod Coolify server (198.51.100.10).

Sources (they win if this runbook disagrees): `docs/BRIEF.md` locked ruling 13 (**R-RELAY-1** and
its eight containment conditions), `docs/protocol/push-relay.md` (the contract), threat model B.4
and SR-14 to SR-18, PRD AC-39 and AC-45. The packaging is `relay/Dockerfile` and
`relay/docker-compose.yml`; `bin/ci` checks both statically (`relay/tests/test_container.py`).

## Hard rules

1. **Its own Coolify application, its own container, its own Docker network** (condition 1). Never
   added to another app's stack or network, and never on agentbox (condition 8). "Connect To
   Predefined Network" stays **off**: that would attach the shared `coolify` network.
2. **The FCM service-account key never touches agentbox, git, Kanban, Basecamp, chat, a PR, the
   Coolify UI or database, a build arg, an env var or an EAS build environment** (SR-18, condition
   4). It goes from Kuda's own computer straight to one file on the Coolify server.
3. **Enrolment tokens are one-time secrets.** Create them in the relay container from an
   interactive SSH session, hand them over from a human terminal, never paste them anywhere
   written down.
4. **No access logs for the relay's routes** (contract §8). Step 6 checks the proxy.
5. **Containment is verified, not assumed.** If any check in step 5 shows something else (an extra
   network, a writable root filesystem, a missing limit, an extra mount), stop the app and tell
   Linus and Anton. Don't patch it live in the Coolify UI; fix it in the compose file through a PR.
6. Changes to `relay/Dockerfile` or `relay/docker-compose.yml` go through a PR, with
   `relay/bin/container-smoke` output in it.

## 0. Before you start

- [ ] R1 PR merged; note the merge commit `<SHA>`.
- [ ] Kuda's go recorded on the hold card.
- [ ] A Firebase project for HQ owned by Kudapara exists, or Kuda creates it in step 2 (L-19).
- [ ] The hostname, `<HQ_RELAY_HOSTNAME>`. Nick picks it (for example `hq-push.<your domain>`). It
      is used only in Coolify's domain field and DNS, not in the repo.
- [ ] Nobody on the host owns uid 10001 (the relay user's uid in the image and on the key file):
      `getent passwd 10001` prints nothing. If it prints a user, stop and tell Linus.

## 1. DNS

Create an `A` record for `<HQ_RELAY_HOSTNAME>` pointing at 198.51.100.10, **no AAAA record**
(the host's IPv6 goes through docker-proxy, which hides the client address the relay rate-limits
by), **DNS-only** (no CDN proxy in front: the relay rate-limits by the client address the
Coolify proxy appends, contract §6). Wait until `dig +short <HQ_RELAY_HOSTNAME>` returns the server.

## 2. FCM credential (Kuda, by hand)

In the Google Cloud console for the HQ Firebase project:

1. Make sure the **Firebase Cloud Messaging API** is enabled (Firebase console → Project settings
   → Cloud Messaging).
2. IAM & Admin → Roles → **Create role**: title `HQ relay sender`, ID `hqRelaySender`, one
   permission: **`cloudmessaging.messages.create`**. That is the only permission the send API needs
   (contract §9). Don't use the broader predefined `Firebase Cloud Messaging API Admin` role.
3. IAM & Admin → Service accounts → **Create**: `hq-relay`. Grant it only the `hqRelaySender` role.
4. On that service account: Keys → Add key → **JSON**. The browser downloads it to **your own
   computer**. (If key creation is blocked by the org policy
   `iam.disableServiceAccountKeyCreation`, stop and tell Nick; don't weaken the policy alone.)
5. From your computer, straight to the Coolify server (not through agentbox):

   ```sh
   scp ~/Downloads/<project>-<id>.json root@198.51.100.10:/root/fcm.json
   ssh root@198.51.100.10 '
     install -d -m 0700 -o 10001 -g 10001 /data/hq-relay /data/hq-relay/secrets &&
     install -m 0400 -o 10001 -g 10001 /root/fcm.json /data/hq-relay/secrets/fcm-service-account.json &&
     shred -u /root/fcm.json'
   ```

   Then delete the download on your computer (and empty the trash).
6. Check it without printing it:
   `ssh root@198.51.100.10 'stat -c "%u:%g %a %F" /data/hq-relay/secrets/fcm-service-account.json'`
   must print `10001:10001 400 regular file`.

This is a plain host file. Coolify doesn't create, store or manage it; the compose file only
bind-mounts it read-only into the relay container (`create_host_path: false`, so a missing file
fails the deploy instead of creating an empty directory). The relay refuses to start if the file
is readable by group or others, writable, owned by anyone but uid 10001 or root, or not a regular
file. Nobody pastes the key's contents anywhere, ever.

## 3. Create the Coolify application

In the Coolify dashboard (no API tokens or scripts needed):

1. **Project:** a new project `HQ` (environment `production`), so the relay shares no project,
   environment variables or shared variables with zim-platform or MudiwahoodTV.
2. **+ New Resource → Private Repository** (GitHub App or deploy key with read access to
   `example-org/hq` only). Branch `main`.
3. **Build Pack: Docker Compose.** Base Directory `/relay`, Docker Compose Location
   `/docker-compose.yml`. Server: the prod server; destination: its default Docker destination.
4. **Pin the commit:** set "Git Commit SHA" to `<SHA>` (not `HEAD`), so a later push to `main`
   can't redeploy the relay by itself. Leave automatic deploys from webhooks **off**.
5. **Domains:** on the `hq-relay` service, `https://<HQ_RELAY_HOSTNAME>:8787` (the `:8787` tells
   the proxy the container port; the public side is 443).
6. **Settings:** "Connect To Predefined Network" **off**. Preview deployments **off**. Don't add
   environment variables: the ones Coolify shows come from the compose file and none is secret.
   Don't add storages in the UI (the compose file is the source of truth).
7. **Deploy.** The build log shows the digest-pinned base, `pip install --require-hashes` and the
   compose being started. Wait until the service is **running (healthy)**.

## 4. Find the container

On the server, as root:

```sh
C="$(docker ps --filter name=hq-relay --format '{{.Names}}')"; echo "$C"   # exactly one name
NET="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$C")"; echo "$NET"
```

## 5. Verify containment (conditions 1 to 6)

Each command lists what it must print. Record the outputs on the hold card (they contain no
secrets).

**Condition 1, network.**

```sh
echo "$NET" | wc -w                                          # 1  (one network: the stack's own)
docker network inspect $NET -f '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}' | sort
                                                             # only "$C" and coolify-proxy
docker network inspect coolify -f '{{range .Containers}}{{.Name}} {{end}}' | grep -c hq-relay   # 0
docker port "$C"                                             # (nothing: no published ports)
```

`$NET` must not be `coolify` or any other app's network. If the proxy isn't on `$NET`, the domain
won't work (Coolify normally connects it); fix that in Coolify, not by adding networks.

**Condition 2, user, filesystem, privileges.**

```sh
docker inspect -f 'user={{.Config.User}} ro={{.HostConfig.ReadonlyRootfs}} priv={{.HostConfig.Privileged}} drop={{.HostConfig.CapDrop}} add={{.HostConfig.CapAdd}} sec={{.HostConfig.SecurityOpt}}' "$C"
            # user=10001:10001 ro=true priv=false drop=[ALL] add=[] sec=[no-new-privileges:true]
docker exec "$C" id -u                                       # 10001
docker exec "$C" sh -c 'grep CapEff /proc/1/status'         # CapEff: 0000000000000000
docker exec "$C" sh -c 'touch /opt/x; touch /etc/x'         # both: Read-only file system
docker exec "$C" sh -c 'touch /data/.w && rm /data/.w && echo data-writable'   # data-writable
```

**Conditions 2 to 4, mounts.**

```sh
docker inspect -f '{{range .Mounts}}{{.Type}} {{.Source}} -> {{.Destination}} rw={{.RW}}{{"\n"}}{{end}}' "$C"
```

Exactly these, nothing else (no `docker.sock`, no other host path, no other app's volume):

```
volume /var/lib/docker/volumes/<prefix>_hq-relay-data/_data -> /data rw=true
bind /data/hq-relay/secrets/fcm-service-account.json -> /run/secrets/fcm-service-account.json rw=false
```

(The tmpfs at `/tmp` shows under `.HostConfig.Tmpfs`, not here.) Then:

```sh
docker exec "$C" stat -c '%u %a' /data /data/relay.db /run/secrets/fcm-service-account.json
            # 10001 700 / 10001 600 / 10001 400
docker exec "$C" sh -c 'echo x >> /run/secrets/fcm-service-account.json'   # Read-only file system
docker exec "$C" env | grep -Ei 'key|secret|token|passw' | grep -v '^GPG_KEY='   # nothing
```

(`GPG_KEY` is the Python base image's public release-signing fingerprint, not a secret.)

**Condition 6, limits.**

```sh
docker inspect -f 'mem={{.HostConfig.Memory}} swap={{.HostConfig.MemorySwap}} cpu={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}}' "$C"
            # mem=268435456 swap=268435456 cpu=500000000 pids=64
docker stats --no-stream "$C"                                # MEM LIMIT 256MiB
```

If Coolify dropped any of these compose keys (an older Coolify might), stop: don't go live. Tell
Linus with the `docker inspect` output.

**Config and credentials.**

```sh
docker exec "$C" python -m hq_relay check
            # ok: config, FCM credentials (file permissions and shape), database (0 backends)
```

## 6. Proxy: hostname, routes, no access log (condition 5, contract §8)

1. Check whether the Coolify proxy writes access logs:

   ```sh
   docker inspect coolify-proxy -f '{{.Config.Image}}'
   docker inspect coolify-proxy -f '{{json .Config.Cmd}}' | tr ',' '\n' | grep -i accesslog
   ```

   No `accesslog` flag: nothing to do. If access logging is on (Traefik), turn it off for the
   relay's routers only: find the router names in
   `docker inspect "$C" -f '{{json .Config.Labels}}' | tr ',' '\n' | grep 'routers\.'`, and add
   `traefik.http.routers.<router>.observability.accesslogs=false` for each relay router through a
   compose-file PR (needs Traefik 3.3 or later; if the proxy is older, stop and decide with Nick
   and Anton). Then repeat a request from item 2 and confirm the relay's hostname doesn't appear
   in the proxy's access log.
2. From outside (your machine):

   ```sh
   H=https://<HQ_RELAY_HOSTNAME>
   curl -sS $H/v1/health                                                      # {"ok":true}
   curl -sS -D - -o /dev/null $H/v1/health | grep -i strict-transport         # max-age=31536000 (HEAD is 501)
   for p in / /v1 /metrics /api/plugins/hq/inbox; do curl -s -o /dev/null -w "$p %{http_code}\n" $H$p; done
                                                                              # all 404
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST $H/v1/events \
     -H 'Content-Type: application/json' -d '{"e":"evt_12345678","p":0}'     # 401
   head -c 5000 /dev/zero | tr '\0' x | curl -sS -o /dev/null -w '%{http_code}\n' -X POST $H/v1/events \
     -H 'Content-Type: application/json' --data-binary @-                     # 413
   curl -sS -o /dev/null -w '%{http_code}\n' http://<HQ_RELAY_HOSTNAME>/v1/health   # 301/308 to https
   # Anton N-2: a spoofed X-Forwarded-For must not reset the bad-auth limit (the proxy's own
   # appended address counts). 22 bad-auth POSTs, each claiming a different client:
   BAD=not-a-relay-key                                                        # deliberately wrong
   for i in $(seq 1 22); do curl -sS -o /dev/null -w '%{http_code} ' -X POST $H/v1/events \
     -H "X-Forwarded-For: 203.0.113.$i" -H "Authorization: Bearer $BAD" \
     -H 'Content-Type: application/json' -d '{"e":"evt_12345678","p":0}'; done; echo
                                                                              # 20 x 401, then 429 429
   ```

The relay itself only answers the contract routes and `/v1/health`, and refuses bodies over
4096 bytes before reading them, so these results don't depend on the proxy configuration.

## 7. Logs: what you should and shouldn't see

`docker logs "$C"` shows `hq-relay 0.1.0 listening on 0.0.0.0:8787` at start, then one line per
request: `INFO POST /v1/events 200 312ms b=<backend id> sent=1 failed=0 pruned=0`. The same lines
appear in Coolify's log view. You should **never** see a device token, an event id, a key
(`hqrk_…`), an enrolment token (`hqre_…`), a request body or a client address. If you do, stop the
app and tell Linus and Anton (that is an SR-16 bug). Container logs rotate at 3 × 10 MB.

## 8. Enrol a backend (agentbox)

1. On the Coolify server, from your own interactive SSH session:
   `docker exec -it "$C" python -m hq_relay admin enrol-token create` (one use, 24 h). It prints
   the token once. (`admin` runs as the relay user by default; the relay refuses to run as root,
   so don't add `-u 0`.)
2. On the backend: `hermes hq relay enrol --url https://<HQ_RELAY_HOSTNAME>` (C2). It reads the
   token from a hidden prompt (or `--token-file`, mode 0600) and never accepts it as an argument.
   Type or paste it in an interactive terminal session only; never in an agent, Kanban, chat or a
   PR. The connector stores the backend key in a 0600 file on the backend.
3. `docker exec "$C" python -m hq_relay admin backends list` shows the new backend id with
   `devices 0`.
4. `docker exec "$C" python -m hq_relay admin enrol-token list` shows nothing left for that token.

## 9. First push to Kuda's phone (R1 done-check)

Needs a phone token registered through the backend, so it runs after C2 is deployed and the A6
build is on the phone. Then:

```sh
docker exec "$C" python -m hq_relay admin backends list                     # devices 1 for agentbox
docker exec "$C" python -m hq_relay admin test-push <backend_id> --priority 1   # results: ok=1
```

The phone wakes, asks agentbox for the (random, nonexistent) event, and shows the generic
"Something needs you · agentbox" fallback (AC-39a). That proves FCM delivery end to end. Record the
result on the card. AC-45 latency is measured over the 7-day dogfood window, not here.

## 10. Rotation and incidents

- **FCM key, yearly and at once after any relay incident (SR-18):** Kuda creates a new JSON key for
  the `hq-relay` service account (step 2.4), installs it over the old file exactly as in step 2.5
  (`install -m 0400 -o 10001 -g 10001 …`), then `docker restart "$C"` and
  `docker exec "$C" python -m hq_relay check`, then deletes the **old** key in the console.
- **Backend key:** the connector rotates its own key (`POST /v1/backend/rotate`). To cut a backend
  off from the relay side: `docker exec "$C" python -m hq_relay admin backends delete <backend_id>`
  (its device registrations go with it; the backend must re-enrol with a new token).
- **Leaked enrolment token:** `… admin enrol-token list`, then `… admin enrol-token revoke <id>`.
- **Suspected relay compromise:** stop the app in Coolify, rotate the FCM key, delete the
  `hq-relay-data` volume (all backends and device registrations go), redeploy from `main`, and
  re-enrol. The blast radius (B.4, and the accepted risk in R-RELAY-1) is empty wake-ups and
  metadata: the payload carries no content, the app never renders relay text, and nothing can be
  approved through a push. Also check that nothing else on the host was touched (Anton leads).

## 11. Upgrade and rollback

Set "Git Commit SHA" to the new merged `<SHA>` and redeploy. The `hq-relay-data` volume persists
across deploys. The database schema is created with `CREATE TABLE IF NOT EXISTS`; any future
change to it ships with its own migration note in the PR. Rollback is the same with the previous
SHA (Coolify's deployment list shows it). Re-run step 5's checks after a Coolify upgrade too,
because Coolify rewrites the compose file at deploy.

## 12. Backups

The relay's state is the `hq-relay-data` volume (opaque backend ids, hashed keys, device tokens)
and the key file. Coolify's scheduled backups cover its database resources, not this volume. That
is acceptable: losing the volume means each backend re-enrols with a new token and the phones
re-register through their backends; no user data is lost. If the server has disk-level backups,
they contain the key file and the volume, so treat backup access like root on the server.

## Uninstall

Delete the application in Coolify (tick "delete volumes"), `shred -u
/data/hq-relay/secrets/fcm-service-account.json && rmdir /data/hq-relay/secrets /data/hq-relay` on
the server, delete the DNS records, and delete the `hq-relay` service account in Google Cloud.

## Appendix: the separate-VM variant (retired)

Before R-RELAY-1 the relay was installed on its own Hetzner VM with a systemd unit and a Caddy site
(`relay/deploy/`). That variant is retired and its files are deleted; it is in git history at
`339039b` (`git show 339039b:docs/runbooks/relay-install.md`) for reference only. The relay code
still accepts a key under systemd's `$CREDENTIALS_DIRECTORY`, but the supported install is this
runbook.
