#!/usr/bin/env bash
# a1-devtoken.sh — install / use / revoke the A1-only dev token on the hq-dev stack that
# up.sh started (container hqdev-hermes-dev-1). Run on agentbox as kuda from this directory.
#
#   ./a1-devtoken.sh install          copy the plugin into the volume, create the key, restart,
#                                     verify the dashboard serves with hq-a1-devtoken as the
#                                     ONLY provider, then the addendum §3.4 posture checks
#   ./a1-devtoken.sh qr [hours]       mint one test token (default 24 h, max 24 h) and print it
#                                     as a terminal QR code. Scan it with the phone camera, copy
#                                     the text, paste into HQ > Diagnostics. Never paste the
#                                     token into Kanban, Basecamp, chat or a PR.
#   ./a1-devtoken.sh rotate           new key + restart: every token minted so far stops working
#   ./a1-devtoken.sh remove           delete plugin + key + restart (dashboard goes fail-closed)
#
# install, qr and rotate refuse on an A2 stack (hq-connector installed). A1 is retired.
set -euo pipefail
cd "$(dirname "$0")"
C=hqdev-hermes-dev-1
PY=/opt/hermes/.venv/bin/python
PLUG=/opt/data/plugins/hq-a1-devtoken
STATUS='import urllib.request as u; u.urlopen("http://127.0.0.1:9119/api/status", timeout=2)'

die() { echo "REFUSED: $*" >&2; exit 1; }
docker inspect "$C" >/dev/null 2>&1 || die "$C not found: run ./up.sh first"

# Security A2 review N-13: A1 is retired. Once hq-connector.sh has installed the A2 connector
# (/opt/data/plugins/hq), never put a dev signing key or dev-token plugin back in the volume.
# Only `remove` (which deletes them) still runs on an A2 stack.
case "${1:-}" in
  install | qr | rotate)
    if docker exec "$C" test -e /opt/data/plugins/hq; then
      die "this is an A2 stack (/opt/data/plugins/hq exists). The A1 dev token is retired; pair a phone with 'hermes hq pair' (see dev-backend/README.md)"
    fi
    ;;
esac

wait_dashboard() {
  local i
  for ((i = 0; i < 120; i++)); do
    docker exec "$C" $PY -c "$STATUS" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

case "${1:-}" in
  install)
    echo "== copy plugin into the named volume (docker cp, no mount)"
    tar --exclude=__pycache__ --transform 's#^a1-devtoken#plugins/hq-a1-devtoken#' -cf - a1-devtoken | docker cp -q - "$C:/opt/data"
    docker exec "$C" chown -R hermes:hermes /opt/data/plugins
    echo "== create the dev key inside the volume"
    docker exec -u hermes "$C" $PY "$PLUG/mint.py" --init-only
    docker restart "$C" >/dev/null
    wait_dashboard || die "dashboard did not come up (docker logs $C)"
    docker exec -i "$C" $PY - <<'PY' || die "provider check failed"
import json, urllib.request as u
s = json.load(u.urlopen("http://127.0.0.1:9119/api/status", timeout=5))
print("   status:", {k: s.get(k) for k in ("auth_required", "auth_providers")})
assert s.get("auth_required") is True and s.get("auth_providers") == ["hq-a1-devtoken"], s
PY
    echo "== posture (addendum §3.4)"
    if docker exec "$C" sh -c 'ls -l /var/run/docker.sock' >/dev/null 2>&1; then die "docker.sock visible in $C"; fi
    echo "   /var/run/docker.sock: absent"
    echo "   env names matching key|token|secret|passw: $(docker exec "$C" env | grep -iE 'key|token|secret|passw' | cut -d= -f1 | tr '\n' ' ')"
    docker inspect "$C" --format '   mounts={{range .Mounts}}{{.Type}}:{{.Name}}->{{.Destination}} {{end}}privileged={{.HostConfig.Privileged}} ports={{.HostConfig.PortBindings}} capadd={{.HostConfig.CapAdd}}'
    echo "installed. Next: Nick wires DNS + Caddy (PR body), runs test-matrix.sh, then ./a1-devtoken.sh qr"
    ;;
  qr)
    # Security C-1: mint only from a human interactive terminal, never an agent session.
    [ -t 0 ] && [ -t 1 ] || { echo "refusing: qr must run in an interactive terminal (Security C-1)" >&2; exit 2; }
    hours="${2:-24}"
    docker exec -u hermes "$C" $PY "$PLUG/mint.py" --qr --ttl-hours "$hours"
    ;;
  rotate)
    docker exec -u hermes "$C" $PY "$PLUG/mint.py" --rotate --init-only
    docker restart "$C" >/dev/null
    wait_dashboard || die "dashboard did not come back"
    echo "rotated: all earlier A1 tokens are dead"
    ;;
  remove)
    docker exec "$C" rm -rf "$PLUG" /opt/data/hq-a1
    docker restart "$C" >/dev/null
    echo "removed: the dashboard has no provider again and refuses to serve (fail-closed)"
    ;;
  *)
    sed -n '2,15p' "$0"
    exit 2
    ;;
esac
