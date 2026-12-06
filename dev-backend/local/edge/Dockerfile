# syntax=docker/dockerfile:1
# Personal dev backend edge. Build context = dev-backend/ (compose.yaml), so the allowlist comes from
# dev-backend/00-hq-allowlist.caddy byte for byte. Changing that file is a security change (SA-9).
FROM caddy:2.11.2-alpine@sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d
# --chmod: a 0600 checkout (umask 077) would leave the files unreadable to the edge's uid 65534.
COPY --chmod=0644 00-hq-allowlist.caddy local/edge/Caddyfile /etc/caddy/
# The upstream binary carries a cap_net_bind_service file capability; under cap_drop ALL +
# no-new-privileges + a non-root user its exec fails with EPERM. The edge listens on 8080 and needs
# no capability, so drop the xattr (a plain cp does not copy it).
RUN cp /usr/bin/caddy /tmp/caddy && mv /tmp/caddy /usr/bin/caddy && chmod 0755 /usr/bin/caddy
# caddy validate compiles every regexp in the allowlist (caddy adapt does not).
RUN HQ_HOST=build.invalid caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
 && rm -rf /var/log/caddy/*
