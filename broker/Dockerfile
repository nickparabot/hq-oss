# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
# (BuildKit flags ENV HQC_*_KEY_FILE / *_SECRET_FILE by name; their values are runtime mount PATHS,
# never secrets. tests/test_container.py enforces that every secret-looking ENV is a /run/secrets/
# path.)
# hq-connect broker image (R-BROKER-1, spike §3.1). Runs on the prod Coolify server as its own
# application, next to (never inside) the relay. Deploy notes: broker/docker-compose.yml.
#
# - Base pinned by version AND digest (the relay's base, multi-arch index). Bump both together.
# - Python deps come from requirements.txt with --require-hashes, wheels only.
# - Runs as uid/gid 10002 (hq-connect), not the relay's 10001: the two apps' host-side secret
#   files can't be read across. The code is root-owned and read-only to that user.
# - Read-only root filesystem: the only writable path is /data (the SQLite volume); bytecode is
#   compiled at build time and PYTHONDONTWRITEBYTECODE=1 stops runtime writes.
# - No secrets at build time: no ARG/ENV/COPY carries a key. The Composio key, the Composio webhook
#   secret and the user-id HMAC key are mounted read-only at run time under /run/secrets/
#   (owner 10002, 0400). broker/tests/test_container.py fails bin/ci if any of this regresses.

FROM python:3.12.16-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337 AS deps
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1 PIP_ROOT_USER_ACTION=ignore
COPY requirements.txt /tmp/requirements.txt
RUN python -m pip install --require-hashes --only-binary=:all: --no-compile \
      --target /opt/hq-connect/deps -r /tmp/requirements.txt

FROM python:3.12.16-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337
LABEL org.opencontainers.image.title="hq-connect-broker" \
      org.opencontainers.image.description="HQ Connect broker (Composio proxy, holds, events)" \
      org.opencontainers.image.source="https://github.com/example-org/hq"

RUN groupadd --system --gid 10002 hq-connect \
 && useradd --system --uid 10002 --gid 10002 --home-dir /nonexistent --no-create-home \
      --shell /usr/sbin/nologin hq-connect \
 && install -d -m 0700 -o 10002 -g 10002 /data \
 && printf '#!/bin/sh\nexec python -m hq_broker "$@"\n' > /usr/local/bin/hqc \
 && chmod 0755 /usr/local/bin/hqc

COPY --from=deps /opt/hq-connect/deps /opt/hq-connect/deps
COPY hq_broker /opt/hq-connect/hq_broker
RUN python -m compileall -q /opt/hq-connect \
 && chown -R root:root /opt/hq-connect \
 && chmod -R u=rwX,go=rX /opt/hq-connect

ENV PYTHONPATH=/opt/hq-connect:/opt/hq-connect/deps \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HQC_DB=/data/broker.db \
    HQC_HOST=0.0.0.0 \
    HQC_PORT=8790 \
    HQC_USER_ID_KEY_FILE=/run/secrets/hqc-user-id-key \
    HQC_COMPOSIO_API_KEY_FILE=/run/secrets/composio-api-key \
    HQC_COMPOSIO_WEBHOOK_SECRET_FILE=/run/secrets/composio-webhook-secret

WORKDIR /opt/hq-connect
VOLUME ["/data"]
EXPOSE 8790
USER 10002:10002
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["python", "-m", "hq_broker.healthcheck"]
ENTRYPOINT ["python", "-m", "hq_broker"]
CMD ["serve"]
