#!/usr/bin/env bash
# a1-local-e2e.sh — prove the hq-dev image + hq-a1-devtoken + the app's runtime-proof code
# end to end on agentbox WITHOUT any network exposure, before Nick wires DNS/Caddy.
#
# Topology: the stub LLM runs with --network none; hermes-dev joins its network namespace
# (--network container:stub), so the pair share a loopback and have NO other interface:
# no internet, no host, no bridge gateway. That is stricter than compose.yaml's internal
# bridge, so it needs no SA-12 firewall rule. Same image, caps, limits, tmpfs and
# no-new-privileges as compose.yaml; the only config difference is the model base_url
# (127.0.0.1 instead of the stub's bridge IP).
#
# The proof client is the app's own src/proof/runtime-proof.ts + the vendored
# @hermes/shared client, run by the image's Node inside the hermes container. The token is
# minted into the container's /tmp (tmpfs) and never printed.
#
# Everything is removed on exit (containers + volume). Usage: ./a1-local-e2e.sh
set -euo pipefail
cd "$(dirname "$0")"
HERE="$PWD"
REPO="$(cd ../.. && pwd)"
PIN=3ac54e1012be
IMG="hqdev-hermes:$PIN"
P=hqa1e2e
STUB="$P-stub" HERMES="$P-hermes" VOL="$P-data"
PY=/opt/hermes/.venv/bin/python
PLUG=/opt/data/plugins/hq-a1-devtoken

cleanup() {
  docker rm -f "$HERMES" "$STUB" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
}
[[ "${KEEP:-0}" == 1 ]] || trap cleanup EXIT
cleanup

fail() { echo "E2E FAILED: $*" >&2; docker logs --tail 60 "$HERMES" 2>&1 | sed 's/^/  hermes| /' >&2 || true; exit 1; }
hx() { docker exec -u hermes "$HERMES" "$@"; }

docker image inspect "$IMG" >/dev/null 2>&1 || fail "image $IMG missing: build it as in up.sh step 3"

echo "== 1. stub LLM (network none, read-only, uid 65534, all caps dropped)"
docker compose build -q stub-llm
docker run -d --name "$STUB" --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --memory 128m --memory-swap 128m --cpus 0.25 --pids-limit 64 \
  hqdev-stub-llm:local >/dev/null

echo "== 2. hermes-dev (shares only the stub's loopback; compose.yaml caps and limits)"
docker create --name "$HERMES" --network "container:$STUB" -v "$VOL:/opt/data" \
  -e HERMES_UID=10000 -e HERMES_GID=10000 -e HERMES_DASHBOARD=1 \
  -e HERMES_DASHBOARD_HOST=0.0.0.0 -e HERMES_DASHBOARD_PORT=9119 \
  -e HERMES_DASHBOARD_PUBLIC_URL=https://hq-dev.ourhost.example \
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --security-opt no-new-privileges:true --memory 2g --memory-swap 2g --cpus 1 --pids-limit 512 \
  --ulimit nofile=4096:8192 --tmpfs /tmp:size=256m,mode=1777 \
  "$IMG" gateway run >/dev/null
sed 's#http://172.31.250.3:8080/v1#http://127.0.0.1:8080/v1#' config.yaml > "$TMPDIR/$P-config.yaml"
docker cp -q "$TMPDIR/$P-config.yaml" "$HERMES:/opt/data/config.yaml"
rm -f "$TMPDIR/$P-config.yaml"
# docker cp cannot create parent dirs; stream a tar rooted at /opt/data instead.
tar --exclude=__pycache__ --transform 's#^a1-devtoken#plugins/hq-a1-devtoken#' -cf - a1-devtoken | docker cp -q - "$HERMES:/opt/data"
docker start "$HERMES" >/dev/null

wait_for() { # wait_for <seconds> <python expr that exits 0 when ready>
  local i
  for ((i = 0; i < $1; i++)); do
    if docker exec "$HERMES" $PY -c "$2" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
STATUS='import urllib.request as u; u.urlopen("http://127.0.0.1:9119/api/status", timeout=2)'

echo "== 3. fail-closed check: no key yet -> no provider -> the gated dashboard must NOT serve"
wait_for 60 'import os; os.stat("/opt/data/config.yaml")' || fail "container never came up"
sleep 20
if docker exec "$HERMES" $PY -c "$STATUS" >/dev/null 2>&1; then fail "dashboard served with no auth provider"; fi
echo "   ok: nothing listening on :9119 without a provider"

echo "== 4. create the dev key (inside the volume), restart, wait for the dashboard"
hx $PY "$PLUG/mint.py" --init-only
docker restart "$HERMES" >/dev/null
wait_for 120 "$STATUS" || fail "dashboard did not come up with hq-a1-devtoken"
docker exec -i "$HERMES" $PY - <<'PY' || fail "status check"
import json, urllib.request as u
s = json.load(u.urlopen("http://127.0.0.1:9119/api/status", timeout=5))
print("   status:", {k: s.get(k) for k in ("version", "auth_required", "auth_providers")})
assert s.get("auth_required") is True, s
assert s.get("auth_providers") == ["hq-a1-devtoken"], s
PY

echo "== 5. negative auth checks (all must be 401 at POST /api/auth/ws-ticket)"
hx $PY "$PLUG/mint.py" --out /tmp/a1.token --ttl-hours 1
docker exec -u hermes -i "$HERMES" $PY - <<'PY' || fail "negative checks"
import base64, json, urllib.request as u, urllib.error as e
tok = open("/tmp/a1.token").read().strip()
h, p, s = tok.split(".")
b = lambda d: base64.urlsafe_b64encode(json.dumps(d, separators=(",", ":")).encode()).rstrip(b"=").decode()
claims = json.loads(base64.urlsafe_b64decode(p + "=="))
cases = {
    "no bearer": None,
    "garbage": "nope",
    "tampered signature": f"{h}.{p}.{s[:-2]}{'AA' if s[-2:] != 'AA' else 'BB'}",
    "payload swapped (sub)": f"{h}.{b({**claims, 'sub': 'a1-test:evil'})}.{s}",
    "wrong aud (re-signed impossible; payload swap)": f"{h}.{b({**claims, 'aud': 'https://hq.ourhost.example'})}.{s}",
    "HS256 header": f"{b({'alg': 'HS256', 'typ': 'hq-device+jwt'})}.{p}.{s}",
    "alg none": f"{b({'alg': 'none', 'typ': 'hq-device+jwt'})}.{p}.",
}
bad = 0
for name, t in cases.items():
    req = u.Request("http://127.0.0.1:9119/api/auth/ws-ticket", data=b"{}", method="POST",
                    headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {t}"} if t else {})})
    try:
        code = u.urlopen(req, timeout=5).status
    except e.HTTPError as err:
        code = err.code
    ok = code == 401
    bad += not ok
    print(f"   {'PASS' if ok else 'FAIL'} {name}: {code}")
raise SystemExit(1 if bad else 0)
PY

echo "== 6. runtime proof: the app's runtime-proof.ts + vendored @hermes/shared, in the container's Node"
# docker cp cannot write into a tmpfs, so the sources go to a scratch dir in the volume
# (removed right after). Only the proof module and the vendored client are copied.
SRC=/opt/data/a1-e2e
tar -C "$REPO" -cf - src/proof/runtime-proof.ts src/hermes/shared/src dev-backend/hq-dev/e2e dev-backend/00-hq-allowlist.caddy | docker cp -q - "$HERMES:/opt/data/a1-e2e-tmp" 2>/dev/null || {
  docker exec "$HERMES" mkdir -p /opt/data/a1-e2e-tmp
  tar -C "$REPO" -cf - src/proof/runtime-proof.ts src/hermes/shared/src dev-backend/hq-dev/e2e dev-backend/00-hq-allowlist.caddy | docker cp -q - "$HERMES:/opt/data/a1-e2e-tmp"
}
docker exec "$HERMES" sh -c "rm -rf $SRC && mv /opt/data/a1-e2e-tmp $SRC && chown -R hermes:hermes $SRC"
docker exec -u hermes -e HQ_SRC_ROOT=file://$SRC/src/ -w $SRC/dev-backend/hq-dev/e2e "$HERMES" \
  node --import ./ts-hook.mjs run-proof.mjs http://127.0.0.1:9119 /tmp/a1.token --insecure || fail "runtime proof"

echo "== 6b. the minted token matches the hq edge's device-bearer regexp (00-hq-allowlist.caddy), not the pair one"
docker exec -u hermes -i "$HERMES" $PY - "$SRC/dev-backend/00-hq-allowlist.caddy" <<'PY' || fail "edge shape"
import re, sys
caddy = open(sys.argv[1]).read()
tok = "Bearer " + open("/tmp/a1.token").read().strip()
pats = set(re.findall(r'header_regexp (\w+) Authorization "([^"]+)"', caddy))
res = {name: bool(re.search(p, tok)) for name, p in pats}
print("   edge matchers:", res)
raise SystemExit(0 if res.pop("pair") is False and res and all(res.values()) else 1)
PY
docker exec "$HERMES" rm -rf "$SRC"

echo "== 7. revoke: --rotate + restart must kill every token from the old key"
hx $PY "$PLUG/mint.py" --out /opt/data/hq-a1/old.token --ttl-hours 1
hx $PY "$PLUG/mint.py" --rotate --init-only
docker restart "$HERMES" >/dev/null
wait_for 120 "$STATUS" || fail "dashboard did not come back after rotate"
hx $PY "$PLUG/mint.py" --out /opt/data/hq-a1/new.token --ttl-hours 1
docker exec -u hermes -i "$HERMES" $PY - <<'PY' || fail "rotate check"
import urllib.request as u, urllib.error as e
def code(path):
    tok = open(path).read().strip()
    req = u.Request("http://127.0.0.1:9119/api/auth/ws-ticket", data=b"{}", method="POST",
                    headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
    try:
        return u.urlopen(req, timeout=5).status
    except e.HTTPError as err:
        return err.code
old, new = code("/opt/data/hq-a1/old.token"), code("/opt/data/hq-a1/new.token")
print(f"   old-key token: {old} (want 401); new-key token: {new} (want 200)")
raise SystemExit(0 if (old, new) == (401, 200) else 1)
PY
hx rm -f /opt/data/hq-a1/old.token /opt/data/hq-a1/new.token

echo "== 8. posture (addendum §3.4)"
docker inspect "$HERMES" --format \
  '   mounts={{range .Mounts}}{{.Type}}:{{.Name}}->{{.Destination}} {{end}}privileged={{.HostConfig.Privileged}} netmode={{.HostConfig.NetworkMode}} mem={{.HostConfig.Memory}} nanocpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} ports={{.HostConfig.PortBindings}} capadd={{.HostConfig.CapAdd}} secopt={{.HostConfig.SecurityOpt}}'
if docker exec "$HERMES" sh -c 'ls -l /var/run/docker.sock' >/dev/null 2>&1; then fail "docker.sock visible"; fi
echo "   ok: /var/run/docker.sock absent"
LEAK="$(docker exec "$HERMES" sh -c 'env' | grep -iE 'key|token|secret|passw' | cut -d= -f1 | tr '\n' ' ' || true)"
echo "   env names matching key|token|secret|passw: ${LEAK:-<none>}"
docker exec "$HERMES" sh -c 'cat /proc/net/route | wc -l; ls /sys/class/net' | tr '\n' ' ' | sed 's/^/   routes(lines incl. header) + interfaces: /'; echo

echo "E2E PASSED"
