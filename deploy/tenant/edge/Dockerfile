# syntax=docker/dockerfile:1
# Per-tenant edge (deploy/tenant compose `edge`). Coolify's Traefik terminates TLS for the tenant
# hostname and forwards EVERYTHING to this Caddy, which applies Security's addendum-1 allowlist
# (00-hq-allowlist.caddy, v1.5, byte-identical; tests/test_template.py pins its sha256).
# Why a Caddy sidecar and not Traefik labels: see docs/runbooks/tenant-host.md, "Edge".
FROM caddy:2.11.2-alpine@sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d
COPY 00-hq-allowlist.caddy Caddyfile cap-precheck.awk /etc/caddy/
# The upstream binary carries a cap_net_bind_service file capability. Under cap_drop ALL +
# no-new-privileges + a non-root user, exec of a file with file caps fails with EPERM
# ("exec /usr/bin/caddy: operation not permitted", seen 2026-10-31). The edge listens on 8080 and
# needs no capability, so drop the xattr (a plain cp does not copy it).
RUN cp /usr/bin/caddy /tmp/caddy && mv /tmp/caddy /usr/bin/caddy && chmod 0755 /usr/bin/caddy
# Deterministic 413 (the ONE tenant-side change to the installed allowlist; the repo copy stays
# byte-identical). request_body max_size is enforced lazily while the proxy streams the body, so an
# upstream that answers before reading it all (hermes 401s a bogus token) races the cap: on prod
# 2026-11-01 the 200 KB / 300 KB over-cap rows came back 401/502 instead of 413 in about half the
# matrix runs (the bytes past the cap still never reached hermes). Buffering up to 256 KB before
# dialing makes every cap <= 256 KB trip first (local caddy 2.11.2 repro: 7/40 non-413 unbuffered,
# 0/40 buffered); 256 KB is the largest buffered cap that matters, so a bigger buffer only holds
# memory a tenant cannot use (C3). The 36 MB upload cap is still enforced lazily. Needs Anton's
# review (cond. 4).
RUN sed -i 's/^\treverse_proxy {args\[0\]} {$/&\n\t\trequest_buffers 256KB/' /etc/caddy/00-hq-allowlist.caddy \
 && test "$(grep -c '^\t\trequest_buffers 256KB$' /etc/caddy/00-hq-allowlist.caddy)" = 1 \
 && test "$(grep -c 'reverse_proxy' /etc/caddy/00-hq-allowlist.caddy)" = 1
# Declared-length pre-check (cap-precheck.awk; 2026-11-01). request_buffers did not close the race
# for the 1 KB caps: when the buffered read hits max_size, Caddy swallows the error and dials anyway,
# so hermes' 401 still raced the 413 (prod T-22 169/1, "GET push/registration 2 KB" -> 502). Each
# capped handle now answers 413 before dialing when Content-Length exceeds its own cap (same bytes,
# same units). 16 caps in v1.5 -> exactly 16 pre-checks, else the build fails. Over-cap bodies up to
# 512000 bytes are drained (read, never proxied) before the 413 so Traefik's HTTP/2 side does not
# reset the stream mid-upload (15 drains: every cap except the 36 MB audio upload).
RUN awk -f /etc/caddy/cap-precheck.awk /etc/caddy/00-hq-allowlist.caddy > /tmp/al.caddy \
 && test "$(grep -c '^\t\trespond @hq_cap_[0-9]* 413$' /tmp/al.caddy)" = 16 \
 && test "$(grep -c '^\t\tvars @hq_drain_[0-9]* hq_drain "{http.request.body}"$' /tmp/al.caddy)" = 15 \
 && test "$(grep -c '^\t\trequest_body {$' /tmp/al.caddy)" = 16 \
 && mv /tmp/al.caddy /etc/caddy/00-hq-allowlist.caddy && rm /etc/caddy/cap-precheck.awk
# caddy validate compiles every regexp in the allowlist (caddy adapt does not).
RUN HQ_TENANT_HOST=tenant.invalid caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
 && rm -rf /var/log/caddy/*
