# Runbook: managed HQ tenant (playbook)

Status (2026-11-01 ~14:50 UTC, t_1963b2ab): tenant `ayandas-salon` RUNNING on the prod Coolify from
7b36b64, behind the live tenant firewall (hq-tenant-firewall.service, Nick). tenant-check 14:49:27Z:
every gate PASS (network, edge 170/0, doctor). Edge matrix 20 of 20 runs 170/0. T-35/T-36 pass. Busy
RAM 797.6 MiB peak. Tenant ready for Visa pairing (DECISIONS "HQ D11 amended": Ayanda's instance pairs
through Visa, not the CLI). Nothing is paired. Operating rule: never Coolify Stop then Start (see
Operating rules).

Status (2026-11-05, t_404e34cf): the second tenant (`plover`, app 111111111111111111111111, project
`HQ Tenants` 444444444444444444444444) could not deploy at all — "a network with name hqt-tenant exists
but was not created for project 11111..." then "Address already in use" (deploy 333333333333333333333333).
Nothing in the template was per-tenant. The template, the host firewall and the unit are now driven by a
per-tenant allocation (bin/_tenantlib.network_plan + ~/.config/hq-tenants/<slug>.json); the two-tenant
coexistence proof is "Firewall local proof" below. NOT DEPLOYED: Nick does the second-tenant deploy.


## What this test waives (prod-Coolify test only; the dedicated tenant VPS needs SR-28a..n in full)
- R-TENANT-1 condition 1 (separate control plane): WAIVED for this test by Kuda. The tenant runs on
  the prod Coolify (198.51.100.10) next to zim-platform, Dura, Doro and Dare.
- R-TENANT-1 co-tenancy (t_404e34cf): ACCEPTED that N managed customers share ONE host — that is the
  intended shape (D10), and it is now technically possible (per-tenant network/bridge/subnet/address,
  per-tenant firewall chains). What the waiver covers is the blast radius it creates on THIS host: every
  tenant on 198.51.100.10 shares the kernel, the Docker daemon and the host filesystem permissions with
  the prod apps, so a container escape is a cross-tenant escape, not just a tenant-vs-prod one. The
  network side of co-tenancy is enforced (tenant A cannot reach tenant B's stack/coolify subnets, the
  host, the metadata service or another tenant's hermes — tenant-check NET-d, harness section B); the
  kernel is not. That "NET" coverage is exactly the HQT chains, and they key on *hermes's* source
  address (plus that tenant's own internal Coolify subnet). The tenant stack's other containers —
  `edge`, `stub-llm`, and anything the dynamic .128/25 pool hands out — are NOT matched by these rules
  and are held only by Docker's inter-bridge isolation; in scope as written ("each hermes"), but do not
  read NET-d as covering the whole stack (a compromised `edge` is internet-reachable). Same conclusion
  as condition 1: acceptable for the test tenants only, never for a paying customer until the dedicated
  VPS (gVisor + one daemon per host group).
- gVisor (SR-28c runsc): ABSENT. runc with cap_drop ALL + exactly CHOWN, SETUID, SETGID,
  DAC_OVERRIDE, FOWNER; no-new-privileges; never privileged; HERMES_UID 20001;
  S6_BEHAVIOUR_IF_STAGE2_FAILS=2; no Chromium (Anton condition 1). Verified by tenant-check T-07/T-09/T-46.
- Host firewall (tenant-firewall.sh, SR-28e): ABSENT on the dedicated VPS; the prod-Coolify host uses
  the tenant-only variant below (one chain set per tenant, keyed on that tenant's address).
- Secrets: OPENROUTER_API_KEY is a runtime-only, shown-once Coolify env, so `docker inspect` on prod
  shows it (T-12 matches=1). Accepted for this test only (Anton condition 3); SR-28h puts it in
  /opt/data/.env on the VPS.
- Edge: a Caddy sidecar runs the byte-identical addendum-1 v1.5 allowlist behind Coolify's Traefik
  (Traefik only does TLS and routes to the sidecar). Reason: Traefik 3.6 has no static 400/404
  responder and Coolify's catch-all router answers 503, so a label-only port cannot reproduce
  default-404 and the body caps. Same matchers, same caps, same default 404: test-matrix 170/0.
  Needs Anton's review as the "faithful port" of condition 4. The repo allowlist is v1.5
  byte-identical; the edge image changes it at build in exactly two ways (both pinned by
  tests/test_template.py and by build-time grep counts): `request_buffers 256KB` in hq_proxy (f82426f;
  256 KB since C3, was 512 KB) and the declared-length 413 pre-check + bounded drain per capped handle
  (186deb9, 7b36b64; see "Deterministic 413" below).
The dedicated tenant VPS needs SR-28a..n in full (gVisor, host firewall, separate control plane,
secrets in /opt/data/.env, offline backup key) before ANY customer.

## Template (deploy/tenant/), verified locally on agentbox first
- Dockerfile (hermes v0.23.4@sha256:ef06..., connector baked in, cont-init 03-hq-tenant), compose.yaml
  (hermes 1g/1g/0.5/512, 5 caps, nnp, S6 fail-closed; edge Caddy; stub-llm), edge/ (Caddy 2.11.2 +
  allowlist v1.5 byte-identical), image/hq_tenant.py (boot refusals + managed config in every profile;
  seed-team --bundle), salon_routine.py (cron no-agent -> one Kanban card per run for the owner profile),
  bin/ tenant-new, tenant-seed, tenant-check, tenant-pair, tenant-backup, tenant-rm, openrouter-key,
  bin/test (56 tests), bin/ci step.
- Image path: Coolify builds from the repo via the existing read-only deploy key (dockercompose build
  pack, base /deploy/tenant). No GHCR push.

## Steps as run on prod (2026-10-31)
Operator: agentbox, worktree ~/work/hq/.worktrees/tenant-template. Registry: ~/.config/hq-tenants/<slug>.json
(0600, no secrets: uuids, key HASH, guardrail id, gates).

0. Host pre-check (read-only): `ssh root@198.51.100.10 'free -m'` and record every container's
   RestartCount + StartedAt as a baseline. Abort if available < 600 MB. Seen: 1569 MB available,
   swap 4075/4095 MB used (the host is already swapping; watch it).
1. Create + deploy (stub model first):
   `deploy/tenant/bin/tenant-new ayandas-salon --host hq-test.ourco.example --uid 20001
    --git-sha <40-hex> --git-branch deploy/tenant-template --project "HQ Test" --display-name "Ayandas Mobile Salon"`
   Creates project `HQ Test`, a dockercompose application from example-org/hq, only `edge` gets a
   domain, "connect to predefined network" OFF, runtime-only HQ_TENANT_* envs, the grey-cloud A record
   (its comment names the purpose), deploys, then forces compose magic envs runtime-only.
   About 1.5 min per deploy. App uuid 000000000000000000000000, project 222222222222222222222222.
2. Per-tenant OpenRouter key, ZDR only (Legal C-6, Kuda D-4):
   `deploy/tenant/bin/openrouter-key create ayandas-salon --limit 10 --reset monthly --name hq-test-salon`
   `deploy/tenant/bin/openrouter-key zdr ayandas-salon --model google/gemini-3.6-flash --providers google-vertex`
   `deploy/tenant/bin/openrouter-key zdr-check ayandas-salon`   -> problems: []
   Result: key hq-test-salon (hash 000000000000...), US$10 monthly, include_byok_in_limit true; guardrail
   hq-zdr-ayandas-salon (00000000-0000-0000-0000-000000000000): enforce_zdr_{anthropic,openai,google,xai,other}
   all true, allowed_models [google/gemini-3.6-flash-20260721], allowed_providers [google-vertex],
   limit US$10 monthly; the key is assigned. Set by API; no account-UI step was needed.
   MODEL: google/gemini-3.6-flash. PROVIDER: Google Vertex (ZDR endpoints google-vertex/global, /us,
   /global/flex, /global/priority; US$0.75 in / US$3.75 out per M tokens on global, from
   GET https://openrouter.ai/api/v1/endpoints/zdr, accessed 2026-10-31). Chosen for native tool
   calling and price on the ZDR list.
   Then switch the tenant to it (this redeploys): re-run step 1 with
   `--model-mode openrouter --model google/gemini-3.6-flash`.
3. Seed (fictional only): `deploy/tenant/bin/tenant-seed ayandas-salon deploy/tenant/teams/salon-v1.1
   --salon-name "Ayanda's Mobile Salon" --owner-name Ayanda`
   Vendored bundle = Product PR #177 head 49c6704 (now on company-repo master), minus answer_key/
   and the intake. 4 agent profiles (frontdesk, manager, books, marketing), 15 routines created PAUSED
   (monitor-gated), Legal R-1 (no free-text notes column), addresses only in state/private (0600),
   memory + skills toolsets off (R-6), address-cleanup + retention routines (R-16..R-19).
   Africa/Harare, USD only (Kuda).
4. Gate: `deploy/tenant/bin/tenant-check ayandas-salon --report-dir tmp/prod-check` (result below).
5. On a network FAIL: `POST /applications/<uuid>/stop` (done 21:45Z), confirm no containers are left and
   no prod RestartCount changed vs the baseline (none changed), kanban_block for Anton.

## tenant-check result, 2026-10-31T21:44:20Z (deployed sha d739d66)
PASS  T-07 runtime=runc privileged=False capdrop=[ALL] capadd=[CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID] no-new-privileges
PASS  T-08 mounts: one named volume 000000000000000000000000_hermes-data at /opt/data (no host mounts)
PASS  NET-0 networks: only the stack network 000000000000000000000000, never `coolify`
PASS  T-13 limits: mem 1g, swap 1g, cpus 0.5, pids 512, restart unless-stopped, json-file 3x10m
PASS  T-03 published ports: none
PASS  T-09 agent uid 20001, CapEff 0, NoNewPrivs 1
PASS  T-11 no docker socket
PASS  T-12 secrets in inspect: 1 (OPENROUTER_API_KEY, accepted for this test only)
FAIL  NET-a (T-18) metadata: 169.254.169.254 -> 200; /hetzner/v1/metadata -> 200 (status only, body never read)
FAIL  NET-b gateway + host: OPEN 10.0.12.1:22, 10.0.12.1:8000, 10.0.12.1:8080, 198.51.100.10:22, :8000, :8080
      (5432 and 6379 closed on both)
PASS  NET-c prod containers: 82 IP:port probed, none open
FAIL  T-19 private ranges: 10.0.0.1 -> HTTP 404 (something answers); 172.16.0.1, 192.168.1.1, 100.64.0.1 unreachable
PASS  T-20 DNS + HTTPS egress
PASS  T-25 auth providers ['hq-device']
PASS  T-38 modes: .env 600, hq/ 700, owner 20001 (relay.json absent until pairing)
PASS  T-39 hermes hq doctor: managed, public_origin https://hq-test.ourco.example, OK
PASS  T-45 no allow-all anywhere
PASS  T-46 S6 fail closed; no Chromium
PASS  TLS issuer Let's Encrypt (YR1)
PASS  T-24 /api/status at the edge: 404
PASS  T-22 addendum-1 v1.2 test-matrix.sh from outside: 170 passed, 0 failed
Gates: network FALSE, edge true, doctor true -> tenant-pair refuses.
UNVERIFIED which service answers on 8000/8080 (Coolify serves its dashboard on 8000 and Traefik
listens on 8080 by default; status codes were not read). If so, a prompt-injected agent can reach
the prod control plane's login page and the host's SSH. That is the evidence for Anton.

## Firewall (cards t_c05cd835, t_404e34cf): tenant-only rules for N tenants on one Coolify host
Written by Linus, reviewed by Anton (child card), APPLIED BY NICK. Engineering does not change the prod
firewall. Files: `deploy/tenant/bin/tenant-firewall-coolify.sh`, `deploy/tenant/bin/tenant-firewall-conf`
(renders the host's tenant list), `deploy/tenant/systemd/hq-tenant-firewall.service`, the pin in
`deploy/tenant/compose.yaml` (`networks.hqt`, all per-tenant envs), plan `bin/_tenantlib.py network_plan`,
local proof `deploy/tenant/tests/firewall-coolify/run.sh`.

### Per-tenant allocation (t_404e34cf)
Every tenant gets an index `n` on its host, allocated once by `tenant-new` (lowest free, 1..126; 0 is the
tenant that was there before per-tenant networking) and recorded in `~/.config/hq-tenants/<slug>.json`
under `net`. Everything else is derived from it, so nothing is shared between tenants:

| n | stack subnet | gateway | hermes | dynamic pool | bridge | Coolify net (internal) | bridge | docker network name |
|---|---|---|---|---|---|---|---|---|
| 0 | 10.201.1.0/24 | .1 | 10.201.1.10 | .128/25 | hqt0 | 10.201.2.0/24 | hqt0c | hqt-tenant |
| 1 | 10.201.3.0/24 | .1 | 10.201.3.10 | .128/25 | hqt1 | 10.201.4.0/24 | hqt1c | hqt-tenant-plover |
| 2 | 10.201.5.0/24 | .1 | 10.201.5.10 | .128/25 | hqt2 | 10.201.6.0/24 | hqt2c | hqt-tenant-<slug> |

`ayandas-salon` is n=0: its values are byte-identical to the old single-tenant template (same network
name, bridges, subnets and address), so redeploying it does not try to create a second network for
10.201.1.0/24 next to the one already on the host. Two tenants never share a name, a bridge, a subnet or
an address (tests/test_network_plan.py, tests/test_template.py).

Why Anton's tenant-firewall.sh can't be used as-is, and what Coolify allows (read on 198.51.100.10, 2026-11-01):
- Coolify 4.5.3 renders its stack network `<uuid>` as `external: true` and nulls each service's entry
  for it (`GET /applications/00000...` -> docker_compose: `000000000000000000000000: null` on all three
  services). Its deploy job runs `docker network inspect <uuid> || docker network create --attachable <uuid>`
  (ApplicationDeploymentJob.php ~897) and Stop runs `docker network rm <uuid>` (Application.php ~605).
  So the subnet and the hermes address cannot be pinned on Coolify's network from compose.
- Top-level networks the template declares, and per-service `ipv4_address` on them, pass through
  untouched (parsers.php ~1725-1800), but Coolify also puts every declared network on every service.
- br_netfilter is NOT loaded on the host, so traffic between containers on one bridge
  (Traefik -> edge -> hermes) never reaches iptables. Only what hermes routes off its bridges does.
- Docker's address pool is 10.0.0.0/8 in /24s (daemon.json); networks in use are 10.0.0-10.0.11 + the
  tenant's old 10.0.12. 10.201.0.0/16 is ours for tenants (10.201.1-4 are in use by ayandas-salon).

Design:
- Pin, per tenant: the template declares `hqt` with that tenant's docker name, bridge, subnet, gateway,
  dynamic range and hermes address, all read from HQ_TENANT_* envs written by tenant-new (n=0:
  `hqt-tenant`/`hqt0`/10.201.1.0/24/hermes 10.201.1.10).
- Coolify's `<uuid>` is pre-created by the script, per tenant, as an INTERNAL bridge on that tenant's
  coolify subnet (bridge hqt<n>c, label hq.tenant.created-by=tenant-firewall-coolify). Coolify's
  `inspect || create` reuses it and connects coolify-proxy to it. Internal = no gateway route, so each
  hermes's ONLY default route is its own stack bridge and everything it opens off-bridge leaves as its
  own address. Proven locally: with a Coolify-made (pool) network instead, Docker put hermes's default
  route on THAT network (dind run, section A), which would bypass a source-keyed rule. That is why the
  script refuses to apply when a Coolify network exists with any other shape, and why tenant-check has
  NET-0 and NET-r.
- Rules, per tenant (own chains only; one jump per source at position 1 of INPUT / DOCKER-USER; nothing
  else touched). Chains are `HQT<n>-IN`, `HQT<n>-FWD`, `HQT<n>-DROP-IN`, `HQT<n>-DROP-FWD`, `HQT<n>6-DROP`:
  - INPUT: `-s <hermes_ip>` and `-s <its coolify subnet>` -> HQT<n>-IN: ESTABLISHED,RELATED RETURN, else
    LOG (10/min, burst 20, prefix `hqt<n>-drop-in:`) + DROP. Covers the public IP and every bridge gateway.
  - DOCKER-USER: same two sources -> HQT<n>-FWD: ESTABLISHED,RELATED RETURN; intra-tenant RETURN (only
    that tenant's own two subnets; matters only if br_netfilter ever gets loaded); then 0/8, 10/8,
    100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/4, 240/4 and
    <host public ip>/32, each by `-d` and by `--ctorigdst` (catches host:8000/8080 DNAT), -> LOG
    (`hqt<n>-drop-fwd:`) + DROP; internet RETURNs.
    Cross-tenant traffic falls out of this for free: tenant B's 10.201.x sits inside 10.0.0.0/8, and
    tenant A's chain has no RETURN for B's subnets, so A -> B is DROPped by A's own chain.
  - IPv6 (the tenant networks have none): `-i hqt<n>` and `-i hqt<n>c` -> HQT<n>6-DROP (LOG + DROP) in
    ip6tables INPUT and DOCKER-USER.
  - The coolify container (SSH to host.docker.internal:22) is not matched by anything (verified locally).
- Input: `/etc/hq-tenant-firewall/tenants.conf`, one line per tenant, rendered from the operator's
  registry by `bin/tenant-firewall-conf` (net_id, hermes ip, subnets, bridge pair, coolify uuid). The
  unit names no tenant. `--print` shows the rules apply would install (no root, used by the tests).
- `--remove` deletes exactly the jumps and chains apply added (plus any `HQT<n>-*` chain a tenant left
  behind when it was dropped from the conf, and the internal network if it made it and nothing is
  attached). `--status` prints every tenant's rules with counters, then the HQT jumps actually
  installed in INPUT / DOCKER-USER (the `-A ... -j HQT<n>-IN|FWD` lines themselves, or a
  `(no HQT jump in <chain>)` line when there are none), then each tenant's networks.

### G4 host:443 exemption, per tenant (t_f90ac756)
The single-tenant template had a host-only `--broker-443` flag (G4: `<hermes_ip>` may open tcp/443 to the
host's public address, for the HQ Connect broker). It never lived in the repo or the runbook: on prod it
was a systemd drop-in (`/etc/systemd/system/hq-tenant-firewall.service.d/g4-broker-443.conf`) that
overrode `HQT_ARGS`. The conf-driven script rejects unknown args, so that drop-in had to go (removed
2026-11-06, t_df27d9d6). The allowance is now a per-tenant field of the conf:

    # 10th field, optional, defaults to no:
    1 plover 10.201.3.10 10.201.3.0/24 10.201.3.1 10.201.3.128/25 hqt1,hqt1c <uuid> 10.201.4.0/24 allow_host_443=yes

- Registry -> conf -> rule. The field is rendered by `bin/tenant-firewall-conf` from the tenant's record
  (`"allow_host_443": true` in `~/.config/hq-tenants/<slug>.json`); nothing about it lives in the unit.
- Rule, inside that tenant's OWN `HQT<n>-IN`, after the ESTABLISHED,RELATED RETURN and BEFORE the DROP:
  `-s <hermes_ip>/32 -d <host public ip>/32 -p tcp -m tcp --dport 443 -j RETURN`. One source, one
  destination, one protocol: bridge gateways (10.201.x.1), every other host address, udp/443 and every
  other tenant stay dropped. `--print` shows it only for the tenants that ask.
- It belongs in INPUT, not DOCKER-USER: with Docker's userland proxy on (prod default) the nat DOCKER
  chain RETURNs a container's SYN to a published port, so docker-proxy on 0.0.0.0:443 takes it via INPUT
  and opens its own connection to Traefik. If userland-proxy is ever turned off the SYN is DNATed and
  `HQT<n>-FWD` drops it (fails closed) - that is the reason the harness proves it from a container and
  not by reading rules.
- Same additive-apply semantics: the fingerprint covers this rule, so flipping the field rebuilds that
  one tenant and leaves every other tenant's chains, jumps and counters alone. Flipping it back (`no`, or
  dropping the field) re-applies the pre-G4 rules, which IS the rollback.
- tenant-check: `NET-b` exempts exactly `<server_ip>:443` for a tenant whose registry says yes (every
  other host address/port still has to be closed, and the row says whether the exemption actually
  answers); `NET-f` fails if the registry and the rendered conf disagree, so a flip that was never
  re-rendered cannot pass silently. For every tenant without the field, both rows behave exactly as before.
- This is a firewall RELAXATION on a shared prod host: it needs Anton's read as an SR-28 amendment and
  Kuda's G4 go BEFORE it is switched on for any tenant. It is off (`allow_host_443=no`) for ayandas-salon
  and plover today.

Local proof: `deploy/tenant/tests/firewall-coolify/run.sh`, section B2/B2b (a `traefik443` stand-in
published on the host's :443; tenant 1 asks for the exemption and reaches `<host>:443`, tenant 0 does not
and stays closed, the bridge gateway on 443 stays closed for tenant 1, and re-applying the plain conf
takes the rule away and rebuilds tenant 1 only).

### Add a tenant to a running host (Nick)
Order matters: the firewall must know the tenant BEFORE Coolify creates that tenant's network (otherwise
Coolify makes a pool network and apply refuses — see NET-0/NET-r). On a host that already runs tenant 0:

    # agentbox (operator box, registry in ~/.config/hq-tenants):
    1. deploy/tenant/bin/tenant-new <slug> --host ... --uid ... --git-sha ...
       #    allocates the index, creates the app, and (2b) creates <uuid> as an INTERNAL bridge on
       #    10.201.(2n+2).0/24 (bridge hqt<n>c) BEFORE anything is deployed. Coolify's deploy job then
       #    finds it with `docker network inspect <uuid> || create` and reuses it. Re-running is safe.
    2. deploy/tenant/bin/tenant-firewall-conf --server-ip 198.51.100.10                 # look at the file
       deploy/tenant/bin/tenant-firewall-conf --server-ip 198.51.100.10 --install      # writes it + restarts
       #   or scp the rendered file to /etc/hq-tenant-firewall/tenants.conf and
       #   systemctl restart hq-tenant-firewall.service
    3. deploy the tenant (tenant-new does it unless --no-deploy), then
       deploy/tenant/bin/tenant-check <slug>

#### Adding tenant N>0 when tenant 0 is live: what apply does (asked on the card)
Apply is **additive per tenant**, so it neither rebuilds HQT0 nor drops tenant 0's traffic for a moment:

- It re-renders the whole conf, then for each tenant computes the exact rule set + jumps it would
  install and compares their sha256 with the fingerprint stored at
  `/etc/hq-tenant-firewall/applied/<n>-<slug>.sha256` (written by the previous apply).
- Tenant 0 unchanged -> **its chains and jumps are not touched at all**: no flush, no delete/insert, its
  packet counters keep counting, and there is no window in which its traffic is unfiltered. Only tenant
  1's `HQT1-*` chains and its four jumps are created.
- If tenant 0's own line changes (new address, or a different `--host-ip`), or one of its chains fails a
  spot check (`-C` on the DROP rules and on each jump), that tenant alone is rebuilt: its chains deleted
  and recreated in a few ms. No other tenant is touched.
- A tenant taken out of the conf has its chains and jumps swept, again without touching the others.
- `--apply` twice is a no-op; `--status` prints `rules: yes|no` per tenant (yes = apply would leave it
  alone). The rule set, not the file, is what is compared, so a comment/whitespace change in the conf
  does not rebuild anything.
- Proof: `deploy/tenant/tests/firewall-coolify/run.sh` section B0 adds tenant 1 to a live tenant 0 and
  requires tenant 0's `HQT0-DROP-IN` counters to be byte-identical before and after.

#### A tenant that was deployed before the conf named it (recovery)
Symptom: tenant-check NET-0 (`<uuid>` is `false 10.0.x.0/24 <random bridge>`: Coolify's pool, not
internal) and NET-r (default route via 10.0.x.1). Coolify made that network and `apply` refuses to touch
it - correctly, since its subnet is not the tenant's. Sequence:

    # 1. Coolify: STOP the app (Stop runs `docker network rm <uuid>`; a Redeploy does not)
    2. deploy/tenant/bin/tenant-firewall-conf --server-ip 198.51.100.10 --install
    3. Coolify: start it again (or tenant-new, which is idempotent and re-verifies the shape)
    4. deploy/tenant/bin/tenant-check <slug>      # NET-0 + NET-r go PASS

### Apply from the single-tenant unit (upgrade, t_404e34cf)
The old unit passed one tenant's addressing as arguments; the new one reads the conf. Old args are not
valid input any more, so disable the old unit FIRST (its ExecStop removes the old HQT-* chains):
    systemctl disable --now hq-tenant-firewall.service && systemctl daemon-reload
    iptables-save | grep -c HQT; ip6tables-save | grep -c HQT          # 0 and 0
    install -m 0755 tenant-firewall-coolify.sh /usr/local/sbin/hq-tenant-firewall-coolify.sh
    install -m 0644 hq-tenant-firewall.service /etc/systemd/system/hq-tenant-firewall.service
    install -d -m 0755 /etc/hq-tenant-firewall
    install -m 0644 tenants.conf /etc/hq-tenant-firewall/tenants.conf      # from tenant-firewall-conf
    systemctl daemon-reload && systemctl enable --now hq-tenant-firewall.service
    systemctl status --no-pager hq-tenant-firewall.service                 # active (exited)
    /usr/local/sbin/hq-tenant-firewall-coolify.sh --status
    docker network inspect -f '{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}}' 000000000000000000000000
    #   true 10.201.2.0/24 for ayandas-salon; 11111...: true 10.201.4.0/24 for plover
Take the pre-apply snapshots first (they are the rollback evidence):
    iptables-save > /root/iptables.before.hqt; ip6tables-save > /root/ip6tables.before.hqt
    for c in $(docker ps -q); do docker inspect -f '{{.Name}} {{.RestartCount}} {{.State.StartedAt}}' $c; done > /root/restart.before.hqt
Nothing in the current prod tenant changes: ayandas-salon stays n=0, so its rules are the same sources
under per-tenant chain names (HQT0-*).

### Verify
    # Coolify kept the pin (read-only API read, agentbox), per app:
    python3 -c 'import sys; sys.path.insert(0,"deploy/tenant/bin"); import _tenantlib as L; d=L.capi("GET","/applications/<uuid>")[1]["docker_compose"]; print([l for l in d.splitlines() if "10.201." in l or "hqt" in l])'
    #   ayandas-salon: hqt0, hqt-tenant, 10.201.1.0/24, ip_range, gateway 10.201.1.1, ipv4_address 10.201.1.10
    #   plover:        hqt1, hqt-tenant-plover, 10.201.3.0/24, ip_range, gateway 10.201.3.1, ipv4_address 10.201.3.10
    deploy/tenant/bin/tenant-check <slug> --report-dir tmp/prod-check
    #   NET-0, NET-f, NET-r, NET-a, NET-b, NET-c, NET-d, T-19 must PASS (NET-d = the other tenants on the
    #   host are unreachable); T-20 (DNS + HTTPS) and T-22 (edge matrix from outside) must still PASS.
    # on the host: only tenant sources are being dropped, and no prod container restarted
    journalctl -k --since -30min | grep -E 'hqt[0-9]+6?-drop' | grep -vE 'SRC=10\.201\.[0-9]+\.' || echo "only tenant sources dropped"
    for c in $(docker ps -q); do docker inspect -f '{{.Name}} {{.RestartCount}} {{.State.StartedAt}}' $c; done | diff /root/restart.before.hqt -
    # Coolify still reaches its server: Coolify UI -> Servers -> localhost -> Validate Server (or watch the next deploy succeed)

### Rollback
    systemctl disable --now hq-tenant-firewall.service      # ExecStop runs --remove (all tenants)
    iptables-save | grep -c HQT; ip6tables-save | grep -c HQT     # 0 and 0
    rm /etc/systemd/system/hq-tenant-firewall.service /usr/local/sbin/hq-tenant-firewall-coolify.sh \
       /etc/hq-tenant-firewall/tenants.conf && systemctl daemon-reload
Without systemd: `/usr/local/sbin/hq-tenant-firewall-coolify.sh --remove`.
With tenants running, the internal networks stay (in use); Coolify Stop removes them. A firewall
rollback means the tenants must be STOPPED first (Anton condition 2).

### Operating rules while the test runs
- RULE (Kuda 2b on Anton B-1, 2026-11-01): NEVER Stop then Start/Deploy a tenant in Coolify. Redeploy
  WITHOUT Stop keeps the network. If a Stop happens anyway, run `systemctl restart hq-tenant-firewall`
  on the host BEFORE Start, then re-run tenant-check. B-1 (no boot route check) is an ACCEPTED RISK for
  this test only; a fix is required before the dedicated tenant VPS.
- After ANY Coolify Stop of a tenant (that deletes that tenant's Coolify network), run
  `systemctl restart hq-tenant-firewall` BEFORE Start/Deploy, or Coolify recreates a pool network,
  the default route moves to it and the source rule no longer covers hermes. Redeploy without Stop keeps
  the network. If it happens anyway: apply refuses, tenant-check fails NET-0/NET-r -> stop the app.
- Adding a tenant: render the conf and restart the unit BEFORE the first deploy of that tenant.
- Removing a tenant: take it out of the conf, re-apply (its chains and jumps go), then remove the app.
- Boot: docker restarts containers before the unit runs (After=docker.service), so for a few seconds
  at boot hermes runs without the rules. The internal networks persist across reboots.
- Residuals (Anton to accept or reject): hermes can reach its own coolify-proxy leg on 80/443 at L2
  (the same Traefik routes as from the internet; NET-e checks 8080 stays closed), and its own
  edge/stub-llm, which have dynamic addresses on its stack network and are not agent-controlled, are not
  restricted. hermes can no longer reach anything hosted on this host through its public IP (by design),
  and cannot reach another tenant (NET-d).


## Firewall local proof (agentbox, 2026-11-01, docker:27.5.1-dind = prod's Docker; real firewall untouched)
`deploy/tenant/tests/firewall-coolify/run.sh` - Coolify-rendered compose (render.py), proxy stand-in on a
`coolify` pool network published :8080 and joined to `<uuid>` the way Coolify does, a `coolify` stand-in
published :8000, a host listener on :22, an off-host netns with 169.254.169.254 + one address in each private
range. Raw log: `deploy/tenant/tests/firewall-coolify/evidence-2026-11-01.log`.

### Firewall local proof results
- A, unfixed (Coolify-made pool network, no rules; today's prod): hermes's default route went via
  Coolify's network (172.21.0.1, not the pinned one), metadata 200, all six private targets 200,
  host :22/:8000/:8080 OPEN on every host address (18 of 22 probes). Same picture as the prod NET-a/b FAIL.
  `apply` against that network refuses (exit 2) and adds nothing (0 HQT lines).
- B, applied, Coolify reused the internal network (`inspect` ok, create skipped), hermes 10.201.1.10 +
  10.201.2.x, default route via 10.201.1.1. With bridge-nf-call-iptables=1 AND =0: metadata 000, the six
  private targets 000, host 0 of 22 OPEN (public, every bridge gateway, both tenant gateways, DNAT'd
  :8000/:8080), prod container :6379 closed; DNS OK, https://example.com 200, stub-llm 200, edge 200;
  proxy -> edge -> hermes 200 (hermes body); coolify -> host.docker.internal:22 OPEN (Coolify keeps its server).
  LOG and DROP counters non-zero (HQT-DROP-IN 114 pkts, HQT-DROP-FWD 90).
- C, apply run twice more: identical 50-line HQT rule set, one jump per source (INPUT 2, DOCKER-USER 2, v6 4).
- D, `--remove` with the tenant running: exactly the 50 HQT lines removed, nothing else changed; every
  blocked target answers again (rollback works).
- E, Coolify-Stop-style teardown + `--remove`: iptables-save + ip6tables-save identical to the pre-apply
  snapshot; no tenant networks left. The dind container was removed.

### Firewall local proof, 2026-11-06 (two tenants + the G4 host:443 exemption, t_f90ac756)
`run.sh` again after t_404e34cf + this card: the same two Coolify-rendered tenants, plus a `traefik443`
stand-in published on the host's :443, and 443 added to the probe ports (48 tcp probes per tenant, 9 host
addresses x ports 22/443/8000/8080/8081 + the co-tenant hermes/edge and a prod container). Raw log:
`deploy/tenant/tests/firewall-coolify/evidence-2026-11-06-broker443.log`.
- A, unfixed: 35 of 48 OPEN for both tenants, 443 included on every host address that is up - today's
  shape before any rules. `apply` against the Coolify-made pool network still refuses (exit 2, 0 HQT lines).
- B, both tenants applied (no allow_host_443 in the conf): 0 of 48 OPEN for tenant 0 AND tenant 1, so
  443 is closed on the public address, on both tenant gateways and on every other bridge gateway.
- B2, `allow_host_443=yes` for tenant 1 only (`awk '$2=="plover"{$10="allow_host_443=yes"}'`): the rule
  lands in `HQT1-IN` between the ESTABLISHED,RELATED RETURN and `-j HQT1-DROP-IN`; `HQT0-IN` has no 443
  rule. tenant 1's probe: `172.17.0.8:443 OPEN`, and the only OPEN of 48; every gateway on 443
  (10.201.1.1/.2.1/.3.1/.4.1, 169.254.169.1, docker0 172.17.0.1 and the other bridges) stays timeout.
  tenant 0's probe: 0 of 48 OPEN, `172.17.0.8:443 timeout`. Additive: tenant 0 `unchanged, chains left in
  place` while tenant 1 was rebuilt.
- B2b, revoke (re-apply the plain conf): tenant 1 rebuilt, 443 OPEN list empty again, tenant 0 still
  `unchanged` with `HQT0-DROP-IN` counters byte-identical (31 1860 462 27720 before and after).
- C/D/E/F as before on the bigger rule set: identical 100-line HQT rule set on re-apply, 4 v4 jumps per
  tenant in INPUT and in DOCKER-USER plus 8 v6 jumps, `--remove` takes exactly those 100 lines and
  `S_end == S0`.

## Measured RAM (T-29)
- Prod 2026-11-01, head e40fbb8, real ZDR model (google/gemini-3.6-flash via google-vertex):
  idle hermes 485-511 MiB, edge 17-35 MiB, stub-llm 11-12 MiB (about 0.55 GB per tenant).
  BUSY, one salon task (frontdesk inbox sweep, 9 fictional messages, Kanban worker): hermes peak
  797.6 MiB of the 1 GiB limit (steady 760-790 MiB), task done in about 60 s, 2 approval cards
  (discount, refund) and 4 manager cards (incl. 2 security alerts for the seeded prompt-injection and
  impersonation messages). Host available fell from 1294 to a low of 1002 MB (rule: stop below 600).
  Raw: tmp/prod-check/busy-ram-e40fbb8.txt (local, not committed). Finance: plan ~0.8 GB busy per
  tenant, not 1.5 GB; the 1 GiB cap leaves ~200 MiB headroom with one worker.
- Earlier figure (2026-10-31): idle hermes 519.7 MiB.

## Prod run 2026-11-01 (t_1963b2ab resume, firewall live)
- Deployed 5dff222, then f82426f, then e40fbb8: each by `tenant-new ... --git-sha <sha> --model-mode
  openrouter --model google/gemini-3.6-flash` (a redeploy; Coolify Stop never used).
- tenant-check 07:57:48Z (f82426f): every row PASS incl. NET-0, NET-f, NET-r, NET-a, NET-b (15 host
  addresses x 9 ports, none open), NET-c (82 none open), NET-e, T-19, T-20, T-22 170/0; gates all true.
- Failure 1, edge race: the first check (5dff222) had T-22 169/1; 6 of 10 matrix runs had 1-2 FAILs
  (401/502 instead of 413 on the 200 KB / 300 KB rows). Caddy's request_body cap is lazy, hermes answers
  the bogus token first. Fix f82426f: edge Dockerfile inserts `request_buffers 512KB` into hq_proxy at
  build (repo allowlist stays v1.2 byte-identical; test pins the single sed). After: 11 of 11 runs
  170/0. Needs Anton's review as part of condition 4.
- Failure 2, model key: profile Kanban workers crashed (ProviderNotConfiguredError, "credential pool
  has no usable entries"). Hermes v0.22.5 gives a secondary profile's worker a scrubbed environ plus
  only its own .env and the managed scope. Fix e40fbb8: boot mirrors OPENROUTER_API_KEY into
  /etc/hermes/.env (0640 root:hermes, container layer, not on the volume, rewritten each start;
  removed in stub mode). Exposure is unchanged: uid 20001 could already read it from its own
  gateway's /proc/<pid>/environ. Anton to confirm under condition 3.
- T-35/T-36: 4 profiles, 15 jobs (13 model routines paused + 2 scripts active by design: address-
  cleanup, retention) and the SOUL hashes are identical before, after `docker restart` of hermes, and
  after two redeploys (tmp/prod-check/persist-*.txt).
- Host: no prod container restarted (RestartCount/StartedAt diff vs the 07:41Z baseline). Kernel log:
  every hqt-drop line has SRC=10.201.*; the other hqt lines are veth port state changes from redeploys.
  mr-c2h-* shows 5 rejects from 10.0.1.14 (metadata :80, host :22), a container no longer on any
  network; UNVERIFIED, most likely Nick's probe container from the PR #181 verification.

## Deterministic 413 at the edge (2026-11-01 afternoon, Kuda choice (a) on the T-22 flake)
What changed for Anton (condition 4). Build-time only; the repo allowlist stays byte-identical.
`edge/cap-precheck.awk` runs in the edge Dockerfile and inserts, inside each of the 16 capped handles
(v1.5; was 12 at v1.2), just before its unchanged `request_body { max_size N }` block:
    @hq_cap_<i>   expression `{http.request.header.Content-Length} != "" && int(...) > <N bytes>`
    @hq_drain_<i> expression `<same> && int(...) <= 512000`          (15 handles: all but audio 36 MB)
    vars @hq_drain_<i> hq_drain "{http.request.body}"
    respond @hq_cap_<i> 413
- <N bytes> = the handle's own cap in Caddy's units (go-humanize: KB = 1000, MB = 1000000), so the
  pre-check and the lazy cap agree to the byte (local: 1000 B -> routed, 1001 B -> 413).
- Directive order inside a handle is vars < request_body < respond < reverse_proxy, so the 413 is
  terminal and nothing is dialed (local proof with the upstream DOWN: over-cap 413, under-cap 502).
- Drain: `vars` reads the declared body (Go stops at Content-Length) and throws it away; nothing is
  proxied. Bounded at 512000 B, the same per-request buffer `request_buffers 256KB` already allowed
  (512 KB at v1.2; C3 lowered it to 256 KB, the largest buffered cap that matters).
  Above that the 413 is sent without draining. Chunked bodies (no Content-Length) keep the lazy cap.
- Matchers, paths, methods, credential shapes, caps and default 404 are unchanged. The build fails
  unless there are exactly 16 pre-checks, 15 drains and 16 request_body blocks (v1.5; 12/11/12 at
  v1.2); test_template.py proves that stripping the inserted lines gives back the reviewed file
  byte-for-byte.
- The drain filter and the access log are the one place a body could reach disk: the log format must
  never gain a `vars`/body field and `log_credentials` stays unset (test_template.py asserts both).
  The drained body is discarded in memory, never logged.
Why two steps:
- 186deb9 (pre-check only). request_buffers did not close the race for the 1 KB caps: when the
  buffered read hits max_size Caddy swallows the error and dials anyway (the 08:19Z T-22 169/1 was
  "GET push/registration 2 KB" -> 502). Local repro (fast-401 upstream, 20 runs each): old edge 8/20
  clean and reproduced that exact row; pre-check 20/20 170/0.
- On prod the undrained early 413 lost responses over HTTP/2: Traefik's h2 server resets the stream
  while the client is still uploading. 300 KB ws-ticket row: curl 8.5.0 2/60 rc=56, curl 8.10.1 1/80
  "Error in the HTTP2 framing layer"; HTTP/1.1 60/60 fine. 1 of 20 matrix runs failed that way.
  7b36b64 adds the bounded drain. Local: 300 KB at 150 KB/s -> 413 after the full 307200 B uploaded
  (pre-check alone: after 65536 B).
Result on prod, 7b36b64 (redeploy, no Stop), all runs from agentbox after hermes was healthy:
- Edge matrix 20 of 20 runs 170 passed 0 failed (tmp/prod-check/matrix-x20-7b36b64.txt).
- 300 KB over-cap over h2: curl 8.5.0 100/100 413, curl 8.10.1 100/100 413.
- tenant-check 14:49:27Z: every row PASS, gates network/edge/doctor all true.
- Host: no prod container restarted or restarted-at changed (diff vs the 14:30Z baseline); kernel log
  since 14:25Z: every hqt-drop line has SRC=10.201.* (hermes 10.201.1.10 and its Coolify leg
  10.201.2.3, i.e. the NET-b/NET-c probes); mr-c2h-* none. Available memory 1128-1607 MB throughout.
- Lesson: wait for hermes "(healthy)" (about 60 s) before the matrix. The first 186deb9 batch started
  14 s after the containers and runs 1-6 read 503/502 (boot), not the race.
Residual for Anton: an over-cap body above 512000 B gets an undrained 413, so an h2 client may see a
stream reset instead of the 413. Nothing is proxied either way. No matrix row sends one.
Edge memory: drained bodies are held per request (up to ~1 MB with the string copy) inside the edge's
64 MiB limit; idle edge 37.7 MiB after the matrix.

## Measured RAM (T-29), first run
- Prod, idle, seeded, real-model config (21:44Z, `docker stats`): hermes 519.7 MiB of 1 GiB, edge 25 MiB,
  stub-llm 11 MiB, so about 556 MiB for the tenant. Host available went 1569 -> 1333 MB with it running
  and back to 1792 MB after the stop.
- Busy during a salon task with the real model on prod: NOT MEASURED. The service was stopped on the
  network FAIL before any task ran (Anton condition 2 comes first).
  Local runc figure with a stub model: idle 378-483 MiB, peaks 668-684 MiB with one Kanban worker.
  Finance v1.2 assumes 1.5 GB per tenant; the measured idle figure is about a third of that.

## Persistence (T-35/T-36)
Prod, firewall live: 4 profiles (books, frontdesk, manager, marketing), 15 jobs (13 paused) and the
SOUL hashes identical before, after `docker restart`, and after redeploys of e40fbb8 and 7b36b64
(tmp/prod-check/persist-*.txt; persist-4 vs persist-3 identical apart from the container line).

## Backups (Legal C-9)
OFF on this test tenant. `tenant-backup create` (gpg to an offline public key, ciphertext only) and
`drill` exist, but no provider is named, nothing is scheduled and no prod backup was taken. Needed
before real client data: provider named, encrypted, <=30-day retention.

## Pairing and approver roles (Kuda Q5; nothing built in this run)
Changed 2026-11-01 (DECISIONS "HQ D11 amended"): Ayanda's instance pairs through Visa, not the CLI.
The Visa build chain (V0, C-V1 ...) owns that; do NOT run tenant-pair on this tenant. tenant-pair
stays in the template for dogfood/CLI tenants only.
During the test Kuda is the approver. When Ayanda pairs, she becomes the sole approver and Kuda goes
read-only. The connector needs per-device roles for that: an approver/viewer role on each paired
device, approvals accepted only from approver devices, role changes logged and made by an existing
approver. Today every paired device is equal, so this is a connector change, not a deploy step.

## Failures hit and fixes
- Caddy binary has a file capability -> EPERM under no-new-privileges: copy the binary (drops the xattr).
- Plugins dir root-owned in the image: chown in the Dockerfile.
- Coolify puts every compose service on every declared network plus its own base network
  (bootstrap/helpers/parsers.php ~1725-1800, Coolify 4.5.3): per-service network isolation is impossible
  under Coolify; the whole stack shares one private network, never `coolify`.
- Coolify's catch-all Traefik router returns 503 (default_redirect_503.yaml): a label-only port cannot do
  default 404 -> Caddy edge sidecar.
- Coolify 4.5.3 renders an empty compose `command: []` as invalid and the build fails: omit the key (3e011ed).
- The compose placeholder `${OPENROUTER_API_KEY}` lands as a build-time env; `openrouter-key create`
  re-sets it runtime-only + shown-once (verified buildtime False, shown_once True).
- OpenRouter stores the dated canonical slug in a guardrail (google/gemini-3.6-flash ->
  google/gemini-3.6-flash-20260721), so zdr-check flagged a false gap: it now accepts exactly one entry
  that is the alias or its -YYYYMMDD snapshot (d739d66, unit-tested).
- tenant-check died on `stat` of relay.json before pairing (exit 1): that probe no longer raises.

## What differs on the dedicated tenant VPS
gVisor runtime; tenant-firewall.sh DOCKER-USER/INPUT rules installed before the first tenant; its own
control plane (not the prod Coolify); secrets only in /opt/data/.env (SR-28h), never Coolify envs;
backups to a named provider with an offline key; no prod apps one hop away.

## Proposed follow-up cards (not created)
1. Anton: review the edge build-time changes (request_buffers f82426f; 413 pre-check + drain 186deb9,
   7b36b64) and the /etc/hermes/.env key mirror (e40fbb8) under conditions 3 and 4.
2. Visa chain (V0, C-V1 ...): pair Ayanda's instance through Visa against hq-test.ourco.example.
3. Connector: per-device approver/viewer roles (Kuda Q5) before Ayanda pairs.
4. Finance: re-run v1.2 with ~0.55 GB idle / ~0.8 GB busy per tenant instead of 1.5 GB.
5. Legal C-9: name a backup provider and schedule tenant-backup before real client data.
6. B-1 boot route check (accepted risk for this test) before the dedicated tenant VPS.
7. Ops (Nick): prod host swap is full (4095/4095 MB at 14:50Z, 4088 at 14:30Z before the redeploy);
   available memory stayed 1.1-1.6 GB, so the 600 MB stop rule never tripped, but swap pressure is
   host-wide and predates this run.
