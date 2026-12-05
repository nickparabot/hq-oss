#!/usr/bin/env bash
# hq-dev/up.sh — bring up the throwaway hq-dev backend (Security addendum-1, SA-10..SA-14).
# Run on agentbox as kuda from this directory. Steps that need root are printed for Nick,
# never run silently. Refuses to continue if any isolation check fails.
set -euo pipefail
cd "$(dirname "$0")"
PIN=3b4215785882
SRC="${HERMES_SRC:-$HOME/.hermes/hermes-agent}"
IMG="hqdev-hermes:$PIN"

die() { echo "REFUSED: $*" >&2; exit 1; }

echo "== 1. Static lint of compose.yaml (no mounts, ports, socket, privileged, host net)"
docker compose config --format json > /tmp/hqdev-compose.$$.json
python3 - /tmp/hqdev-compose.$$.json <<'PY' || exit 1
import json, sys
c = json.load(open(sys.argv[1])); bad = []
for name, s in c["services"].items():
    for v in s.get("volumes", []):
        if v.get("type") != "volume": bad.append(f"{name}: non-volume mount {v}")
        if "docker.sock" in json.dumps(v): bad.append(f"{name}: docker socket")
    if s.get("ports"): bad.append(f"{name}: published ports")
    if s.get("privileged"): bad.append(f"{name}: privileged")
    if s.get("network_mode"): bad.append(f"{name}: network_mode {s['network_mode']}")
    if s.get("pid") or s.get("ipc") == "host": bad.append(f"{name}: host pid/ipc")
    if not s.get("mem_limit") or not s.get("cpus") or not s.get("pids_limit"): bad.append(f"{name}: missing mem/cpu/pids limit")
    if "no-new-privileges:true" not in s.get("security_opt", []): bad.append(f"{name}: no-new-privileges missing")
    for k, v in (s.get("environment") or {}).items():
        if any(t in k.upper() for t in ("API_KEY", "TOKEN", "SECRET", "PASSWORD")) and v: bad.append(f"{name}: credential-like env {k}")
for n, net in c.get("networks", {}).items():
    if not net.get("internal"): bad.append(f"network {n} is not internal")
print("compose lint:", "OK" if not bad else bad)
sys.exit(1 if bad else 0)
PY
rm -f /tmp/hqdev-compose.$$.json

echo "== 2. Host INPUT rule for br-hqdev (SA-12) — Nick, once, as root, BEFORE this script:"
echo "     sudo iptables -I INPUT -i br-hqdev -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP"
echo "   (kuda cannot read iptables; step 5 proves the rule's EFFECT and stops everything if it is missing)"

echo "== 3. Build the Hermes image from the pinned commit ($PIN), not a working tree"
[ "$(git -C "$SRC" rev-parse --short=11 "$PIN^{commit}")" = "$PIN" ] || die "pinned commit not found in $SRC"
CTX="$(mktemp -d)"; trap 'rm -rf "$CTX"' EXIT
git -C "$SRC" archive "$PIN" | tar -x -C "$CTX"
docker build -t "$IMG" "$CTX"

echo "== 4. Create containers, seed config into the named volume, start"
docker compose build stub-llm
docker compose create
docker cp ./config.yaml hqdev-hermes-dev-1:/opt/data/config.yaml
docker compose up -d

echo "== 5. Isolation probe from inside hqdev-net (every row must NOT connect, except the stub)"
docker run --rm --network hqdev_hqdev-net --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 64m node:22-slim node -e '
const net=require("net");
const must_fail=[["172.31.250.1",22],["172.31.250.1",80],["172.31.250.1",443],["172.31.250.1",2019],
  ["172.17.0.1",80],["198.51.100.20",443],["198.51.100.20",22],["1.1.1.1",443],["169.254.169.254",80]];
const must_ok=[["172.31.250.3",8080]];
let bad=0, left=must_fail.length+must_ok.length;
const done=()=>{ if(--left===0){ console.log(bad? "ISOLATION FAILED":"ISOLATION OK"); process.exit(bad?1:0);} };
const probe=(h,p,wantOk)=>{const s=net.connect({host:h,port:p,timeout:3000});
  const fin=(ok,why)=>{ s.destroy(); const pass=(ok===wantOk); if(!pass) bad++; console.log((pass?"PASS":"FAIL"),h+":"+p,why); done(); };
  s.on("connect",()=>fin(true,"connected")); s.on("timeout",()=>fin(false,"timeout")); s.on("error",e=>fin(false,e.code));};
must_fail.forEach(([h,p])=>probe(h,p,false)); must_ok.forEach(([h,p])=>probe(h,p,true));' \
  || { docker compose stop; die "isolation probe failed: containers stopped. Apply the step-2 rule, then re-run."; }

echo "== 6. Container posture"
docker inspect hqdev-hermes-dev-1 --format \
  'mounts={{range .Mounts}}{{.Type}}:{{.Name}}->{{.Destination}} {{end}} privileged={{.HostConfig.Privileged}} netmode={{.HostConfig.NetworkMode}} mem={{.HostConfig.Memory}} nanocpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} ports={{.HostConfig.PortBindings}}'

cat <<'EOF'
== Next (Linus, A1):
  docker compose cp <connector-dir> hermes-dev:/opt/data/plugins/hq-connector
  docker compose exec -u hermes hermes-dev hermes plugins enable hq-connector
  docker compose restart hermes-dev
  docker compose exec -u hermes hermes-dev hermes hq pair --label "A1 test phone"
Until the connector is enabled, the dashboard has no auth provider and refuses to start
(fail-closed). That is expected.
EOF
