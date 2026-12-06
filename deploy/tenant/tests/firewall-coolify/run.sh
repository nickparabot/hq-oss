#!/usr/bin/env bash
# Local proof for bin/tenant-firewall-coolify.sh (cards t_c05cd835 + t_404e34cf). Needs Docker on the
# operator box. Everything happens inside one throwaway privileged docker:27.5.1-dind container (its own
# network namespace and iptables); the box's real firewall is never touched. Torn down on exit.
#
#   deploy/tenant/tests/firewall-coolify/run.sh [OUTDIR]   -> OUTDIR/run.log (+ probe JSON, rule dumps)
#
# Two tenants are rendered from the real template and real plan (render.py), because the card is about
# two of them sharing one host: ayandas-salon (net 0, the live one) and plover (net 1, the second).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(cd "$HERE/../.." && pwd)
OUT=${1:-$(mktemp -d "${TMPDIR:-/tmp}/hqt-fw.XXXXXX")}
mkdir -p "$OUT"
NAME=hqt-fw-dind-$$
DIND=docker:27.5.1-dind
PY=${HQ_TENANT_VENV_PY:-$T/.venv/bin/python}
[[ -x $PY ]] || PY=python3
cleanup() { docker rm -f -v "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

"$PY" "$HERE/render.py" 000000000000000000000000 0 ayandas-salon > "$OUT/t0.yaml"
"$PY" "$HERE/render.py" 111111111111111111111111 1 plover > "$OUT/t1.yaml"
docker pull -q python:3.12-alpine >/dev/null; docker pull -q caddy:2.11.2-alpine >/dev/null; docker pull -q "$DIND" >/dev/null
docker save python:3.12-alpine caddy:2.11.2-alpine -o "$OUT/images.tar"
docker run -d --privileged --name "$NAME" -e DOCKER_TLS_CERTDIR= -v "$T:/t:ro" -v "$OUT:/out" "$DIND" >/dev/null
docker exec "$NAME" apk add -q bash python3 iproute2 >/dev/null
docker exec "$NAME" bash /t/tests/firewall-coolify/inside.sh 2>&1 | tee "$OUT/run.log"
rm -f "$OUT/images.tar"
echo "output: $OUT"
