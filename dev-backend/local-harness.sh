#!/usr/bin/env bash
# Local proof of the edge allowlist (what Anton ran before opening the PR). v1.4 added a check that
# Range/If-Range reach the upstream on the media route; v1.5 (HQ Projects D9, AC-P11) adds a check
# that only the six D9 project routes ever reach the upstream (never projects/folders); v1.6 adds the
# same check for the three Phase 1a question shapes (and never /questions/metrics, v1.6a). No root, no
# changes to /etc/caddy: runs a private Caddy on 127.0.0.1:18080 (plain HTTP, admin off)
# with the SAME snippet file, in front of a mock upstream that echoes what it received.
# Then runs test-matrix.sh against it and checks the upstream saw no Cookie/Origin and the
# rewritten Host, and that the access log holds no credential.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${TMPDIR:-/tmp}/hq-edge-harness"; rm -rf "$W"; mkdir -p "$W"

# 1) mock upstream: 200 + JSON echo of method/path/headers; also records them to a file.
cat > "$W/mock.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
LOG = sys.argv[1]
class H(BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        got = self.rfile.read(n) if n else b""
        rec = {"method": self.command, "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}}
        with open(LOG, "a") as f: f.write(json.dumps(rec) + "\n")
        if len(got) < n: return  # truncated (over-cap) body: Caddy has already answered 413
        body = b'{"upstream":true}'
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Set-Cookie", "leak=1"); self.send_header("Server", "uvicorn")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    do_GET = do_POST = do_PATCH = do_DELETE = do_PUT = _any
    def log_message(self, *a): pass
    def handle(self):
        try: super().handle()
        except (BrokenPipeError, ConnectionResetError): pass
ThreadingHTTPServer(("127.0.0.1", 18119), H).serve_forever()
PY
python3 "$W/mock.py" "$W/upstream.jsonl" & MOCK=$!

# 2) private Caddy using the real snippet file; logs redirected into the harness dir.
sed "s#/var/log/caddy/#$W/#" "$HERE/00-hq-allowlist.caddy" > "$W/00-hq-allowlist.caddy"
cat > "$W/Caddyfile" <<EOF
{
	admin off
	auto_https off
}
import $W/00-hq-allowlist.caddy
http://hq.test:18080 {
	import hq_log hq-access.log
	import hq_headers
	import hq_allowlist 127.0.0.1:18119 ai.ourhost.example
}
EOF
caddy run --config "$W/Caddyfile" --adapter caddyfile > "$W/caddy.out" 2>&1 & CADDY=$!
trap 'kill $MOCK $CADDY 2>/dev/null || true' EXIT
for i in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18080/ -H 'Host: hq.test' && break; sleep 0.2; done
kill -0 $CADDY 2>/dev/null || { echo "caddy failed to start:"; tail -3 "$W/caddy.out"; exit 2; }

# 3) the matrix, with mock expectations for routed rows.
rc=0
ROUTED=200 WS_ROUTED=200 bash "$HERE/test-matrix.sh" http://127.0.0.1:18080 hq.test || rc=$?

# 4) what the upstream actually received, and what the log kept.
python3 - "$W/upstream.jsonl" "$W/hq-access.log" <<'PY'
import json, sys
recs = [json.loads(l) for l in open(sys.argv[1])]
bad = []
for r in recs:
    h = r["headers"]
    if "cookie" in h: bad.append(("cookie reached upstream", r["path"]))
    if "origin" in h: bad.append(("origin reached upstream", r["path"]))
    if "x-forwarded-prefix" in h: bad.append(("x-forwarded-prefix reached upstream", r["path"]))
    if h.get("host") != "ai.ourhost.example": bad.append(("host not rewritten", h.get("host")))
    path = r["path"].split("?")[0]
    if path.startswith(("/login", "/auth/", "/api/pty", "/api/config", "/api/status", "/api/env",
                        "/api/console", "/api/audio/voice-config", "/assets/")) or path == "/":
        bad.append(("blocked path reached upstream", r["path"]))
media = [r for r in recs if "/api/plugins/hq/media/med_" in r["path"]]
ranged = [r for r in media if r["headers"].get("range")]
if not ranged: bad.append(("Range never reached upstream on the media route", None))
if not any(r["headers"].get("if-range") for r in media): bad.append(("If-Range never reached upstream", None))
for r in recs:
    keys = {kv.split("=", 1)[0] for kv in r["path"].partition("?")[2].split("&") if kv}
    if "/api/plugins/hq/" in r["path"] and keys & {"path", "url", "file"}:
        bad.append(("path/url/file query reached upstream", r["path"]))
    if r["path"].startswith(("/api/media", "/api/files", "/api/fs/")):
        bad.append(("dashboard file route reached upstream", r["path"]))
# v1.5: only these (method, path) pairs under /projects may reach the upstream; never D9b folders.
import re
PRJ = r"prj_[A-Za-z0-9_-]{22}"
ALLOWED = [("GET", rf"/api/plugins/hq/projects(/{PRJ}/chats)?"), ("POST", r"/api/plugins/hq/projects(/membership)?"),
           ("PATCH", rf"/api/plugins/hq/projects/{PRJ}"), ("DELETE", rf"/api/plugins/hq/projects/{PRJ}")]
projects = [r for r in recs if r["path"].startswith("/api/plugins/hq/project")]
for r in projects:
    path = r["path"].split("?")[0]
    if not any(r["method"] == m and re.fullmatch(rx, path) for m, rx in ALLOWED):
        bad.append(("projects request outside the six D9 routes reached upstream", r["method"], r["path"]))
    if "/folders" in path:
        bad.append(("D9b projects/folders reached upstream", r["path"]))
seen = {(r["method"], r["path"].split("?")[0].count("/")) for r in projects}
print(f"projects requests upstream: {len(projects)} (distinct method/depth: {len(seen)})")
# v1.6: only these three (method, path) shapes under /questions may reach the upstream. The
# metrics route is denied on purpose (v1.6a: no client calls it), so anything else here is a
# widening bug, not a pass.
Q = r"q_[A-Za-z0-9_-]{20}"
QALLOWED = [("GET", r"/api/plugins/hq/questions"), ("GET", rf"/api/plugins/hq/questions/{Q}"),
            ("POST", rf"/api/plugins/hq/questions/{Q}/answer")]
questions = [r for r in recs if "/api/plugins/hq/question" in r["path"]]
for r in questions:
    path = r["path"].split("?")[0]
    if not any(r["method"] == m and re.fullmatch(rx, path) for m, rx in QALLOWED):
        bad.append(("question request outside the three v1.6 shapes reached upstream",
                    r["method"], r["path"]))
    if "metrics" in path:
        bad.append(("/questions/metrics reached upstream (v1.6a denies it)", r["method"], r["path"]))
print(f"question requests upstream: {len(questions)} (allowed shapes only: "
      f"{len(questions) == sum(1 for r in questions if any(r['method'] == m and re.fullmatch(rx, r['path'].split('?')[0]) for m, rx in QALLOWED))})")
print(f"media requests upstream: {len(media)} (with Range: {len(ranged)})")
print(f"upstream saw {len(recs)} requests; violations: {len(bad)}")
for b in bad: print("  VIOLATION", b)
log = open(sys.argv[2]).read()
leaks = [m for m in ("Bearer ", "hermes-gateway-ticket.", "token=x", "internal=x", "leak=1") if m in log]
print(f"access log lines: {log.count(chr(10))}; credential markers found in log: {leaks or 'none'}")
sys.exit(1 if bad or leaks else 0)
PY
rc2=$?
echo "harness: matrix rc=$rc, upstream/log rc=$rc2"
exit $(( rc || rc2 ))
