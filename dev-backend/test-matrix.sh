#!/usr/bin/env bash
# HQ edge test matrix (Security addendum-1, SA-8; v1.1 adds section G + push/decision rows in B-E;
# v1.2 adds section H, the A8 briefs feed; v1.3 adds section I, the A8 Ops PR/Deploy reads;
# v1.4 adds section J, agent media (M1, security/deliverables/2026-11-hq-media-delivery.md);
# v1.5 adds section K, HQ Projects D9 (hq-v2-chats spec Part C, AC-P11); v1.6 adds section L, the
# Phase 1a blocking-question routes (3 shapes routed, /questions/metrics denied, v1.6a)). Read-only: GET/POST/PATCH/DELETE probes
# with FAKE, well-shaped credentials. Nothing here can authenticate; no real token is used.
#
# Run from OUTSIDE agentbox (laptop, phone hotspot, any VPS) after DNS + Caddy reload:
#   ./test-matrix.sh https://hq.ourhost.example
#   ./test-matrix.sh https://hq-dev.ourhost.example
# Exit code 0 = every row passed. Paste the output into the Kanban card.
#
# Expectations for "routed" rows: the edge forwards, and the BACKEND rejects the fake
# credential (401 REST, 403 on a WS handshake). Override for a mock upstream:
#   ROUTED=200 WS_ROUTED=200 ./test-matrix.sh http://127.0.0.1:18080 hq.test
set -u
BASE="${1:?usage: test-matrix.sh <base-url> [host-header]}"
HOSTHDR="${2:-}"
ROUTED="${ROUTED:-401}"
WS_ROUTED="${WS_ROUTED:-403}"
BLOCKED=404

b64r() { head -c "$1" /dev/urandom | base64 -w0 | tr '+/' '-_' | tr -d '='; }
DEV_HDR="eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLWRldmljZStqd3QifQ"   # {"alg":"ES256","typ":"hq-device+jwt"}
PAIR_HDR="eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLXBhaXIrand0In0"     # {"alg":"ES256","typ":"hq-pair+jwt"}
SIG="$(b64r 64)"; SIG="${SIG:0:86}"
DEV="Bearer ${DEV_HDR}.$(b64r 48).${SIG}"
PAIR="Bearer ${PAIR_HDR}.$(b64r 48).${SIG}"
VPAIR="Bearer eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLXZpc2EtcGFpcitqd3QifQ.$(b64r 48).${SIG}"   # hq-visa-pair+jwt (D11 C-V2)
# Shape of a `basic`-provider token: urlsafe base64 of JSON+HMAC, no dots.
BASIC_SHAPED="Bearer $(printf '{"sub":"x","kind":"access","exp":9999999999}' | base64 -w0 | tr '+/' '-_')$(b64r 32)"
WRONG_ALG="Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6ImhxLWRldmljZStqd3QifQ.$(b64r 48).${SIG}"
TICKET="$(b64r 32)"; TICKET="${TICKET:0:43}"
# v1.1: decision ids are "dec_" + 22 base64url chars (connector decisions.py:35,177).
DEC="$(b64r 16)"; DEC="dec_${DEC:0:22}"
# v1.2: brief ids are "brf_" + 22 base64url chars (connector briefs.py:123).
BRF="$(b64r 16)"; BRF="brf_${BRF:0:22}"
HQ="$BASE/api/plugins/hq"
J=(-H 'Content-Type: application/json')

pass=0; fail=0
hh=(); [ -n "$HOSTHDR" ] && hh=(-H "Host: $HOSTHDR")

row() { # row <expect> <label> <curl args...>
  local expect="$1" label="$2"; shift 2
  local got
  got="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 15 "${hh[@]}" "$@")"
  if [ "$got" = "$expect" ]; then pass=$((pass+1)); printf 'PASS  %-3s  %s\n' "$got" "$label"
  else fail=$((fail+1)); printf 'FAIL  got %-3s want %-3s  %s\n' "$got" "$expect" "$label"; fi
}
ws() { # ws <expect> <label> <path> [subprotocol]
  local expect="$1" label="$2" path="$3" proto="${4:-}"
  # --http1.1: a WS upgrade is an HTTP/1.1 mechanism. Over TLS curl negotiates h2 by ALPN, and
  # Caddy cannot upgrade an h2 stream, so without the pin every routed WS row reads 404.
  local args=(--http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13"
              -H "Sec-WebSocket-Key: $(head -c 16 /dev/urandom | base64 -w0)")
  [ -n "$proto" ] && args+=(-H "Sec-WebSocket-Protocol: $proto")
  row "$expect" "WS  $label" "${args[@]}" "$BASE$path"
}

echo "== A. Must be UNREACHABLE on this hostname (edge 404), even with a device-shaped bearer"
for p in / /index.html /login /login?next=/ /assets/index.js /favicon.ico /sessions /chat /config \
         /api/status /api/health /api/config /api/config/defaults /api/env /api/sessions \
         /api/auth/me /api/auth/providers /api/audio/voice-config /api/audio/voice-live/status \
         /api/profiles /api/profiles/sessions/sidebar /api/model/info /api/dashboard/plugins \
         /api/plugins/hq/admin/pairings /api/plugins/kanban/config /api/plugins/kanban/diagnostics \
         /api/plugins/kanban/tasks/t_00000000/attachments /api/plugins/kanban/runs/1/inspect \
         /dashboard-plugins/hq/index.js /api/cron/fire; do
  row $BLOCKED "GET  $p" -H "Authorization: $DEV" "$BASE$p"
done
row $BLOCKED "POST /auth/password-login (basic provider)" -X POST -H 'Content-Type: application/json' \
    --data '{"provider":"basic","username":"x","password":"y"}' "$BASE/auth/password-login"
row $BLOCKED "POST /auth/password-login (hq-device provider)" -X POST -H 'Content-Type: application/json' \
    --data '{"provider":"hq-device","username":"pair:x","password":"y"}' "$BASE/auth/password-login"
row $BLOCKED "GET  /auth/login?provider=basic" "$BASE/auth/login?provider=basic"
row $BLOCKED "GET  /auth/native/authorize" "$BASE/auth/native/authorize"
row $BLOCKED "POST /auth/native/token" -X POST -H "Authorization: $DEV" "$BASE/auth/native/token"
row $BLOCKED "POST /auth/native/refresh" -X POST "$BASE/auth/native/refresh"
row $BLOCKED "POST /api/plugins/kanban/tasks (create)" -X POST -H "Authorization: $DEV" "$BASE/api/plugins/kanban/tasks"
row $BLOCKED "POST /api/plugins/kanban/tasks/t_1/reassign" -X POST -H "Authorization: $DEV" "$BASE/api/plugins/kanban/tasks/t_1/reassign"
row $BLOCKED "POST /api/plugins/kanban/dispatch" -X POST -H "Authorization: $DEV" "$BASE/api/plugins/kanban/dispatch"
row $BLOCKED "DELETE /api/plugins/kanban/tasks/t_1" -X DELETE -H "Authorization: $DEV" "$BASE/api/plugins/kanban/tasks/t_1"
row $BLOCKED "PATCH /api/plugins/kanban/profiles/x" -X PATCH -H "Authorization: $DEV" "$BASE/api/plugins/kanban/profiles/x"
row $BLOCKED "POST /api/profiles/sessions/pull-requests" -X POST -H "Authorization: $DEV" "$BASE/api/profiles/sessions/pull-requests"
row $BLOCKED "POST /api/plugins/hq/pairings (create pairing)" -X POST -H "Authorization: $DEV" "$BASE/api/plugins/hq/pairings"
row $BLOCKED "PUT  /api/config" -X PUT -H "Authorization: $DEV" "$BASE/api/config"
row $BLOCKED "POST /api/audio/voice-live/session" -X POST -H "Authorization: $DEV" "$BASE/api/audio/voice-live/session"
row $BLOCKED "POST /api/audio/stt-lease" -X POST -H "Authorization: $DEV" "$BASE/api/audio/stt-lease"
ws  $BLOCKED "/api/pty (ticket subprotocol)" /api/pty "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  $BLOCKED "/api/console" /api/console "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  $BLOCKED "/api/events" /api/events
ws  $BLOCKED "/api/pub" /api/pub

echo "== B. Allowed paths WITHOUT the right credential shape (edge 404)"
row $BLOCKED "GET  hq/capabilities, no Authorization" "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "GET  hq/capabilities, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "GET  hq/capabilities, HS256 header" -H "Authorization: $WRONG_ALG" "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "GET  hq/capabilities, Basic auth" -u x:y "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "GET  hq/capabilities, cookie only" -H "Cookie: hermes_session=x" "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "GET  hq/capabilities, pair token" -H "Authorization: $PAIR" "$BASE/api/plugins/hq/capabilities"
row $BLOCKED "POST hq/pair/redeem, device token" -X POST -H "Authorization: $DEV" "$BASE/api/plugins/hq/pair/redeem"
row $BLOCKED "POST hq/pair/redeem, no token" -X POST "$BASE/api/plugins/hq/pair/redeem"
row $BLOCKED "POST /api/auth/ws-ticket, no token" -X POST "$BASE/api/auth/ws-ticket"
ws  $BLOCKED "/api/ws, no ticket" /api/ws
ws  $BLOCKED "/api/ws, ?ticket= in URL (SR-9)" "/api/ws?ticket=$TICKET" "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
row $BLOCKED "GET  /api/ws without Upgrade" "$BASE/api/ws"
# v1.1 push/decision routes without a device-shaped bearer
row $BLOCKED "GET  hq/push/registration, no Authorization" "$HQ/push/registration"
row $BLOCKED "GET  hq/decisions, no Authorization" "$HQ/decisions"
row $BLOCKED "GET  hq/decisions/<id>, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$HQ/decisions/$DEC"
row $BLOCKED "POST hq/push/registration, no Authorization" -X POST "${J[@]}" --data '{}' "$HQ/push/registration"
row $BLOCKED "POST hq/push/registration, pair token" -X POST -H "Authorization: $PAIR" "${J[@]}" --data '{}' "$HQ/push/registration"
row $BLOCKED "POST hq/decisions, no Authorization" -X POST "${J[@]}" --data '{}' "$HQ/decisions"
row $BLOCKED "POST hq/decisions, HS256 header" -X POST -H "Authorization: $WRONG_ALG" "${J[@]}" --data '{}' "$HQ/decisions"
row $BLOCKED "POST hq/decisions/<id>/delivery, no Authorization" -X POST "${J[@]}" --data '{}' "$HQ/decisions/$DEC/delivery"
row $BLOCKED "POST hq/decisions/<id>/delivery, Basic auth" -X POST -u x:y "${J[@]}" --data '{}' "$HQ/decisions/$DEC/delivery"
row $BLOCKED "DELETE hq/push/registration, no Authorization" -X DELETE "$HQ/push/registration"
row $BLOCKED "DELETE hq/push/registration, cookie only" -X DELETE -H "Cookie: hermes_session=x" "$HQ/push/registration"

echo "== C. Credentials in the URL are refused outright (400)"
row 400 "GET  /api/plugins/kanban/board?token=x" -H "Authorization: $DEV" "$BASE/api/plugins/kanban/board?token=x"
ws  400 "/api/ws?internal=x" "/api/ws?internal=x" "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  400 "/api/plugins/kanban/events?token=x" "/api/plugins/kanban/events?token=x"
row 400 "DELETE hq/push/registration?token=x" -X DELETE -H "Authorization: $DEV" "$HQ/push/registration?token=x"

echo "== D. Routed: the edge forwards, the backend rejects the fake credential"
row $ROUTED "POST /api/plugins/hq/pair/redeem (pair-shaped)" -X POST -H "Authorization: $PAIR" -H 'Content-Type: application/json' --data '{}' "$BASE/api/plugins/hq/pair/redeem"
for p in /api/plugins/hq/capabilities /api/plugins/hq/devices /api/plugins/hq/inbox /api/plugins/hq/events/e_1 \
         /api/profiles/sessions "/api/profiles/sessions?profile=all&limit=20" /api/plugins/kanban/board \
         "/api/plugins/kanban/board?board=muchiround" /api/plugins/kanban/boards /api/plugins/kanban/tasks/t_00000000 \
         /api/plugins/kanban/tasks/t_00000000/log /api/plugins/kanban/runs/1; do
  row $ROUTED "GET  $p" -H "Authorization: $DEV" "$BASE$p"
done
row $ROUTED "GET  capabilities + Cookie/Origin/X-Forwarded-Prefix (edge strips them)" -H "Authorization: $DEV" \
    -H "Cookie: hermes_session=x" -H "Origin: https://evil.example" -H "X-Forwarded-Prefix: /evil" "$BASE/api/plugins/hq/capabilities"
row $ROUTED "POST /api/auth/ws-ticket" -X POST -H "Authorization: $DEV" "$BASE/api/auth/ws-ticket"
row $ROUTED "POST /api/audio/speak" -X POST -H "Authorization: $DEV" -H 'Content-Type: application/json' --data '{"text":"hi"}' "$BASE/api/audio/speak"
row $ROUTED "POST /api/audio/transcribe" -X POST -H "Authorization: $DEV" -H 'Content-Type: application/json' --data '{}' "$BASE/api/audio/transcribe"
row $ROUTED "POST /api/plugins/kanban/tasks/t_1/comments" -X POST -H "Authorization: $DEV" -H 'Content-Type: application/json' --data '{"body":"x"}' "$BASE/api/plugins/kanban/tasks/t_1/comments"
row $ROUTED "PATCH /api/plugins/kanban/tasks/t_1" -X PATCH -H "Authorization: $DEV" -H 'Content-Type: application/json' --data '{}' "$BASE/api/plugins/kanban/tasks/t_1"
row $ROUTED "DELETE /api/plugins/hq/devices/d_1" -X DELETE -H "Authorization: $DEV" "$BASE/api/plugins/hq/devices/d_1"
ws  $WS_ROUTED "/api/ws (subprotocol ticket)" /api/ws "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  $WS_ROUTED "/api/audio/transcribe-stream" /api/audio/transcribe-stream "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  $WS_ROUTED "/api/audio/speak-stream" /api/audio/speak-stream "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
ws  $WS_ROUTED "/api/plugins/kanban/events" /api/plugins/kanban/events "hermes-gateway-v1, hermes-gateway-ticket.$TICKET"
# v1.1 push registration + decision log
for p in /push/registration /decisions "/decisions?profile=anton&kind=approval&limit=20" "/decisions/$DEC"; do
  row $ROUTED "GET  hq$p" -H "Authorization: $DEV" "$HQ$p"
done
row $ROUTED "POST hq/push/registration" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{"platform":"fcm","token":"x"}' "$HQ/push/registration"
row $ROUTED "POST hq/decisions" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{"client_ref":"x"}' "$HQ/decisions"
row $ROUTED "POST hq/decisions/<id>/delivery" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{"result":"ok"}' "$HQ/decisions/$DEC/delivery"
row $ROUTED "DELETE hq/push/registration" -X DELETE -H "Authorization: $DEV" "$HQ/push/registration"

echo "== E. Body limits (413)"
row 413 "POST ws-ticket with 300 KB body" -X POST -H "Authorization: $DEV" --data-binary @<(head -c 307200 /dev/zero) "$BASE/api/auth/ws-ticket"
row 413 "POST pair/redeem with 20 KB body" -X POST -H "Authorization: $PAIR" --data-binary @<(head -c 20480 /dev/zero) "$BASE/api/plugins/hq/pair/redeem"
# v1.1 caps: registration 8KB, decisions 192KB, delivery 4KB, GET/DELETE 1KB. Each cap gets
# an over-cap row (413) and an under-cap row (routed), so a cap that is too tight also fails.
row 413 "POST hq/push/registration with 9 KB body" -X POST -H "Authorization: $DEV" "${J[@]}" --data-binary @<(head -c 9216 /dev/zero) "$HQ/push/registration"
row $ROUTED "POST hq/push/registration with 7 KB body (under cap)" -X POST -H "Authorization: $DEV" "${J[@]}" --data-binary @<(head -c 7168 /dev/zero) "$HQ/push/registration"
row 413 "POST hq/decisions with 200 KB body" -X POST -H "Authorization: $DEV" "${J[@]}" --data-binary @<(head -c 204800 /dev/zero) "$HQ/decisions"
row $ROUTED "POST hq/decisions with 130 KB body (under cap)" -X POST -H "Authorization: $DEV" "${J[@]}" --data-binary @<(head -c 133120 /dev/zero) "$HQ/decisions"
row 413 "POST hq/decisions/<id>/delivery with 5 KB body" -X POST -H "Authorization: $DEV" "${J[@]}" --data-binary @<(head -c 5120 /dev/zero) "$HQ/decisions/$DEC/delivery"
row 413 "GET  hq/push/registration with 2 KB body" -X GET -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$HQ/push/registration"
row 413 "DELETE hq/push/registration with 2 KB body" -X DELETE -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$HQ/push/registration"

echo "== F. Response headers on a routed request"
H="$(curl -sk -D - -o /dev/null --max-time 15 "${hh[@]}" -H "Authorization: $DEV" "$BASE/api/plugins/hq/capabilities")"
chk() { if printf '%s' "$H" | grep -qi "$2"; then [ "$1" = has ] && { pass=$((pass+1)); echo "PASS  header $1 $2"; } || { fail=$((fail+1)); echo "FAIL  header $1 $2"; }
        else [ "$1" = lacks ] && { pass=$((pass+1)); echo "PASS  header $1 $2"; } || { fail=$((fail+1)); echo "FAIL  header $1 $2"; }; fi; }
chk has  '^strict-transport-security: max-age=31536000'
chk has  '^x-content-type-options: nosniff'
chk has  '^cache-control: no-store'
chk has  '^referrer-policy: no-referrer'
chk lacks '^set-cookie:'
chk lacks '^server:'

echo "== G. v1.1 push/decision routes: wrong method or wrong id shape (edge 404), device-shaped bearer"
row $BLOCKED "PUT  hq/push/registration" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/push/registration"
row $BLOCKED "PATCH hq/push/registration" -X PATCH -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/push/registration"
row $BLOCKED "DELETE hq/decisions" -X DELETE -H "Authorization: $DEV" "$HQ/decisions"
row $BLOCKED "DELETE hq/decisions/<id> (log is append-only)" -X DELETE -H "Authorization: $DEV" "$HQ/decisions/$DEC"
row $BLOCKED "PATCH hq/decisions/<id>" -X PATCH -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/$DEC"
row $BLOCKED "PUT  hq/decisions/<id>" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/$DEC"
row $BLOCKED "POST hq/decisions/<id> (no /delivery)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/$DEC"
row $BLOCKED "GET  hq/decisions/<id>/delivery" -H "Authorization: $DEV" "$HQ/decisions/$DEC/delivery"
row $BLOCKED "DELETE hq/decisions/<id>/delivery" -X DELETE -H "Authorization: $DEV" "$HQ/decisions/$DEC/delivery"
row $BLOCKED "HEAD hq/push/registration" -I -H "Authorization: $DEV" "$HQ/push/registration"
row $BLOCKED "GET  hq/decisions/<21-char id>" -H "Authorization: $DEV" "$HQ/decisions/${DEC:0:25}"
row $BLOCKED "GET  hq/decisions/<23-char id>" -H "Authorization: $DEV" "$HQ/decisions/${DEC}A"
row $BLOCKED "GET  hq/decisions/<id without dec_ prefix>" -H "Authorization: $DEV" "$HQ/decisions/${DEC#dec_}"
row $BLOCKED "GET  hq/decisions/<wrong prefix ev_>" -H "Authorization: $DEV" "$HQ/decisions/ev_${DEC#dec_}"
row $BLOCKED "GET  hq/decisions/<id with a dot>" -H "Authorization: $DEV" "$HQ/decisions/${DEC:0:25}."
row $BLOCKED "GET  hq/decisions/<id with %2F>" -H "Authorization: $DEV" "$HQ/decisions/${DEC:0:24}%2Fa"
row $BLOCKED "POST hq/decisions/<21-char id>/delivery" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/${DEC:0:25}/delivery"
row $BLOCKED "POST hq/decisions/<id>/delivery/ (trailing slash)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/$DEC/delivery/"
row $BLOCKED "POST hq/decisions/delivery (no id)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/delivery"
row $BLOCKED "POST hq/decisions/ (trailing slash)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/decisions/"
row $BLOCKED "GET  hq/push/registration/ (trailing slash)" -H "Authorization: $DEV" "$HQ/push/registration/"
row $BLOCKED "GET  hq/push" -H "Authorization: $DEV" "$HQ/push"
row $BLOCKED "GET  hq/push/registration/x" -H "Authorization: $DEV" "$HQ/push/registration/x"
row $BLOCKED "GET  hq/decisions/<id>/../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$HQ/decisions/$DEC/../../admin/pairings"
row $BLOCKED "POST hq/push/registration/../../pairings (path-as-is)" --path-as-is -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/push/registration/../../pairings"

echo "== H. v1.2 briefs feed (A8): read-only GETs"
row $BLOCKED "GET  hq/briefs, no Authorization" "$HQ/briefs"
row $BLOCKED "GET  hq/briefs/<id>, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$HQ/briefs/$BRF"
row $BLOCKED "GET  hq/briefs, pair token" -H "Authorization: $PAIR" "$HQ/briefs"
row $BLOCKED "GET  hq/briefs, cookie only" -H "Cookie: hermes_session=x" "$HQ/briefs"
row 400 "GET  hq/briefs?token=x" -H "Authorization: $DEV" "$HQ/briefs?token=x"
for p in /briefs "/briefs?limit=5" "/briefs/$BRF"; do
  row $ROUTED "GET  hq$p" -H "Authorization: $DEV" "$HQ$p"
done
row 413 "GET  hq/briefs with 2 KB body" -X GET -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$HQ/briefs"
row $BLOCKED "POST hq/briefs (no phone publish)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/briefs"
row $BLOCKED "PUT  hq/briefs/<id>" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/briefs/$BRF"
row $BLOCKED "PATCH hq/briefs/<id>" -X PATCH -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/briefs/$BRF"
row $BLOCKED "DELETE hq/briefs/<id>" -X DELETE -H "Authorization: $DEV" "$HQ/briefs/$BRF"
row $BLOCKED "HEAD hq/briefs" -I -H "Authorization: $DEV" "$HQ/briefs"
row $BLOCKED "GET  hq/briefs/<21-char id>" -H "Authorization: $DEV" "$HQ/briefs/${BRF:0:25}"
row $BLOCKED "GET  hq/briefs/<23-char id>" -H "Authorization: $DEV" "$HQ/briefs/${BRF}A"
row $BLOCKED "GET  hq/briefs/<id without brf_ prefix>" -H "Authorization: $DEV" "$HQ/briefs/${BRF#brf_}"
row $BLOCKED "GET  hq/briefs/<id with %2F>" -H "Authorization: $DEV" "$HQ/briefs/${BRF:0:24}%2Fa"
row $BLOCKED "GET  hq/briefs/ (trailing slash)" -H "Authorization: $DEV" "$HQ/briefs/"
row $BLOCKED "GET  hq/briefs/<id>/ (trailing slash)" -H "Authorization: $DEV" "$HQ/briefs/$BRF/"
row $BLOCKED "GET  hq/briefs/<id>/../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$HQ/briefs/$BRF/../../admin/pairings"

echo "== I. v1.3 Ops PR + Deploy reads (A8 / C3): four read-only GETs"
I="$HQ/integrations"
O100="a$(printf 'b%.0s' $(seq 1 99))"     # 100-char owner/name (OWNER_RE max)
A64="a$(printf 'c%.0s' $(seq 1 63))"      # 64-char app name (APP_NAME_RE max)
row $BLOCKED "GET  integrations/github/prs, no Authorization" "$I/github/prs"
row $BLOCKED "GET  integrations/github/prs, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$I/github/prs"
row $BLOCKED "GET  integrations/github/prs/<o>/<n>/<#>, pair token" -H "Authorization: $PAIR" "$I/github/prs/example-org/hq/20"
row $BLOCKED "GET  integrations/deploy/apps, cookie only" -H "Cookie: hermes_session=x" "$I/deploy/apps"
row $BLOCKED "GET  integrations/deploy/apps/<app>, HS256 header" -H "Authorization: $WRONG_ALG" "$I/deploy/apps/zim-platform"
row 400 "GET  integrations/github/prs?token=x" -H "Authorization: $DEV" "$I/github/prs?token=x"
for p in /github/prs "/github/prs?repo=example-org/hq" /github/prs/example-org/hq/20 /github/prs/example-org/hq/9999999 \
         /github/prs/muchiround/zim-platform/1 /github/prs/a/b.c_d-e/7 "/github/prs/$O100/$O100/1" \
         /deploy/apps /deploy/apps/zim-platform /deploy/apps/a.b_c-1 "/deploy/apps/$A64"; do
  row $ROUTED "GET  integrations$p" -H "Authorization: $DEV" "$I$p"
done
row 413 "GET  integrations/deploy/apps with 2 KB body" -X GET -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$I/deploy/apps"
# wrong PR number shape
row $BLOCKED "GET  github/prs/<o>/<n>/020 (leading zero)" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/020"
row $BLOCKED "GET  github/prs/<o>/<n>/0" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/0"
row $BLOCKED "GET  github/prs/<o>/<n>/12345678 (8 digits)" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/12345678"
row $BLOCKED "GET  github/prs/<o>/<n>/-1" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/-1"
row $BLOCKED "GET  github/prs/<o>/<n>/20a" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/20a"
# wrong owner/name shape
row $BLOCKED "GET  github/prs/<o>/.github/1 (name starts with .)" -H "Authorization: $DEV" "$I/github/prs/example-org/.github/1"
row $BLOCKED "GET  github/prs/_x/hq/1 (owner starts with _)" -H "Authorization: $DEV" "$I/github/prs/_x/hq/1"
row $BLOCKED "GET  github/prs/<101-char owner>/hq/1" -H "Authorization: $DEV" "$I/github/prs/${O100}b/hq/1"
row $BLOCKED "GET  github/prs/<o>/<n> (no number)" -H "Authorization: $DEV" "$I/github/prs/example-org/hq"
row $BLOCKED "GET  github/prs/<o> (owner only)" -H "Authorization: $DEV" "$I/github/prs/example-org"
row $BLOCKED "GET  github/prs/<o>%2F<n>/x/1 (%2F)" -H "Authorization: $DEV" "$I/github/prs/example-org%2Fhq/x/1"
row $BLOCKED "GET  github/prs/<o>/h%20q/1 (encoded space)" -H "Authorization: $DEV" "$I/github/prs/example-org/h%20q/1"
row $BLOCKED "GET  github/prs/<o>/<n>/<#>/files" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/20/files"
row $BLOCKED "GET  github/prs/ (trailing slash)" -H "Authorization: $DEV" "$I/github/prs/"
row $BLOCKED "GET  github/prs/<o>/<n>/<#>/ (trailing slash)" -H "Authorization: $DEV" "$I/github/prs/example-org/hq/20/"
row $BLOCKED "GET  github/prs/<o>/../20 (path-as-is)" --path-as-is -H "Authorization: $DEV" "$I/github/prs/example-org/../20"
row $BLOCKED "GET  github/prs/<o>/<n>/1/../../../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$I/github/prs/example-org/hq/1/../../../../admin/pairings"
# wrong app shape
row $BLOCKED "GET  deploy/apps/Zim (uppercase)" -H "Authorization: $DEV" "$I/deploy/apps/Zim"
row $BLOCKED "GET  deploy/apps/-zim (leading dash)" -H "Authorization: $DEV" "$I/deploy/apps/-zim"
row $BLOCKED "GET  deploy/apps/<65-char app>" -H "Authorization: $DEV" "$I/deploy/apps/${A64}c"
row $BLOCKED "GET  deploy/apps/ (trailing slash)" -H "Authorization: $DEV" "$I/deploy/apps/"
row $BLOCKED "GET  deploy/apps/<app>/deploy" -H "Authorization: $DEV" "$I/deploy/apps/zim-platform/deploy"
row $BLOCKED "GET  deploy/apps/<app>/../../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$I/deploy/apps/zim-platform/../../../admin/pairings"
# read-only: every write and every other method refused at the edge (R6)
row $BLOCKED "POST deploy/apps/<app> (no deploy from the phone)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$I/deploy/apps/zim-platform"
row $BLOCKED "POST deploy/apps/<app>/deploy" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$I/deploy/apps/zim-platform/deploy"
row $BLOCKED "POST github/prs/<o>/<n>/<#>/merge" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$I/github/prs/example-org/hq/20/merge"
row $BLOCKED "PUT  github/prs/<o>/<n>/<#>" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$I/github/prs/example-org/hq/20"
row $BLOCKED "PATCH deploy/apps/<app>" -X PATCH -H "Authorization: $DEV" "${J[@]}" --data '{}' "$I/deploy/apps/zim-platform"
row $BLOCKED "DELETE deploy/apps/<app>" -X DELETE -H "Authorization: $DEV" "$I/deploy/apps/zim-platform"
row $BLOCKED "HEAD github/prs" -I -H "Authorization: $DEV" "$I/github/prs"
# routes not in this review stay default-deny
row $BLOCKED "GET  hq/integrations (summary, not proposed)" -H "Authorization: $DEV" "$I"
row $BLOCKED "GET  hq/integrations/github" -H "Authorization: $DEV" "$I/github"
row $BLOCKED "GET  hq/integrations/deploy" -H "Authorization: $DEV" "$I/deploy"
row $BLOCKED "GET  hq/asks" -H "Authorization: $DEV" "$HQ/asks"
row $BLOCKED "GET  hq/asks/<id>" -H "Authorization: $DEV" "$HQ/asks/ask_$(b64r 12 | cut -c1-16)"
row $BLOCKED "POST hq/asks/<id>/answer" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/asks/ask_$(b64r 12 | cut -c1-16)/answer"


echo "== J. v1.4 agent media (M1): connector manifest + content by opaque id; dashboard file routes stay closed"
# Media ids are "med_" + 22 base64url chars (design SR-M-3). Session ids as in Hermes state.db.
MED="$(b64r 16)"; MED="med_${MED:0:22}"
SID="20261101_121434_9331e2"
S129="s$(printf 'x%.0s' $(seq 1 128))"   # 129-char session id (one over the cap)
# R-MEDIA-1: every dashboard route that takes a PATH stays unreachable, even with a device-shaped bearer.
for p in "/api/media?path=/home/user/.hermes/cache/images/x.png" /api/media "/api/media/proxy?url=https://fal.media/x.png" \
         "/api/files?path=/" "/api/files/read?path=/etc/passwd" "/api/files/download?path=/etc/passwd" \
         "/api/files/stream?path=/home/user/x.mp4" "/api/fs/list?path=/" "/api/fs/read-text?path=/etc/passwd" \
         "/api/fs/read-data-url?path=/etc/passwd" "/api/fs/download?path=/etc/passwd" /api/chat/image-upload; do
  row $BLOCKED "GET  $p" -H "Authorization: $DEV" "$BASE$p"
done
row $BLOCKED "HEAD /api/files/stream?path=/x.mp4" -I -H "Authorization: $DEV" "$BASE/api/files/stream?path=/x.mp4"
row $BLOCKED "POST /api/files/upload" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$BASE/api/files/upload"
row $BLOCKED "POST /api/fs/write-text" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$BASE/api/fs/write-text"
# wrong credential shape on the new routes
row $BLOCKED "GET  hq/sessions/<sid>/media, no Authorization" "$HQ/sessions/$SID/media"
row $BLOCKED "GET  hq/sessions/<sid>/media, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$HQ/sessions/$SID/media"
row $BLOCKED "GET  hq/media/<id>, pair token" -H "Authorization: $PAIR" "$HQ/media/$MED"
row $BLOCKED "GET  hq/media/<id>, cookie only" -H "Cookie: hermes_session=x" "$HQ/media/$MED"
row $BLOCKED "GET  hq/media/<id>, HS256 header" -H "Authorization: $WRONG_ALG" "$HQ/media/$MED"
row $BLOCKED "GET  hq/media/<id>, Basic auth" -u x:y "$HQ/media/$MED"
row 400 "GET  hq/media/<id>?token=x" -H "Authorization: $DEV" "$HQ/media/$MED?token=x"
# routed (the backend rejects the fake credential)
row $ROUTED "GET  hq/sessions/<sid>/media" -H "Authorization: $DEV" "$HQ/sessions/$SID/media"
row $ROUTED "GET  hq/sessions/<sid>/media?profile=anton" -H "Authorization: $DEV" "$HQ/sessions/$SID/media?profile=anton"
row $ROUTED "GET  hq/sessions/<128-char sid>/media" -H "Authorization: $DEV" "$HQ/sessions/${S129:1}/media"
row $ROUTED "GET  hq/media/<id>" -H "Authorization: $DEV" "$HQ/media/$MED"
row $ROUTED "GET  hq/media/<id> with Range: bytes=0-1048575" -H "Authorization: $DEV" -H "Range: bytes=0-1048575" "$HQ/media/$MED"
row $ROUTED "GET  hq/media/<id> with Range + If-Range" -H "Authorization: $DEV" -H "Range: bytes=100-" -H 'If-Range: "e1"' "$HQ/media/$MED"
row 413 "GET  hq/media/<id> with 2 KB body" -X GET -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$HQ/media/$MED"
# a path in the query never reaches the connector (defence in depth for R-MEDIA-1)
row $BLOCKED "GET  hq/media/<id>?path=/etc/passwd" -H "Authorization: $DEV" "$HQ/media/$MED?path=/etc/passwd"
row $BLOCKED "GET  hq/sessions/<sid>/media?path=/" -H "Authorization: $DEV" "$HQ/sessions/$SID/media?path=/"
row $BLOCKED "GET  hq/media/<id>?url=https://evil.example/x" -H "Authorization: $DEV" "$HQ/media/$MED?url=https://evil.example/x"
row $BLOCKED "GET  hq/media/<id>?file=x" -H "Authorization: $DEV" "$HQ/media/$MED?file=x"
# wrong id / session shape
row $BLOCKED "GET  hq/media/med_<21>" -H "Authorization: $DEV" "$HQ/media/${MED:0:25}"
row $BLOCKED "GET  hq/media/med_<23>" -H "Authorization: $DEV" "$HQ/media/${MED}A"
row $BLOCKED "GET  hq/media/<22 chars, no med_ prefix>" -H "Authorization: $DEV" "$HQ/media/${MED:4}"
row $BLOCKED "GET  hq/media/dec_<22> (other id family)" -H "Authorization: $DEV" "$HQ/media/$DEC"
row $BLOCKED "GET  hq/media/<id>/thumb (no thumbnails in M1)" -H "Authorization: $DEV" "$HQ/media/$MED/thumb"
row $BLOCKED "GET  hq/media/<id>/ (trailing slash)" -H "Authorization: $DEV" "$HQ/media/$MED/"
row $BLOCKED "GET  hq/media (list)" -H "Authorization: $DEV" "$HQ/media"
row $BLOCKED "GET  hq/media/%2Fetc%2Fpasswd" -H "Authorization: $DEV" "$HQ/media/%2Fetc%2Fpasswd"
row $BLOCKED "GET  hq/media/..%2F..%2Fetc%2Fpasswd" -H "Authorization: $DEV" "$HQ/media/..%2F..%2Fetc%2Fpasswd"
row $BLOCKED "GET  hq/media/<id>/../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$HQ/media/$MED/../../admin/pairings"
row $BLOCKED "GET  hq/sessions/<129-char sid>/media" -H "Authorization: $DEV" "$HQ/sessions/$S129/media"
row $BLOCKED "GET  hq/sessions/a.b/media (dot in sid)" -H "Authorization: $DEV" "$HQ/sessions/a.b/media"
row $BLOCKED "GET  hq/sessions/../media (path-as-is)" --path-as-is -H "Authorization: $DEV" "$HQ/sessions/../media"
row $BLOCKED "GET  hq/sessions//media (empty sid)" --path-as-is -H "Authorization: $DEV" "$HQ/sessions//media"
row $BLOCKED "GET  hq/sessions/<sid>/media/<id> (nested)" -H "Authorization: $DEV" "$HQ/sessions/$SID/media/$MED"
row $BLOCKED "GET  hq/sessions/<sid> (no /media)" -H "Authorization: $DEV" "$HQ/sessions/$SID"
row $BLOCKED "GET  hq/sessions (list)" -H "Authorization: $DEV" "$HQ/sessions"
# read-only: every other method refused at the edge
row $BLOCKED "HEAD hq/media/<id>" -I -H "Authorization: $DEV" "$HQ/media/$MED"
row $BLOCKED "POST hq/media/<id>" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/media/$MED"
row $BLOCKED "POST hq/media/<id>/ticket (no ticket scheme in M1)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/media/$MED/ticket"
row $BLOCKED "PUT  hq/media/<id>" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/media/$MED"
row $BLOCKED "DELETE hq/media/<id>" -X DELETE -H "Authorization: $DEV" "$HQ/media/$MED"
row $BLOCKED "POST hq/sessions/<sid>/media" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$HQ/sessions/$SID/media"
# response headers on a routed media request (the edge adds them whatever the upstream sends)
H="$(curl -sk -D - -o /dev/null --max-time 15 "${hh[@]}" -H "Authorization: $DEV" -H "Range: bytes=0-15" "$HQ/media/$MED")"
chk has  '^x-content-type-options: nosniff'
chk has  '^cache-control: no-store'
chk has  "^content-security-policy: default-src 'none'"
chk lacks '^set-cookie:'
chk lacks '^server:'

echo "== K. v1.5/v1.7 HQ Projects (D9, spec Part C, AC-P11): six connector routes + D9b GET folders; file routes stay closed"
P="$HQ/projects"
AD=(-H "Authorization: $DEV")
# Project ids are "prj_" + 22 base64url chars (spec C.3, HQ-RS-14). PRJ2 uses only - and _.
PRJ="$(b64r 16)"; PRJ="prj_${PRJ:0:22}"
PRJ2="prj_$(printf -- '-_%.0s' $(seq 1 11))"   # 22 chars of - and _
CUR="$(b64r 192)"; CUR="${CUR:0:256}"   # a 256-char opaque cursor (HQ-RS-14 maximum)
NEW='{"client_ref":"abcdefghijklmnop","name":"HQ","emoji":"📱","color":"blue"}'
MEM="{\"kind\":\"session\",\"profile\":\"linus\",\"member_id\":\"20261101_121434_9331e2\",\"project_id\":\"$PRJ\"}"
# wrong credential shape on the new routes (edge 404)
row $BLOCKED "GET  hq/projects, no Authorization" "$P"
row $BLOCKED "GET  hq/projects, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$P"
row $BLOCKED "GET  hq/projects/<id>/chats, pair token" -H "Authorization: $PAIR" "$P/$PRJ/chats"
row $BLOCKED "POST hq/projects, cookie only" -X POST -H "Cookie: hermes_session=x" "${J[@]}" --data "$NEW" "$P"
row $BLOCKED "POST hq/projects/membership, HS256 header" -X POST -H "Authorization: $WRONG_ALG" "${J[@]}" --data "$MEM" "$P/membership"
row $BLOCKED "PATCH hq/projects/<id>, pair token" -X PATCH -H "Authorization: $PAIR" "${J[@]}" --data '{"if_rev":1}' "$P/$PRJ"
row $BLOCKED "PATCH hq/projects/<id>, Basic auth" -X PATCH -u x:y "${J[@]}" --data '{"if_rev":1}' "$P/$PRJ"
row $BLOCKED "DELETE hq/projects/<id>, no Authorization" -X DELETE "$P/$PRJ"
row 400 "GET  hq/projects?token=x" "${AD[@]}" "$P?token=x"
row 400 "POST hq/projects?internal=x" -X POST "${AD[@]}" "${J[@]}" --data "$NEW" "$P?internal=x"
# routed (the backend rejects the fake credential)
row $ROUTED "GET  hq/projects" "${AD[@]}" "$P"
row $ROUTED "GET  hq/projects?include_archived=1" "${AD[@]}" "$P?include_archived=1"
row $ROUTED "GET  hq/projects/<id>/chats" "${AD[@]}" "$P/$PRJ/chats"
row $ROUTED "GET  hq/projects/<id>/chats?limit=200&before=<256>&include_archived=0" "${AD[@]}" "$P/$PRJ/chats?limit=200&before=$CUR&include_archived=0"
row $ROUTED "GET  hq/projects/<id of - and _>/chats" "${AD[@]}" "$P/$PRJ2/chats"
row $ROUTED "POST hq/projects" -X POST "${AD[@]}" "${J[@]}" --data "$NEW" "$P"
row $ROUTED "POST hq/projects/membership" -X POST "${AD[@]}" "${J[@]}" --data "$MEM" "$P/membership"
row $ROUTED "POST hq/projects/membership (remove: project_id null)" -X POST "${AD[@]}" "${J[@]}" --data '{"kind":"session","profile":"linus","member_id":"x","project_id":null}' "$P/membership"
row $ROUTED "PATCH hq/projects/<id>" -X PATCH "${AD[@]}" "${J[@]}" --data '{"if_rev":1,"archived":true}' "$P/$PRJ"
row $ROUTED "DELETE hq/projects/<id>" -X DELETE "${AD[@]}" "$P/$PRJ"
row $ROUTED "DELETE hq/projects/<id of - and _>" -X DELETE "${AD[@]}" "$P/$PRJ2"
# body caps (C.7): GET/DELETE 1KB, POST/PATCH 4KB. Over-cap 413, under-cap routed.
row 413 "GET  hq/projects with 2 KB body" -X GET "${AD[@]}" --data-binary @<(head -c 2048 /dev/zero) "$P"
row 413 "GET  hq/projects/<id>/chats with 2 KB body" -X GET "${AD[@]}" --data-binary @<(head -c 2048 /dev/zero) "$P/$PRJ/chats"
row 413 "POST hq/projects with 5 KB body" -X POST "${AD[@]}" "${J[@]}" --data-binary @<(head -c 5120 /dev/zero) "$P"
row $ROUTED "POST hq/projects with 3 KB body (under cap)" -X POST "${AD[@]}" "${J[@]}" --data-binary @<(head -c 3072 /dev/zero) "$P"
row 413 "POST hq/projects/membership with 5 KB body" -X POST "${AD[@]}" "${J[@]}" --data-binary @<(head -c 5120 /dev/zero) "$P/membership"
row $ROUTED "POST hq/projects/membership with 3 KB body (under cap)" -X POST "${AD[@]}" "${J[@]}" --data-binary @<(head -c 3072 /dev/zero) "$P/membership"
row 413 "PATCH hq/projects/<id> with 5 KB body" -X PATCH "${AD[@]}" "${J[@]}" --data-binary @<(head -c 5120 /dev/zero) "$P/$PRJ"
row $ROUTED "PATCH hq/projects/<id> with 3 KB body (under cap)" -X PATCH "${AD[@]}" "${J[@]}" --data-binary @<(head -c 3072 /dev/zero) "$P/$PRJ"
row 413 "DELETE hq/projects/<id> with 2 KB body" -X DELETE "${AD[@]}" --data-binary @<(head -c 2048 /dev/zero) "$P/$PRJ"
# wrong method on each path (edge 404)
row $BLOCKED "PUT  hq/projects" -X PUT "${AD[@]}" "${J[@]}" --data "$NEW" "$P"
row $BLOCKED "PATCH hq/projects (no id)" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P"
row $BLOCKED "DELETE hq/projects (no id)" -X DELETE "${AD[@]}" "$P"
row $BLOCKED "HEAD hq/projects" -I "${AD[@]}" "$P"
row $BLOCKED "GET  hq/projects/<id> (no single-project read)" "${AD[@]}" "$P/$PRJ"
row $BLOCKED "POST hq/projects/<id>" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ"
row $BLOCKED "POST hq/projects/prj_x" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$P/prj_x"
row $BLOCKED "PUT  hq/projects/<id>" -X PUT "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ"
row $BLOCKED "HEAD hq/projects/<id>/chats" -I "${AD[@]}" "$P/$PRJ/chats"
row $BLOCKED "POST hq/projects/<id>/chats" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ/chats"
row $BLOCKED "PATCH hq/projects/<id>/chats" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ/chats"
row $BLOCKED "DELETE hq/projects/<id>/chats" -X DELETE "${AD[@]}" "$P/$PRJ/chats"
row $BLOCKED "GET  hq/projects/membership" "${AD[@]}" "$P/membership"
row $BLOCKED "PUT  hq/projects/membership" -X PUT "${AD[@]}" "${J[@]}" --data "$MEM" "$P/membership"
row $BLOCKED "PATCH hq/projects/membership" -X PATCH "${AD[@]}" "${J[@]}" --data "$MEM" "$P/membership"
row $BLOCKED "DELETE hq/projects/membership" -X DELETE "${AD[@]}" "$P/membership"
# v1.7 (t_fbb25c89): D9b linked folders — GET projects/folders is routed (AC-P11, HQ-RS-8);
# every other shape under /folders stays default-deny.
row $ROUTED  "GET  hq/projects/folders (D9b, v1.7)" "${AD[@]}" "$P/folders"
row $BLOCKED "GET  hq/projects/folders/x" "${AD[@]}" "$P/folders/x"
row $BLOCKED "GET  hq/projects/folders/ (trailing slash)" "${AD[@]}" "$P/folders/"
row $ROUTED  "GET  hq/projects/folders?root=x (query ignored)" "${AD[@]}" "$P/folders?root=x"
row $BLOCKED "POST hq/projects/folders" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$P/folders"
row $BLOCKED "GET  hq/projects/<id>/folder" "${AD[@]}" "$P/$PRJ/folder"
# wrong id shape
row $BLOCKED "GET  hq/projects/prj_short/chats" "${AD[@]}" "$P/prj_short/chats"
row $BLOCKED "GET  hq/projects/prj_short" "${AD[@]}" "$P/prj_short"
row $BLOCKED "PATCH hq/projects/prj_short" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/prj_short"
row $BLOCKED "DELETE hq/projects/prj_<21>" -X DELETE "${AD[@]}" "$P/${PRJ:0:25}"
row $BLOCKED "PATCH hq/projects/prj_<23>" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/${PRJ}A"
row $BLOCKED "GET  hq/projects/prj_<23>/chats" "${AD[@]}" "$P/${PRJ}A/chats"
row $BLOCKED "GET  hq/projects/<22, no prj_ prefix>/chats" "${AD[@]}" "$P/${PRJ:4}/chats"
row $BLOCKED "PATCH hq/projects/PRJ_<22> (uppercase prefix)" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/PRJ_${PRJ:4}"
row $BLOCKED "DELETE hq/projects/dec_<22> (other id family)" -X DELETE "${AD[@]}" "$P/$DEC"
row $BLOCKED "PATCH hq/projects/<id with a dot>" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/${PRJ:0:25}."
row $BLOCKED "GET  hq/projects/<id with %2F>/chats" "${AD[@]}" "$P/${PRJ:0:24}%2Fa/chats"
row $BLOCKED "DELETE hq/projects/<id with %20>" -X DELETE "${AD[@]}" "$P/${PRJ:0:24}%20a"
row $BLOCKED "GET  hq/projects/prj_<..%2F..%2Fadmin>/chats" "${AD[@]}" "$P/prj_..%2F..%2Fadmin%2Fpai/chats"
row $BLOCKED "PATCH hq/projects/prj_%2E%2E%2F<..>" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/prj_%2E%2E%2F%2E%2E%2Fadmin%2Fpairings"
row $BLOCKED "DELETE hq/projects/%2E%2E%2Fdevices%2Fd_1" -X DELETE "${AD[@]}" "$P/%2E%2E%2Fdevices%2Fd_1"
# extra path segments and near-miss prefixes
row $BLOCKED "GET  hq/projects/ (trailing slash)" "${AD[@]}" "$P/"
row $BLOCKED "POST hq/projects/ (trailing slash)" -X POST "${AD[@]}" "${J[@]}" --data "$NEW" "$P/"
row $BLOCKED "GET  hq/projects/<id>/chats/ (trailing slash)" "${AD[@]}" "$P/$PRJ/chats/"
row $BLOCKED "GET  hq/projects/<id>/chats/x" "${AD[@]}" "$P/$PRJ/chats/x"
row $BLOCKED "GET  hq/projects/<id>/chats/<id>" "${AD[@]}" "$P/$PRJ/chats/$PRJ"
row $BLOCKED "GET  hq/projects/<id>/members" "${AD[@]}" "$P/$PRJ/members"
row $BLOCKED "PATCH hq/projects/<id>/ (trailing slash)" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ/"
row $BLOCKED "PATCH hq/projects/<id>/x" -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ/x"
row $BLOCKED "DELETE hq/projects/<id>/x" -X DELETE "${AD[@]}" "$P/$PRJ/x"
row $BLOCKED "POST hq/projects/membership/ (trailing slash)" -X POST "${AD[@]}" "${J[@]}" --data "$MEM" "$P/membership/"
row $BLOCKED "POST hq/projects/membership/x" -X POST "${AD[@]}" "${J[@]}" --data "$MEM" "$P/membership/x"
row $BLOCKED "POST hq/projects/<id>/membership" -X POST "${AD[@]}" "${J[@]}" --data "$MEM" "$P/$PRJ/membership"
row $BLOCKED "GET  hq/projectsx (prefix overmatch)" "${AD[@]}" "${P}x"
row $BLOCKED "GET  hq/projects.json" "${AD[@]}" "$P.json"
row $BLOCKED "POST hq/projectsmembership" -X POST "${AD[@]}" "${J[@]}" --data "$MEM" "${P}membership"
row $BLOCKED "GET  hq/project (singular)" "${AD[@]}" "$HQ/project"
row $BLOCKED "GET  hq//projects (double slash, path-as-is)" --path-as-is "${AD[@]}" "$BASE/api/plugins/hq//projects"
# traversal (sent raw with --path-as-is; the edge must not route any of it)
row $BLOCKED "GET  hq/projects/../admin/pairings (path-as-is)" --path-as-is "${AD[@]}" "$P/../admin/pairings"
row $BLOCKED "GET  hq/projects/<id>/../../admin/pairings (path-as-is)" --path-as-is "${AD[@]}" "$P/$PRJ/../../admin/pairings"
row $BLOCKED "GET  hq/projects/<id>/chats/../../../admin/pairings (path-as-is)" --path-as-is "${AD[@]}" "$P/$PRJ/chats/../../../admin/pairings"
row $BLOCKED "POST hq/projects/membership/../../pairings (path-as-is)" --path-as-is -X POST "${AD[@]}" "${J[@]}" --data '{}' "$P/membership/../../pairings"
row $BLOCKED "PATCH hq/projects/<id>/../../../kanban/profiles/x (path-as-is)" --path-as-is -X PATCH "${AD[@]}" "${J[@]}" --data '{}' "$P/$PRJ/../../../kanban/profiles/x"
row $BLOCKED "DELETE hq/projects/../../kanban/tasks/t_1 (path-as-is)" --path-as-is -X DELETE "${AD[@]}" "$P/../../kanban/tasks/t_1"
row $BLOCKED "GET  hq/projects/..%2F..%2Fadmin%2Fpairings" "${AD[@]}" "$P/..%2F..%2Fadmin%2Fpairings"
# the dashboard file routes stay off on this hostname (R-MEDIA-1), even next to a linked folder
row $BLOCKED "GET  /api/fs/list?path=/home/user/work" "${AD[@]}" "$BASE/api/fs/list?path=/home/user/work"
row $BLOCKED "GET  /api/files/read?path=/home/user/work/hq/AGENTS.md" "${AD[@]}" "$BASE/api/files/read?path=/home/user/work/hq/AGENTS.md"
row $BLOCKED "POST /api/fs/write-text" -X POST "${AD[@]}" "${J[@]}" --data '{"path":"/home/user/work/hq/AGENTS.md","text":"x"}' "$BASE/api/fs/write-text"
# raw-path canonical form (@raw_path_bad, v1.5): the edge matches the decoded+cleaned path but
# forwards the raw one, so encoded or dot-segment paths that CLEAN to an allowed route are refused.
for p in "/api/files/x%2F..%2F..%2F..%2Fapi%2Fplugins%2Fhq%2Fcapabilities" \
         "/dashboard-plugins/hq/x/%2E%2E%2F%2E%2E%2F%2E%2E%2Fapi%2Fplugins%2Fhq%2Fcapabilities" \
         "/api/mcp/oauth/callback/x%2F..%2F..%2F..%2F..%2Fplugins%2Fhq%2Fcapabilities" \
         "/api/plugins/hq/admin/pairings%2F..%2F..%2Fhq%2Fcapabilities" \
         "/api/plugins/hq/projects/prj_%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41/chats" \
         "/api/plugins/hq/./capabilities" "/api/plugins/hq/capabilities%2F" "/api/plugins/hq/capabilities/." \
         '/api/plugins/hq/capabilities\' ; do
  row $BLOCKED "GET  $p (raw path, path-as-is)" --path-as-is "${AD[@]}" "$BASE$p"
done
row $BLOCKED "DELETE hq/x/%2E%2E%2Fdevices%2Fd_1 (cleans to an allowed DELETE)" --path-as-is -X DELETE "${AD[@]}" "$HQ/x/%2E%2E%2Fdevices%2Fd_1"
row $BLOCKED "DELETE /api/dashboard/agent-plugins/x%2F..%2F..%2F..%2Fplugins%2Fhq%2Fprojects%2F<id>" --path-as-is -X DELETE "${AD[@]}" "$BASE/api/dashboard/agent-plugins/x%2F..%2F..%2F..%2Fplugins%2Fhq%2Fprojects%2F$PRJ"
row $BLOCKED "POST /api/dashboard/x%2F..%2F..%2Fplugins%2Fhq%2Fprojects (cleans to POST projects)" --path-as-is -X POST "${AD[@]}" "${J[@]}" --data "$NEW" "$BASE/api/dashboard/x%2F..%2F..%2Fplugins%2Fhq%2Fprojects"
row $ROUTED "GET  hq/projects?before=%2F..%2F (escapes in the QUERY are fine)" "${AD[@]}" "$P?before=%2F..%2F"
# response headers on a routed projects request
H="$(curl -sk -D - -o /dev/null --max-time 15 "${hh[@]}" "${AD[@]}" "$P")"
chk has  '^x-content-type-options: nosniff'
chk has  '^cache-control: no-store'
chk has  "^content-security-policy: default-src 'none'"
chk lacks '^set-cookie:'
chk lacks '^server:'

echo "== L. v1.6 Phase 1a blocking questions: 3 shapes routed; /questions/metrics stays closed (v1.6a)"
# Question ids are "q_" + exactly 20 base64url chars, mirroring the connector's
# QUESTION_ID_RE = ^q_[A-Za-z0-9_-]{20}$ (connector/hq/hq_connector/questions.py:41), not the
# app's looser {16,32} guard (src/backends/client.ts). QN is a full valid id (q_ + 20 = 22 chars);
# the boundary rows below are q_ + 19 and q_ + 21 (one char short / one char long) and both deny.
QQ="$HQ/questions"
QN="$(b64r 16)"; QN="q_${QN:0:20}"
QJ=(-X POST -H "Authorization: $DEV" "${J[@]}" --data '{"choice":"opt_1","free_text":"x"}')
# wrong credential shape on the three routed shapes (edge 404 / 400)
row $BLOCKED "GET  hq/questions, no Authorization" "$QQ"
row $BLOCKED "GET  hq/questions, basic-shaped bearer" -H "Authorization: $BASIC_SHAPED" "$QQ"
row $BLOCKED "GET  hq/questions, HS256 header" -H "Authorization: $WRONG_ALG" "$QQ"
row $BLOCKED "GET  hq/questions, pair token" -H "Authorization: $PAIR" "$QQ"
row $BLOCKED "GET  hq/questions, cookie only" -H "Cookie: hermes_session=x" "$QQ"
row $BLOCKED "GET  hq/questions/<id>, no Authorization" "$QQ/$QN"
row $BLOCKED "GET  hq/questions/<id>, pair token" -H "Authorization: $PAIR" "$QQ/$QN"
row $BLOCKED "POST hq/questions/<id>/answer, no Authorization" -X POST "${J[@]}" --data '{}' "$QQ/$QN/answer"
row $BLOCKED "POST hq/questions/<id>/answer, Basic auth" -X POST -u x:y "${J[@]}" --data '{}' "$QQ/$QN/answer"
row $BLOCKED "POST hq/questions/<id>/answer, pair token" -X POST -H "Authorization: $PAIR" "${J[@]}" --data '{}' "$QQ/$QN/answer"
row 400 "GET  hq/questions?token=x" -H "Authorization: $DEV" "$QQ?token=x"
row 400 "POST hq/questions/<id>/answer?internal=x" "${QJ[@]}" "$QQ/$QN/answer?internal=x"
# routed: the three shapes the HQ app calls (the backend rejects the fake credential)
row $ROUTED "GET  hq/questions" -H "Authorization: $DEV" "$QQ"
row $ROUTED "GET  hq/questions?state=answered" -H "Authorization: $DEV" "$QQ?state=answered"
row $ROUTED "GET  hq/questions?state=all&limit=200" -H "Authorization: $DEV" "$QQ?state=all&limit=200"
row $ROUTED "GET  hq/questions/<id>" -H "Authorization: $DEV" "$QQ/$QN"
row $ROUTED "GET  hq/questions/<id>?state=open" -H "Authorization: $DEV" "$QQ/$QN?state=open"
row $ROUTED "POST hq/questions/<id>/answer" "${QJ[@]}" "$QQ/$QN/answer"
row 413 "GET  hq/questions with 2 KB body" -X GET -H "Authorization: $DEV" --data-binary @<(head -c 2048 /dev/zero) "$QQ"
# v1.6a: /questions/metrics is NOT allowlisted (no client calls it, least privilege)
row $BLOCKED "GET  hq/questions/metrics (v1.6a)" -H "Authorization: $DEV" "$QQ/metrics"
row $BLOCKED "GET  hq/questions/metrics?days=365" -H "Authorization: $DEV" "$QQ/metrics?days=365"
row $BLOCKED "GET  hq/questions/metrics/ (trailing slash)" -H "Authorization: $DEV" "$QQ/metrics/"
row $BLOCKED "POST hq/questions/metrics" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/metrics"
row $BLOCKED "GET  hq/questions/metri (near miss)" -H "Authorization: $DEV" "$QQ/metri"
row 400 "GET  hq/questions/metrics?token=x (query guard first)" -H "Authorization: $DEV" "$QQ/metrics?token=x"
# question-id boundary and shape rows
row $BLOCKED "GET  hq/questions/<q_ + 19 chars, one short>" -H "Authorization: $DEV" "$QQ/${QN:0:21}"
row $BLOCKED "GET  hq/questions/<q_ + 21 chars, one long>" -H "Authorization: $DEV" "$QQ/${QN}A"
row $BLOCKED "POST hq/questions/<q_ + 19 chars>/answer" "${QJ[@]}" "$QQ/${QN:0:21}/answer"
row $BLOCKED "POST hq/questions/<q_ + 21 chars>/answer" "${QJ[@]}" "$QQ/${QN}A/answer"
row $BLOCKED "GET  hq/questions/q_ (prefix only)" -H "Authorization: $DEV" "$QQ/q_"
row $BLOCKED "GET  hq/questions/Q_<20> (uppercase prefix)" -H "Authorization: $DEV" "$QQ/Q_${QN:2}"
row $BLOCKED "GET  hq/questions/<22 chars, no q_ prefix>" -H "Authorization: $DEV" "$QQ/${QN:2}"
row $BLOCKED "GET  hq/questions/<id with a dot>" -H "Authorization: $DEV" "$QQ/${QN:0:21}."
row $BLOCKED "GET  hq/questions/<id>/ (trailing slash)" -H "Authorization: $DEV" "$QQ/$QN/"
row $BLOCKED "GET  hq/questions/ (trailing slash)" -H "Authorization: $DEV" "$QQ/"
row $BLOCKED "GET  hq/questions/<id>/answer (GET on the POST route)" -H "Authorization: $DEV" "$QQ/$QN/answer"
row $BLOCKED "GET  hq/questions/<id>/resolve (route does not exist)" -H "Authorization: $DEV" "$QQ/$QN/resolve"
row $BLOCKED "POST hq/questions (no write route on the list)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ"
row $BLOCKED "POST hq/questions/<id> (no POST on the detail route)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/$QN"
row $BLOCKED "POST hq/questions/<id>/answer/ (trailing slash)" "${QJ[@]}" "$QQ/$QN/answer/"
row $BLOCKED "PUT  hq/questions/<id>" -X PUT -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/$QN"
row $BLOCKED "PATCH hq/questions/<id>" -X PATCH -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/$QN"
row $BLOCKED "DELETE hq/questions/<id>" -X DELETE -H "Authorization: $DEV" "$QQ/$QN"
row $BLOCKED "HEAD hq/questions" -I -H "Authorization: $DEV" "$QQ"
row $BLOCKED "GET  hq/questionsx (prefix overmatch)" -H "Authorization: $DEV" "${QQ}x"
row $BLOCKED "GET  hq/question (singular)" -H "Authorization: $DEV" "$HQ/question"
row $BLOCKED "GET  hq/questions.json" -H "Authorization: $DEV" "$QQ.json"
row $BLOCKED "GET  hq//questions (double slash, path-as-is)" --path-as-is -H "Authorization: $DEV" "$BASE/api/plugins/hq//questions"
# parser differential / traversal (raw, --path-as-is; @raw_path_bad v1.5 covers these paths)
row $BLOCKED "GET  hq/questions/<id with %2F>" -H "Authorization: $DEV" "$QQ/${QN:0:21}%2Fa"
row $BLOCKED "POST hq/questions/<id>%2Fanswer (encoded slash)" -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/$QN%2Fanswer"
row $BLOCKED "GET  hq/questions/%2E%2E%2Fadmin%2Fpairings" --path-as-is -H "Authorization: $DEV" "$QQ/%2E%2E%2Fadmin%2Fpairings"
row $BLOCKED "GET  hq/questions/../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$QQ/../admin/pairings"
row $BLOCKED "GET  hq/questions/<id>/../../admin/pairings (path-as-is)" --path-as-is -H "Authorization: $DEV" "$QQ/$QN/../../admin/pairings"
row $BLOCKED "POST hq/questions/<id>/answer/../../pairings (path-as-is)" --path-as-is -X POST -H "Authorization: $DEV" "${J[@]}" --data '{}' "$QQ/$QN/answer/../../pairings"
row $BLOCKED "GET  hq/questions/%00 (NUL escape)" --path-as-is -H "Authorization: $DEV" "$QQ/%00"
# response headers on a routed question request
H="$(curl -sk -D - -o /dev/null --max-time 15 "${hh[@]}" -H "Authorization: $DEV" "$QQ")"
chk has  '^x-content-type-options: nosniff'
chk has  '^cache-control: no-store'
chk has  "^content-security-policy: default-src 'none'"
chk lacks '^set-cookie:'
chk lacks '^server:'

echo "== M. v1.8 Visa sign-in pairing (D11 C-V2): pair/visa(/challenge) + confirm-by-owner routed; every other shape closed"
VP="$HQ/pair/visa"
row $ROUTED  "POST hq/pair/visa/challenge (visa-pair shaped)" -X POST -H "Authorization: $VPAIR" "${J[@]}" --data '{}' "$VP/challenge"
row $ROUTED  "POST hq/pair/visa (visa-pair shaped)" -X POST -H "Authorization: $VPAIR" "${J[@]}" --data '{}' "$VP"
row $BLOCKED "GET  hq/pair/visa" -H "Authorization: ***" "$VP"
row $BLOCKED "PUT  hq/pair/visa" -X PUT -H "Authorization: ***" "${J[@]}" --data '{}' "$VP"
row $BLOCKED "POST hq/pair/visa/x (prefix overmatch)" -X POST -H "Authorization: ***" "${J[@]}" --data '{}' "$VP/x"
row $BLOCKED "POST hq/pair/visa, device token (wrong typ)" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$VP"
row $BLOCKED "POST hq/pair/visa, no token" -X POST "${J[@]}" --data '{}' "$VP"
DID="d_$(b64r 9)"; DID="${DID:0:14}"   # "d_" + 12 base64url chars (store.py)
row $ROUTED  "POST hq/devices/<d_12>/confirm-by-owner" -X POST "${AD[@]}" "${J[@]}" --data '{}' "$HQ/devices/$DID/confirm-by-owner"
row $BLOCKED "POST hq/devices/<short>/confirm-by-owner" -X POST -H "Authorization: ***" "${J[@]}" --data '{}' "$HQ/devices/d_short/confirm-by-owner"
row $BLOCKED "GET  hq/devices/<d_12>/confirm-by-owner" -H "Authorization: ***" "$HQ/devices/$DID/confirm-by-owner"

echo "== N. v1.9 App Link Digital Asset Links: exactly one public file, everything else under /.well-known stays closed"
row 200 "GET  /.well-known/assetlinks.json (public, no credential)" "$BASE/.well-known/assetlinks.json"
row $BLOCKED "GET  /.well-known/assetlinks.json/ (trailing slash)" "$BASE/.well-known/assetlinks.json/"
row $BLOCKED "POST /.well-known/assetlinks.json" -X POST "${J[@]}" --data '{}' "$BASE/.well-known/assetlinks.json"
row $BLOCKED "GET  /.well-known/security.txt (not this slice)" "$BASE/.well-known/security.txt"
row $BLOCKED "GET  /.well-known/ (directory)" "$BASE/.well-known/"

echo
echo "RESULT: $pass passed, $fail failed  ($BASE)"
[ "$fail" -eq 0 ]
