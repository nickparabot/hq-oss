# syntax=docker/dockerfile:1
# Personal dev backend (dev-backend/local): Hermes pinned by tag AND digest, plus the hq connector
# from THIS working tree. Built by bin/dev-backend; rebuilt on every `up`, so connector edits land
# on the next `bin/dev-backend up`.
#
# Build context = the repo root. Dockerfile.dockerignore (next to this file) keeps the context to
# what is COPYed below, so node_modules never ships to the Docker daemon.
#
# The pin matches the vendored @hermes/shared (v0.22.2, d923a5eb487). Bump it only in a
# PR, inside the connector's requires_hermes range (>=0.22.2,<0.23). The index digest covers both
# linux/amd64 and linux/arm64 (Apple silicon).
FROM nousresearch/hermes-agent:v0.22.2@sha256:36099926da316742423544e055d4734777105ffe6341873af5459b957d0c2919

LABEL org.opencontainers.image.title="hq-dev-local" \
      org.opencontainers.image.description="Hermes v0.22.2 + HQ connector, personal dev backend"

COPY connector/hq /opt/hq/connector/hq
COPY connector/tests/stub_llm.py dev-backend/local/hermes/hq_local.py dev-backend/local/hermes/stub_server.py /opt/hq/local/
COPY --chmod=0755 dev-backend/local/hermes/03-hq-local /etc/cont-init.d/03-hq-local
RUN find /opt/hq -name __pycache__ -prune -exec rm -rf {} + \
 && chown -R root:root /opt/hq /etc/cont-init.d/03-hq-local \
 && chmod -R u=rwX,go=rX /opt/hq \
 && /opt/hermes/.venv/bin/python -m py_compile /opt/hq/local/hq_local.py /opt/hq/local/stub_server.py \
 && find /opt/hq -name __pycache__ -prune -exec rm -rf {} +
