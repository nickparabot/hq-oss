# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
# (BuildKit flags ENV HQ_RELAY_FCM_CREDENTIALS by name; its value is a runtime mount PATH, never a
# secret. tests/test_container.py enforces that every secret-looking ENV is a /run/secrets/ path.)
# hq-relay container image (R-RELAY-1). Runs on the prod Coolify server as its own application.
# Deploy notes: relay/docker-compose.yml and docs/runbooks/relay-install.md.
#
# - Base pinned by version AND digest (multi-arch index). Bump both together, in a PR.
# - Python deps come from requirements.txt with --require-hashes, wheels only.
# - Runs as uid/gid 10001 (hq-relay). The code is root-owned and read-only to that user.
# - Read-only root filesystem friendly: the only writable path is /data (the SQLite volume);
#   bytecode is compiled at build time and PYTHONDONTWRITEBYTECODE=1 stops runtime writes.
# - No secrets at build time: no ARG/ENV/COPY carries a key. The FCM service-account JSON is
#   mounted read-only at run time at /run/secrets/fcm-service-account.json (owner 10001, 0400).
#   relay/tests/test_container.py fails the build gate (bin/ci) if any of this regresses.

FROM python:3.12.16-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337 AS deps
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1 PIP_ROOT_USER_ACTION=ignore
COPY requirements.txt /tmp/requirements.txt
RUN python -m pip install --require-hashes --only-binary=:all: --no-compile \
      --target /opt/hq-relay/deps -r /tmp/requirements.txt

FROM python:3.12.16-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337
LABEL org.opencontainers.image.title="hq-relay" \
      org.opencontainers.image.description="HQ push relay (content-free FCM wake-ups)" \
      org.opencontainers.image.source="https://github.com/example-org/hq"

RUN groupadd --system --gid 10001 hq-relay \
 && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent --no-create-home \
      --shell /usr/sbin/nologin hq-relay \
 && install -d -m 0700 -o 10001 -g 10001 /data

COPY --from=deps /opt/hq-relay/deps /opt/hq-relay/deps
COPY hq_relay /opt/hq-relay/hq_relay
RUN python -m compileall -q /opt/hq-relay \
 && chown -R root:root /opt/hq-relay \
 && chmod -R u=rwX,go=rX /opt/hq-relay

ENV PYTHONPATH=/opt/hq-relay:/opt/hq-relay/deps \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HQ_RELAY_DB=/data/relay.db \
    HQ_RELAY_HOST=0.0.0.0 \
    HQ_RELAY_PORT=8787 \
    HQ_RELAY_TRUST_PROXY=1 \
    HQ_RELAY_FCM_CREDENTIALS=/run/secrets/fcm-service-account.json

WORKDIR /opt/hq-relay
VOLUME ["/data"]
EXPOSE 8787
USER 10001:10001
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["python", "-m", "hq_relay.healthcheck"]
ENTRYPOINT ["python", "-m", "hq_relay"]
CMD ["serve"]
