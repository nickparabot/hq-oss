"""Render deploy/tenant/compose.yaml the way Coolify 4.5.3 does (bootstrap/helpers/parsers.php
~1725-1800), for ONE tenant of a shared host, with stand-in images, for the dind firewall harness.

    python3 render.py <uuid> <net_id> <slug> > rendered.yaml

Coolify substitutes the application's runtime envs into the compose file (the same ${VAR} /
${VAR:-d} / ${VAR:?msg} interpolation docker compose does), keeps the template's own top-level
networks and each service's entries for them, adds its stack network `<uuid>` to every service as
`<uuid>: null`, adds every declared network to every service, and declares `<uuid>` at top level as
`external: true`. That is what GET /applications/<uuid> -> docker_compose shows today. The per-tenant
hqt block and hermes address come from bin/_tenantlib.network_plan, i.e. exactly what tenant-new writes
into the app's envs (tests/test_template.py pins the same rendering), so the harness tests the real
addressing and not a copy of it.

Images are stand-ins: hermes = python http.server on 9119 (no NET_RAW, cap_drop ALL, uid 20001),
edge = caddy reverse-proxy to hermes:9119, stub-llm = python http.server.
"""
import re
import sys
from pathlib import Path

import yaml

T = Path(__file__).resolve().parents[2]   # deploy/tenant
sys.path.insert(0, str(T / "bin"))
import _tenantlib as L  # noqa: E402

ENV_RE = re.compile(r"\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}")

uuid, net_id, slug = sys.argv[1], int(sys.argv[2]), sys.argv[3]
plan = L.network_plan(slug, net_id)
env = {"HQ_TENANT_HOST": f"{slug}.invalid", "HQ_TENANT_UID": "20001"}
env.update(L.plan_envs(slug, plan))


def sub(m):
    name, op, arg = m.group(1), m.group(2), m.group(3)
    if name in env:
        return env[name]
    if op == "-":
        return arg
    if op == "?":
        sys.exit(f"render.py: {name} is unset ({arg})")
    return ""


src = yaml.safe_load(ENV_RE.sub(sub, (T / "compose.yaml").read_text()))
nets = src["networks"]
STAND_IN = {
    "hermes": {"image": "python:3.12-alpine", "user": "20001:20001",
               "command": ["python", "-m", "http.server", "9119", "-d", "/tmp"]},
    "edge": {"image": "caddy:2.11.2-alpine",
             "command": ["caddy", "reverse-proxy", "--from", ":8080", "--to", "hermes:9119"]},
    "stub-llm": {"image": "python:3.12-alpine", "user": "65534:65534",
                 "command": ["python", "-m", "http.server", "8080", "-d", "/tmp"]},
}
out = {"services": {}, "networks": {}}
for name, svc in src["services"].items():
    s = dict(STAND_IN[name])
    if name != "edge":  # the stock caddy binary carries a file capability: EPERM under nnp (runbook)
        s["cap_drop"] = ["ALL"]
        s["security_opt"] = ["no-new-privileges:true"]
    own = svc.get("networks") or []
    own = dict(own) if isinstance(own, dict) else {n: None for n in own}
    for n in nets:  # Coolify: every declared network on every service
        own.setdefault(n, None)
    own[uuid] = None  # Coolify: its stack network, entry nulled
    s["networks"] = own
    out["services"][name] = s
out["networks"] = dict(nets)
out["networks"][uuid] = {"name": uuid, "external": True}
yaml.safe_dump(out, sys.stdout, sort_keys=False)
