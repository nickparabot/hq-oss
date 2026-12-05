#!/usr/bin/env bash
# hq-connector.sh — install and drive the C1 hq-connector on the hq-dev stack (A2).
# Container hqdev-hermes-dev-1 ONLY (never the live agentbox Hermes). Run on agentbox as kuda
# from this directory.
#
#   ./hq-connector.sh install           Security C-3 order: remove the A1 dev-token provider and
#                                       its key FIRST (never both providers at once), copy
#                                       connector/hq into the volume, write the A2 config, restart,
#                                       then verify /api/status auth_providers == ["hq-device"],
#                                       `hermes hq doctor` and the addendum §3.4 posture
#   ./hq-connector.sh pair [label]      `hermes hq pair` in the container: shows the QR + manual
#                                       code and waits for the phone, then asks you to confirm.
#                                       Refuses without an interactive terminal (Security C-1/C-3:
#                                       never from an agent session).
#   ./hq-connector.sh devices [args]    `hermes hq devices ...` (list, revoke <id>, confirm <id>)
#   ./hq-connector.sh doctor            `hermes hq doctor`
#   ./hq-connector.sh status            /api/status auth fields + device count (no secrets)
#   ./hq-connector.sh remove            delete the plugin and its device table, restart (fail-closed)
set -euo pipefail
cd "$(dirname "$0")"
C=hqdev-hermes-dev-1
PY=/opt/hermes/.venv/bin/python
HERMES=/opt/hermes/bin/hermes
PLUG=/opt/data/plugins/hq
SRC=../../connector/hq
STATUS='import urllib.request as u; u.urlopen("http://127.0.0.1:9119/api/status", timeout=2)'

die() { echo "REFUSED: $*" >&2; exit 1; }
docker inspect "$C" >/dev/null 2>&1 || die "$C not found: run ./up.sh first"
[ "$(docker inspect "$C" --format '{{index .Config.Labels "com.docker.compose.project"}}')" = hqdev ] || die "$C is not the hqdev stack"

wait_dashboard() {
  local i
  for ((i = 0; i < 120; i++)); do
    docker exec "$C" $PY -c "$STATUS" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

check_providers() {
  docker exec -i "$C" $PY - <<'PY'
import json, urllib.request as u
s = json.load(u.urlopen("http://127.0.0.1:9119/api/status", timeout=5))
print("   status:", {k: s.get(k) for k in ("auth_required", "auth_providers")})
assert s.get("auth_required") is True and s.get("auth_providers") == ["hq-device"], s
PY
}

need_tty() {
  [ -t 0 ] && [ -t 1 ] || { echo "refusing: '$1' must run in an interactive terminal (Security C-1/C-3)" >&2; exit 2; }
}

case "${1:-}" in
  install)
    [ -f "$SRC/plugin.yaml" ] || die "connector source not found at $SRC"
    echo "== C-3: remove the A1 dev-token provider and its key first"
    docker exec "$C" rm -rf /opt/data/plugins/hq-a1-devtoken /opt/data/hq-a1
    docker exec "$C" sh -c 'test ! -e /opt/data/plugins/hq-a1-devtoken && test ! -e /opt/data/hq-a1' || die "dev-token remnants still present"
    echo "   hq-a1-devtoken plugin + key: gone"
    echo "== copy connector/hq into the named volume (docker cp, no mount)"
    docker exec "$C" rm -rf "$PLUG"
    tar --exclude=__pycache__ --exclude='*.pyc' -C "$SRC/.." --transform 's#^hq#plugins/hq#' -cf - hq | docker cp -q - "$C:/opt/data"
    echo "== A2 config (plugins.enabled: [hq], hq.public_origin, deployment managed)"
    docker cp ./config.yaml "$C:/opt/data/config.yaml"
    docker exec "$C" chown -R hermes:hermes /opt/data/plugins /opt/data/config.yaml
    docker exec -u hermes "$C" $HERMES hq doctor || die "hermes hq doctor failed"
    docker restart "$C" >/dev/null
    wait_dashboard || die "dashboard did not come up (docker logs $C)"
    echo "== provider check: hq-device must be the ONLY provider"
    check_providers || die "provider check failed"
    echo "== posture (addendum §3.4)"
    if docker exec "$C" sh -c 'ls -l /var/run/docker.sock' >/dev/null 2>&1; then die "docker.sock visible in $C"; fi
    echo "   /var/run/docker.sock: absent"
    docker inspect "$C" --format '   mounts={{range .Mounts}}{{.Type}}:{{.Name}}->{{.Destination}} {{end}}privileged={{.HostConfig.Privileged}} ports={{.HostConfig.PortBindings}} capadd={{.HostConfig.CapAdd}}'
    echo "installed. Next (a human at a terminal): ./hq-connector.sh pair \"Kuda S26 Ultra\""
    ;;
  pair)
    need_tty pair
    docker exec -it -u hermes "$C" $HERMES hq pair --label "${2:-Kuda phone}"
    ;;
  devices)
    shift
    docker exec -u hermes "$C" $HERMES hq devices "$@"
    ;;
  doctor)
    docker exec -u hermes "$C" $HERMES hq doctor
    ;;
  status)
    check_providers || true
    docker exec -u hermes "$C" $HERMES hq devices --all --json | $PY -c 'import json,sys; d=json.load(sys.stdin); print("   devices:", {s: sum(x["status"] == s for x in d) for s in ("active","pending","revoked")})' 2>/dev/null \
      || docker exec -u hermes "$C" $HERMES hq devices --all
    ;;
  remove)
    docker exec "$C" rm -rf "$PLUG" /opt/data/hq
    docker restart "$C" >/dev/null
    echo "removed: the dashboard has no provider again and refuses to serve (fail-closed)"
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 2
    ;;
esac
