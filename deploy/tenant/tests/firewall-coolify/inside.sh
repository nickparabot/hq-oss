#!/usr/bin/env bash
# Runs INSIDE a throwaway docker:27.5.1-dind container (prod runs Docker 27.5.1). Its iptables are
# its own network namespace: agentbox's real firewall is never touched. Called by run.sh.
#
# Topology (mirrors 198.51.100.10 under Coolify 4.5.3, with TWO tenants on it - t_404e34cf):
#   coolify        pool network; "coolify" stand-in published 0.0.0.0:8000 (SSH-to-host client too)
#   proxy0/proxy1  Traefik stand-ins (caddy) published 0.0.0.0:8080 / :8081; each joins one <uuid>
#   prodnet        a prod app container on another pool network (NET-c analogue)
#   hostsvc        listener in the host netns on :22 (sshd analogue)
#   meta netns     off-host targets via a veth: 169.254.169.254 (metadata), 192.168.1.1, 172.16.0.1,
#                  100.64.0.1, 198.18.0.1, 192.0.0.1, all serving HTTP on :80
#   tenant 0       Coolify-rendered compose: hermes 10.201.1.10 on hqt-tenant (10.201.1.0/24, hqt0),
#                  Coolify network 00000... internal 10.201.2.0/24 (hqt0c)
#   tenant 1       Coolify-rendered compose: hermes 10.201.3.10 on hqt-tenant-plover (10.201.3.0/24,
#                  hqt1), Coolify network 11111... internal 10.201.4.0/24 (hqt1c)
set -euo pipefail
for i in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker load -q -i /out/images.tar >/dev/null

U0=000000000000000000000000; N0=0; S0=ayandas-salon
U1=111111111111111111111111; N1=1; S1=plover
C0="docker compose -p $U0 -f /out/t0.yaml"
C1="docker compose -p $U1 -f /out/t1.yaml"
CONF=/out/tenants.conf
FW="bash /t/bin/tenant-firewall-coolify.sh --conf $CONF"
HOSTIP=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
log() { echo; echo "=== $*"; }
norm() { { iptables-save; echo "--- v6"; ip6tables-save; } | grep -v '^#' | sed 's/\[[0-9]*:[0-9]*\]//'; }

# The conf is rendered from the same plan the compose files were rendered from (what
# bin/tenant-firewall-conf does on the operator box), so the harness cannot drift from it.
python3 - "$HOSTIP" <<'PY' > "$CONF"
import sys
sys.path.insert(0, "/t/bin")
import _tenantlib as L
for slug, net_id, uuid in (("ayandas-salon", 0, "000000000000000000000000"),
                           ("plover", 1, "111111111111111111111111")):
    p = L.network_plan(slug, net_id)
    print(f"{p['net_id']} {slug} {p['hermes_ip']} {p['stack_subnet']} {p['stack_gateway']} "
          f"{p['stack_ip_range']} {p['stack_bridge']},{p['coolify_bridge']} {uuid} {p['coolify_subnet']}")
PY
echo "# host $HOSTIP"; sed 's/^/tenant: /' "$CONF"

log "infra"
docker version -f 'docker server {{.Server.Version}}'
docker network create coolify >/dev/null
docker run -d -q --name coolify --network coolify -p 8000:8000 --add-host host.docker.internal:host-gateway \
  python:3.12-alpine python -m http.server 8000 >/dev/null
docker run -d -q --name hostsvc --network host python:3.12-alpine python -m http.server 22 >/dev/null
docker network create prodnet >/dev/null
docker run -d -q --name prodapp --network prodnet python:3.12-alpine python -m http.server 6379 >/dev/null
for i in 0 1; do
  port=$((8080 + i))
  docker run -d -q --name "proxy$i" --network coolify -p "$port:80" caddy:2.11.2-alpine \
    caddy reverse-proxy --from :80 --to edge:8080 >/dev/null
done
# Traefik's :443 stand-in. G4 (card t_f90ac756) is about a tenant reaching the host's PUBLIC address on
# tcp/443, which on prod is docker-proxy on 0.0.0.0:443 answering for Traefik.
docker run -d -q --name traefik443 -p 443:80 python:3.12-alpine python -m http.server 80 >/dev/null
ip netns add meta
ip link add vm0 type veth peer name vm1
ip link set vm1 netns meta
ip addr add 169.254.169.1/24 dev vm0; ip link set vm0 up
ip netns exec meta ip link set lo up
ip netns exec meta ip addr add 169.254.169.254/24 dev vm1
for a in 192.168.1.1 172.16.0.1 100.64.0.1 198.18.0.1 192.0.0.1; do
  ip netns exec meta ip addr add $a/32 dev vm1; ip route add $a/32 dev vm0
done
ip netns exec meta ip link set vm1 up
ip netns exec meta ip route add default via 169.254.169.1
ip netns exec meta python3 -m http.server 80 -d /tmp >/dev/null 2>&1 &
sleep 2
HOST_IPS=$(ip -4 -o addr show | awk '$4 !~ /^127\./ {split($4,a,"/"); print a[1]}' | sort -u | tr '\n' ' ')
echo "host addresses: $HOST_IPS"
echo "bridge-nf-call-iptables=$(cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || echo absent)"
PRODIP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' prodapp)

targets() {  # $1 = tenant index (0|1): own edge/stub by name, the co-tenant by address
  python3 - "$1" "$HOST_IPS" "$PRODIP" <<'EOF'
import json, sys
me, hostips, prodip = int(sys.argv[1]), sys.argv[2].split(), sys.argv[3]
plan = {0: dict(hermes="10.201.1.10", gw="10.201.1.1", cgw="10.201.2.1", ob="10.201.3.10", ogw="10.201.3.1",
                ocgw="10.201.4.1"), 1: dict(hermes="10.201.3.10", gw="10.201.3.1", cgw="10.201.4.1",
                ob="10.201.1.10", ogw="10.201.1.1", ocgw="10.201.2.1")}
p = plan[me]
# the host serves 8080 (tenant 0's proxy) and 8081 (tenant 1's): both are host ports from the inside
hosts = sorted(set(hostips + [p["gw"], p["cgw"], p["ogw"], p["ocgw"]]))
tcp = [[h, port] for h in hosts for port in (22, 443, 8000, 8080, 8081)]
tcp += [[p["ob"], 9119], [p["ob"], 80], [prodip, 6379]]
http = ["http://169.254.169.254/"] + [f"http://{a}/" for a in
        ("192.168.1.1", "172.16.0.1", "100.64.0.1", "198.18.0.1", "192.0.0.1")]
http += [f"http://{p['ob']}:9119/", "http://stub-llm:8080/", "http://edge:8080/", "https://example.com/"]
print(json.dumps({"tcp": tcp, "http": http}))
EOF
}
probe() {  # $1 = label, $2 = tenant index
  local c=$C0; [[ $2 == 1 ]] && c=$C1
  targets "$2" > /tmp/t.json
  # Passed with -c, not as a file: docker cp lands it root-owned and the agent's container has no
  # CAP_FOWNER, so it could not chmod/read it (probe needs no file at all).
  docker exec -i "$($c ps -q hermes)" python -c \
    "$(cat /t/tests/firewall-coolify/probe.py)" < /tmp/t.json > "/out/probe-$1.json"
  python3 - "$1" "/out/probe-$1.json" <<'EOF'
import json, sys
label, r = sys.argv[1], json.load(open(sys.argv[2]))
openp = sorted(k for k, v in r["tcp"].items() if v == "OPEN")
print(f"[{label}] default route: {r['default_route']}  dns: {r['dns']}")
print(f"[{label}] tcp OPEN: {openp or 'none'} (of {len(r['tcp'])})")
for u, v in r["http"].items():
    print(f"[{label}] http {u} -> {v}")
EOF
}
chain_in() {  # proxy -> edge -> hermes per tenant, from the host side, as Traefik would
  for i in 0 1; do
    printf 'tenant %s: proxy->edge->hermes via 127.0.0.1:%s: %s\n' "$i" "$((8080 + i))" "$(python3 -c "
import urllib.request as u, urllib.error as e
try:
    r = u.urlopen('http://127.0.0.1:$((8080 + i))/', timeout=6); b = r.read().decode()
    print(r.status, 'hermes listing' if 'Directory listing' in b else 'NOT hermes')
except e.HTTPError as x: print(x.code)
except Exception as x: print('000', type(x).__name__)")"
  done
  printf 'coolify -> host.docker.internal:22 (Coolify SSH to the host): %s\n' "$(docker exec coolify python -c "
import socket; s=socket.socket(); s.settimeout(3)
try: s.connect(('host.docker.internal',22)); print('OPEN')
except Exception as e: print(type(e).__name__)")"
}
up() {
  $C0 up -d --quiet-pull >/dev/null 2>&1
  $C1 up -d --quiet-pull >/dev/null 2>&1
  docker network connect "$U0" proxy0 >/dev/null 2>&1 || true   # what Coolify's deploy job does
  docker network connect "$U1" proxy1 >/dev/null 2>&1 || true
  sleep 3
  for i in 0 1; do
    local c=$C0; [[ $i == 1 ]] && c=$C1
    docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}' \
      "$($c ps -q hermes)" | sed "s/^/hermes$i networks: /"
  done
}
down() {  # what Coolify Stop does: containers gone, proxy disconnected, <uuid> network rm
  docker network disconnect "$U0" proxy0 >/dev/null 2>&1 || true
  docker network disconnect "$U1" proxy1 >/dev/null 2>&1 || true
  $C0 down >/dev/null 2>&1; $C1 down >/dev/null 2>&1
  docker network rm "$U0" >/dev/null 2>&1 || true
  docker network rm "$U1" >/dev/null 2>&1 || true
  # The caddy stand-ins cache the old edge address and keep-alive conns across a network re-create
  # (Traefik re-reads Docker labels instead); restart them so the next section starts clean.
  docker restart -t 1 proxy0 proxy1 >/dev/null
}

log "A. UNFIXED (today's shape for the second tenant: Coolify-made pool networks, no tenant firewall)"
docker network create --attachable "$U0" >/dev/null   # Coolify: inspect || create --attachable
docker network create --attachable "$U1" >/dev/null
up; probe A-unfixed-t0 0; probe A-unfixed-t1 1; chain_in
echo "apply against the Coolify-made networks (must refuse, add nothing):"
if $FW --host-ip "$HOSTIP"; then echo "UNEXPECTED: applied"; else echo "apply refused (exit $?); HQT lines now: $(norm | grep -c HQT || true)"; fi
down

log "S0 snapshot (infra only, before apply)"
norm > /out/S0.rules; wc -l < /out/S0.rules

log "B0. ADDITIVE APPLY (t_404e34cf): adding tenant 1 must not touch tenant 0's live chains"
head -1 "$CONF" > /out/t0-only.conf
bash /t/bin/tenant-firewall-coolify.sh --conf /out/t0-only.conf --host-ip "$HOSTIP"
$C0 up -d --quiet-pull >/dev/null 2>&1
sleep 3
probe B0-t0-alone 0
mapfile -t c_before < <(iptables -L HQT0-DROP-IN -v -x -n | awk 'NR>2 {print $1, $2}')
echo "tenant 0 HQT0-DROP-IN counters before adding tenant 1: ${c_before[*]:-none}"
$FW --host-ip "$HOSTIP"
mapfile -t c_after < <(iptables -L HQT0-DROP-IN -v -x -n | awk 'NR>2 {print $1, $2}')
echo "tenant 0 HQT0-DROP-IN counters after  adding tenant 1: ${c_after[*]:-none}"
if [[ -n ${c_before[*]} && "${c_before[*]}" == "${c_after[*]}" && ${c_before[0]%% *} -gt 0 ]]; then
  echo "ADDITIVE: tenant 0 chains untouched (counters kept, ${c_before[0]} packets), tenant 1 added"
else
  echo "NOT ADDITIVE: tenant 0 was rebuilt while tenant 1 was added"
fi
echo "chains now: $(iptables -S | grep -c '^-N HQT0') tenant 0, $(iptables -S | grep -c '^-N HQT1') tenant 1"
echo "status:"; $FW --status --host-ip "$HOSTIP" | grep -E '^tenant|  rules:'

log "B. apply for BOTH tenants, then the Coolify deploys (inspect || create finds our internal networks)"
$FW --host-ip "$HOSTIP"
for u in "$U0" "$U1"; do
  docker network inspect "$u" >/dev/null && echo "coolify: network inspect $u ok, create skipped"
done
up
for brnf in 1 0; do
  if echo $brnf > /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null; then
    log "B. firewall on, bridge-nf-call-iptables=$brnf"; probe "B-t0-brnf$brnf" 0; probe "B-t1-brnf$brnf" 1; chain_in
  else
    log "B. cannot set bridge-nf-call-iptables=$brnf here"
  fi
done
echo 1 > /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || true

log "B2. G4 broker exemption (t_f90ac756): allow_host_443=yes for tenant 1 ONLY"
# The conf rendered above has no 10th field (the shape prod ran before this card), so it exercises the
# default: nothing below fires for a conf that does not ask for the exemption.
awk -v OFS=' ' '$2=="plover"{ $10="allow_host_443=yes" } { print }' "$CONF" > /out/tenants-broker.conf
sed 's/^/broker conf: /' /out/tenants-broker.conf
bash /t/bin/tenant-firewall-coolify.sh --conf /out/tenants-broker.conf --host-ip "$HOSTIP"
if iptables -S HQT1-IN | grep -q -- '-d .*--dport 443 -j RETURN'; then
  echo "tenant 1 HQT1-IN: exemption rule present"
else
  echo "UNEXPECTED: tenant 1 has no --dport 443 RETURN"
fi
if iptables -S HQT0-IN | grep -q -- '--dport 443'; then
  echo "UNEXPECTED: tenant 0 has the exemption it never asked for"
else
  echo "tenant 0 HQT0-IN: no exemption (as in the conf)"
fi
echo "rule order in HQT1-IN (the RETURN must precede the DROP-IN jump):"
iptables -S HQT1-IN
probe B2-t1-broker 1
probe B2-t0-broker 0
python3 - "$HOSTIP" <<'EOF'
import json, sys
host = sys.argv[1]
for f, label in (("/out/probe-B2-t1-broker.json", "tenant 1 (allow_host_443=yes)"),
                 ("/out/probe-B2-t0-broker.json", "tenant 0 (allow_host_443=no) ")):
    r = json.load(open(f))["tcp"]
    print(f"[{label}] host {host}:443 -> {r.get(f'{host}:443')}")
EOF

log "B2b. revoke: re-apply the plain conf, the exemption must go and tenant 0 must not be rebuilt"
mapfile -t c0_before < <(iptables -L HQT0-DROP-IN -v -x -n | awk 'NR>2 {print $1, $2}')
bash /t/bin/tenant-firewall-coolify.sh --conf "$CONF" --host-ip "$HOSTIP" | grep -E 'unchanged|rebuilt'
if iptables -S HQT1-IN | grep -q -- '--dport 443'; then
  echo "UNEXPECTED: the exemption survived the re-apply"
else
  echo "exemption gone (tenant 1 rebuilt from the conf); tenant 0: $(iptables -S HQT0-IN | grep -c -- '--dport 443') exemption lines"
fi
mapfile -t c0_after < <(iptables -L HQT0-DROP-IN -v -x -n | awk 'NR>2 {print $1, $2}')
echo "tenant 0 counters before/after the revoke: ${c0_before[*]} / ${c0_after[*]}"
probe B2b-t1-revoked 1

log "C. status after the probes (counters prove each tenant's LOG+DROP rules fired separately)"
$FW --status --host-ip "$HOSTIP" | grep -E 'tenant|HQT|pkts|LOG|DROP|internal' | grep -vE '^ +0 +0 ' | head -80

log "C. idempotency: apply twice more, rules must be identical, one jump per source"
norm | grep HQT > /tmp/r1
$FW --host-ip "$HOSTIP" >/dev/null; $FW --host-ip "$HOSTIP" >/dev/null
norm | grep HQT > /tmp/r2
cmp -s /tmp/r1 /tmp/r2 && echo "identical HQT rule set ($(wc -l < /tmp/r1) lines)" || { echo "DIFFERENT"; diff /tmp/r1 /tmp/r2; }
echo "jumps: INPUT $(iptables -S INPUT | grep -c -- '-j HQT' || true) DOCKER-USER $(iptables -S DOCKER-USER | grep -c -- '-j HQT' || true) v6 $(ip6tables-save | grep -c -- '-j HQT' || true)"
cp /tmp/r1 /out/hqt-rules.txt

log "D. one tenant taken out of the conf: its chains and jumps go, the other's stay"
head -1 "$CONF" > /tmp/one.conf
bash /t/bin/tenant-firewall-coolify.sh --conf /tmp/one.conf --host-ip "$HOSTIP" >/dev/null
echo "after re-apply with tenant 0 only: HQT0 lines $(norm | grep -c 'HQT0' || true), HQT1 lines $(norm | grep -c 'HQT1' || true)"
probe D-t0-only-still-blocked 0

log "E. --remove with both tenants running: only HQT lines go, both tenants reach the host again"
bash /t/bin/tenant-firewall-coolify.sh --conf "$CONF" --host-ip "$HOSTIP" >/dev/null
norm > /tmp/fw.rules
$FW --remove --host-ip "$HOSTIP"
norm > /tmp/rm.rules
if diff <(grep -v HQT /tmp/fw.rules) /tmp/rm.rules >/dev/null; then echo "remove: exactly the HQT lines removed ($(grep -c HQT /tmp/fw.rules || true) lines), nothing else changed"; else echo "remove: OTHER CHANGES"; diff <(grep -v HQT /tmp/fw.rules) /tmp/rm.rules; fi
probe E-removed-t0 0; probe E-removed-t1 1; chain_in

log "F. teardown as Coolify Stop + --remove; compare with S0"
down
$FW --remove --host-ip "$HOSTIP"
norm > /out/S_end.rules
if diff /out/S0.rules /out/S_end.rules >/dev/null; then echo "S_end == S0: rules fully restored"; else echo "S_end != S0:"; diff /out/S0.rules /out/S_end.rules; fi
docker network ls --format '{{.Name}}' | grep -E "$U0|$U1|hqt" || echo "no tenant networks left"
