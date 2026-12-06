#!/usr/bin/env bash
# HQ edge test matrix (Security addendum-1, SA-8; v1.1 adds section G + push/decision rows in B-E;
# v1.2 adds section H, the A8 briefs feed). Read-only: GET/POST/PATCH/DELETE probes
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

echo
echo "RESULT: $pass passed, $fail failed  ($BASE)"
[ "$fail" -eq 0 ]
