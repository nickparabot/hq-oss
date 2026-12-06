# syntax=docker/dockerfile:1
# HQ managed-tenant image (deploy/tenant, R-TENANT-1 #6, addendum 2 SR-28j).
#
# ONE image for every tenant: Hermes pinned by version AND digest, plus the hq connector and the
# managed-tenant boot hook baked in. Nothing tenant-specific and nothing secret is in it: no ARG, no
# ENV with a value that matters, no key. Tenant settings arrive as runtime env (compose.yaml) and
# secrets live only in the tenant's volume or runtime-only Coolify envs (see the runbook).
#
# Build context = the repo root (compose.yaml: context ../..). The Dockerfile-specific ignore file
# Dockerfile.dockerignore keeps the context to what is COPYed below.
# Bump the Hermes pin only in a PR, inside the connector's requires_hermes range (>=0.22.2,<0.23).
FROM nousresearch/hermes-agent:v0.23.4@sha256:ef0650d523ee1b5ab32c779acabc446d9936869a9932591553688a62bcf0c42f

LABEL org.opencontainers.image.title="hq-tenant" \
      org.opencontainers.image.description="Hermes v0.23.4 + HQ connector, managed-tenant defaults" \
      org.opencontainers.image.source="https://github.com/example-org/hq"

# The connector (copied into every home on each boot by 03-hq-tenant, so an image upgrade
# upgrades the connector) and the tenant scripts. Root-owned, read-only to the agent.
COPY connector/hq /opt/hq/connector/hq
COPY deploy/tenant/image/hq_tenant.py deploy/tenant/image/salon_routine.py deploy/tenant/image/stub_llm_server.py deploy/tenant/image/DATA_RULES.md /opt/hq/tenant/
COPY connector/tests/stub_llm.py /opt/hq/tenant/stub_llm.py
COPY deploy/tenant/teams /opt/hq/teams
COPY --chmod=0755 deploy/tenant/image/03-hq-tenant /etc/cont-init.d/03-hq-tenant
RUN find /opt/hq -name __pycache__ -prune -exec rm -rf {} + \
 && test -z "$(find /opt/hq/teams -name answer_key)" \
 && chown -R root:root /opt/hq /etc/cont-init.d/03-hq-tenant \
 && chmod -R u=rwX,go=rX /opt/hq \
 && /opt/hermes/.venv/bin/python -m py_compile /opt/hq/tenant/hq_tenant.py /opt/hq/tenant/salon_routine.py \
 && find /opt/hq -name __pycache__ -prune -exec rm -rf {} +
