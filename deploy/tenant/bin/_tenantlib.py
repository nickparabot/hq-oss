"""Shared helpers for the deploy/tenant operator scripts (tenant-new, tenant-seed, tenant-check,
tenant-pair, tenant-backup, tenant-rm, openrouter-key).

Run by a named human operator (or, for the prod-Coolify TEST only, by Linus under t_1fe7701c).
Never by a Hermes profile, Kanban worker or cron job on a host that runs prompt-exposed agents
(addendum 2 SR-28m).

Secrets: the Coolify token, the Cloudflare token and the OpenRouter management key are read from
0600 files and only ever placed in HTTP headers. Responses are passed through `redact()` before
anything is printed. A tenant's OpenRouter key goes from the OpenRouter response straight into the
Coolify env call and is dropped; only its HASH is stored (registry file below).

Registry: ~/.config/hq-tenants/<slug>.json (0600, non-secret facts: uuids, host, uid, key hash,
DNS record id, gate results). Override the directory with HQ_TENANTS_DIR.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

CONF = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
COOLIFY_URL = os.environ.get("HQ_COOLIFY_URL", "https://coolify.ourco.example/api/v1")
COOLIFY_TOKEN_FILE = Path(os.environ.get("HQ_COOLIFY_TOKEN_FILE", CONF / "coolify" / "api_token"))
CF_TOKEN_FILE = Path(os.environ.get("HQ_CF_TOKEN_FILE", CONF / "cloudflare" / "dns-token"))
OR_MGMT_FILE = Path(os.environ.get("HQ_OPENROUTER_MGMT_FILE", CONF / "openrouter" / "management-key"))
REGISTRY = Path(os.environ.get("HQ_TENANTS_DIR", CONF / "hq-tenants"))
# Per-tenant network pin (card t_c05cd835 for the single-tenant version, t_404e34cf for this one).
# ONE host runs N tenants (D10 / R-TENANT-1): each tenant owns a disjoint /24 pair and its own bridge
# pair, all derived from its allocation index so nothing about a tenant is hard-coded in compose.yaml,
# the firewall or the systemd unit. tests/test_template.py + tests/test_network_plan.py enforce it.
FIREWALL_UNIT = "hq-tenant-firewall.service"
FIREWALL_CONF = "/etc/hq-tenant-firewall/tenants.conf"
MAX_NET_ID = 126  # 10.201.(2*126+2).0/24 = 10.201.254.0/24 is the last pair inside 10.201.0.0/16


def network_plan(slug: str, net_id: int) -> dict:
    """Addressing for one tenant on a shared tenant host.

    net_id n gets a disjoint /24 pair plus a bridge pair that is unique per tenant and <= 15 chars:
        stack  10.201.(2n+1).0/24, gateway .1, dynamic range .128/25, hermes pinned .10, bridge hqt<n>
        coolify 10.201.(2n+2).0/24 (INTERNAL, pre-created by the firewall script), bridge hqt<n>c
    n=0 is the tenant already deployed on the prod Coolify host (ayandas-salon): every value here is
    byte-identical to the old single-tenant template, including the docker network name `hqt-tenant`,
    so redeploying that tenant does not try to create a second network for 10.201.1.0/24.
    """
    if not isinstance(net_id, int) or not 0 <= net_id <= MAX_NET_ID:
        raise die(f"net id must be an integer 0..{MAX_NET_ID}")
    check_slug(slug)
    a, b = 2 * net_id + 1, 2 * net_id + 2
    return {
        "net_id": net_id,
        "stack_net": "hqt-tenant" if net_id == 0 else f"hqt-tenant-{slug}",
        "stack_bridge": f"hqt{net_id}",
        "stack_subnet": f"10.201.{a}.0/24",
        "stack_gateway": f"10.201.{a}.1",
        "stack_ip_range": f"10.201.{a}.128/25",
        "hermes_ip": f"10.201.{a}.10",
        "coolify_subnet": f"10.201.{b}.0/24",
        "coolify_bridge": f"hqt{net_id}c",
    }


def plan_for(t: dict) -> dict:
    """The plan recorded for a tenant. Records written before t_404e34cf have no `net` block: they are
    the n=0 tenant on their host (the template had exactly one), so they keep its literals."""
    if isinstance(t.get("net"), dict) and "hermes_ip" in t["net"]:
        return dict(t["net"])
    return network_plan(t["slug"], 0)


def plan_envs(slug: str, plan: dict) -> dict:
    """The runtime-only Coolify envs compose.yaml interpolates. One place, so the template cannot drift
    from the registry: `networks.hqt` reads every one of these and has no literal left."""
    return {
        "HQ_TENANT_SLUG": check_slug(slug),
        "HQ_TENANT_STACK_NET": plan["stack_net"],
        "HQ_TENANT_STACK_BRIDGE": plan["stack_bridge"],
        "HQ_TENANT_SUBNET": plan["stack_subnet"],
        "HQ_TENANT_GATEWAY": plan["stack_gateway"],
        "HQ_TENANT_IP_RANGE": plan["stack_ip_range"],
        "HQ_TENANT_HERMES_IP": plan["hermes_ip"],
    }


NET_LABEL = "hq.tenant.created-by=tenant-firewall-coolify"


def coolify_net_create_args(plan: dict, name: str) -> list[str]:
    """The one `docker network create` for a tenant's Coolify stack network.

    It must be INTERNAL: Docker then adds no default route from it, so hermes's only default route is
    its pinned stack bridge and every packet it opens beyond its own two subnets carries
    plan['hermes_ip'] as source - which is what the host firewall keys on. The failure mode found on
    the second tenant (t_404e34cf): Coolify, when the network does not exist yet, creates it itself from its pool (10.0.14.0/24 on the
    prod host), NOT internal - hermes then leaves via 10.0.14.1 (NET-r FAIL) and its network is a
    co-tenant's non-internal neighbour (NET-0 FAIL). So the network has to exist before the first
    deploy. bin/tenant-firewall-coolify.sh creates the identical shape (tests keep the two equal).
    """
    return ["docker", "network", "create", "--driver", "bridge", "--internal", "--attachable",
            "--subnet", plan["coolify_subnet"],
            "-o", f"com.docker.network.bridge.name={plan['coolify_bridge']}",
            "--label", NET_LABEL, name]


def ensure_coolify_net(t: dict, name: str | None = None) -> str:
    """Create/verify one tenant's Coolify stack network on its host, before Coolify ever deploys.

    Returns "present" or "created". Refuses (with the recovery) when the network exists in a different
    shape: that means Coolify already deployed this tenant from its pool, and only a Stop in Coolify
    removes the network so it can be re-created internal.
    """
    plan = plan_for(t)
    name = name or t["app_uuid"]
    fmt = ('{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}} '
           '{{index .Options "com.docker.network.bridge.name"}}')
    want = f"true {plan['coolify_subnet']} {plan['coolify_bridge']}"
    shape = ssh(t, f"docker network inspect -f {shlex.quote(fmt)} {shlex.quote(name)} "
                   f"2>/dev/null || true").stdout.decode().strip()
    if shape == want:
        return "present"
    if shape:
        raise die(f"network {name} exists as [{shape}], not [{want}]: Coolify created it from its own "
                  f"pool. Stop the app in Coolify (that removes the network), then re-run "
                  f"tenant-new/tenant-firewall-conf --install BEFORE starting it again")
    ssh(t, " ".join(shlex.quote(a) for a in coolify_net_create_args(plan, name)))
    return "created"


def allocate_net_id(slug: str, server_ip: str) -> int:
    """Lowest free allocation index on that host. 0 belongs to the tenant that was already there before
    per-tenant networking (a record with no `net` block), so new tenants start at 1."""
    used = set()
    if REGISTRY.exists():
        for p in REGISTRY.glob("*.json"):
            o = json.loads(p.read_text())
            if o.get("server_ip") != server_ip:
                continue
            n = (o.get("net") or {}).get("net_id")
            if o.get("slug") == slug and isinstance(n, int):
                continue                      # this tenant's own allocation is not in its way
            used.add(n if isinstance(n, int) else 0)   # no net block = the legacy n=0 occupant
    for n in range(1, MAX_NET_ID + 1):
        if n not in used:
            return n
    raise die(f"no free 10.201.x.0/24 left on {server_ip}")
SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{2,40}$")
SECRET_KEY_RE = re.compile(r"(?i)(token|secret|password|passwd|api_?key|private|value|real_value|_url$|^key$)")


class OpError(SystemExit):
    pass


def die(msg: str) -> "OpError":
    return OpError(f"refusing: {msg}")


def redact(obj):
    """Copy of obj with every secret-looking field replaced. Use before ANY print of an API reply."""
    if isinstance(obj, dict):
        return {k: ("<redacted>" if SECRET_KEY_RE.search(str(k)) and v not in (None, "", [], {}) else redact(v))
                for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact(x) for x in obj]
    return obj


def read_secret(path: Path) -> str:
    if not path.exists():
        raise die(f"{path} not found")
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        raise die(f"{path} is mode {oct(mode)}; must be 0600")
    return path.read_text().strip()


def http(method: str, url: str, token: str, body=None, timeout: int = 60) -> tuple[int, Any]:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            status = r.status
    except urllib.error.HTTPError as e:
        raw, status = e.read(), e.code
    try:
        return status, json.loads(raw or b"null")
    except ValueError:
        return status, {"raw": raw[:300].decode(errors="replace")}


# ---------------------------------------------------------------- Coolify

def capi(method: str, path: str, body=None) -> tuple[int, Any]:
    return http(method, COOLIFY_URL + path, read_secret(COOLIFY_TOKEN_FILE), body)


def capi_ok(method: str, path: str, body=None, ok=(200, 201)) -> Any:
    st, b = capi(method, path, body)
    if st not in ok:
        raise OpError(f"Coolify {method} {path} -> {st}: {json.dumps(redact(b))[:600]}")
    return b


def set_envs(app_uuid: str, envs: dict[str, str], *, shown_once: frozenset = frozenset()) -> None:
    """Create/update app envs as RUNTIME-ONLY (never build-time: a build-time secret is baked into
    the image). New keys: POST then PATCH (single POST rows come out build-time, Coolify 4.5.x)."""
    existing = {e["key"] for e in capi_ok("GET", f"/applications/{app_uuid}/envs") if not e.get("is_preview")}
    for k in envs:
        if k not in existing:
            capi_ok("POST", f"/applications/{app_uuid}/envs",
                    {"key": k, "value": envs[k], "is_literal": True, "is_preview": False,
                     "is_shown_once": k in shown_once})
    capi_ok("PATCH", f"/applications/{app_uuid}/envs/bulk", {"data": [
        {"key": k, "value": v, "is_literal": True, "is_preview": False, "is_buildtime": False,
         "is_runtime": True, "is_shown_once": k in shown_once} for k, v in envs.items()]})


def env_flags(app_uuid: str) -> list[dict]:
    """Key + flags only (values never leave this function)."""
    return [{"key": e["key"], "buildtime": e.get("is_buildtime"), "runtime": e.get("is_runtime"),
             "preview": e.get("is_preview"), "shown_once": e.get("is_shown_once")}
            for e in capi_ok("GET", f"/applications/{app_uuid}/envs")]


def force_runtime_only(app_uuid: str) -> list[str]:
    """Compose magic envs land build-time on Coolify 4.5.x. Re-send every non-preview row as
    runtime-only with its current value. Returns the keys that were build-time."""
    rows = [e for e in capi_ok("GET", f"/applications/{app_uuid}/envs") if not e.get("is_preview")]
    bad = [e for e in rows if e.get("is_buildtime") or not e.get("is_runtime")]
    if bad:
        fix = [e for e in bad if e.get("value") is not None]  # shown-once values read back null
        if fix:
            capi_ok("PATCH", f"/applications/{app_uuid}/envs/bulk", {"data": [
                {"key": e["key"], "value": e["value"], "is_literal": True, "is_preview": False,
                 "is_buildtime": False, "is_runtime": True, "is_shown_once": bool(e.get("is_shown_once"))}
                for e in fix]})
    return [e["key"] for e in bad]


def deploy(app_uuid: str, wait: bool = True, timeout: int = 1500) -> str:
    b = capi_ok("POST", f"/deploy?uuid={app_uuid}&force=false")
    dep = b["deployments"][0]["deployment_uuid"]
    if not wait:
        return dep
    t0 = time.time()
    while time.time() - t0 < timeout:
        st, d = capi("GET", f"/deployments/{dep}")
        status = (d or {}).get("status") if isinstance(d, dict) else None
        if status and status not in ("queued", "in_progress"):
            if status != "finished":
                raise OpError(f"deployment {dep} ended {status}")
            return dep
        time.sleep(10)
    raise OpError(f"deployment {dep} still running after {timeout}s")


# ---------------------------------------------------------------- Cloudflare DNS

def cf(method: str, path: str, body=None) -> Any:
    st, b = http(method, "https://api.cloudflare.com/client/v4" + path, read_secret(CF_TOKEN_FILE), body)
    if st not in (200, 201) or not (isinstance(b, dict) and b.get("success")):
        raise OpError(f"Cloudflare {method} {path} -> {st}: {json.dumps(redact(b))[:400]}")
    return b["result"]


def cf_zone_id(host: str) -> str:
    parts = host.split(".")
    for i in range(len(parts) - 1):
        name = ".".join(parts[i:])
        res = cf("GET", f"/zones?name={name}")
        if res:
            return res[0]["id"]
    raise OpError(f"no Cloudflare zone for {host}")


# ---------------------------------------------------------------- OpenRouter management

OR_BASE = "https://openrouter.ai/api/v1/keys"


def orapi(method: str, path: str = "", body=None) -> Any:
    st, b = http(method, OR_BASE + path, read_secret(OR_MGMT_FILE), body)
    if st not in (200, 201):
        raise OpError(f"OpenRouter {method} /keys{path} -> {st}: {json.dumps(redact(b))[:400]}")
    return b


OR_API = "https://openrouter.ai/api/v1"


def orv1(method: str, path: str, body=None) -> Any:
    """Any other management route (/guardrails..., /endpoints/zdr). Same key, same redaction."""
    st, b = http(method, OR_API + path, read_secret(OR_MGMT_FILE), body)
    if st not in (200, 201):
        raise OpError(f"OpenRouter {method} {path} -> {st}: {json.dumps(redact(b))[:400]}")
    return b


# ---------------------------------------------------------------- registry + host access

def check_slug(slug: str) -> str:
    if not SLUG_RE.match(slug):
        raise die("slug must be 3-41 chars, lowercase letters, digits and dashes")
    return slug


def load(slug: str) -> dict:
    p = REGISTRY / f"{check_slug(slug)}.json"
    if not p.exists():
        raise die(f"no tenant {slug!r} in {REGISTRY}")
    return json.loads(p.read_text())


def save(t: dict) -> None:
    REGISTRY.mkdir(parents=True, exist_ok=True)
    os.chmod(REGISTRY, 0o700)
    p = REGISTRY / f"{t['slug']}.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(t, indent=2, sort_keys=True) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


def ssh_target(t: dict) -> str:
    """The tenant's ssh target: the registry record, else HQ_TENANT_SSH. Never a built-in host."""
    target = t.get("ssh") or os.environ.get("HQ_TENANT_SSH")
    if not target:
        raise die("no ssh target: set \"ssh\" in the tenant registry or HQ_TENANT_SSH")
    return target


def ssh(t: dict, remote: str, *, tty: bool = False, input_bytes: bytes | None = None,
        check: bool = True, timeout: int = 600) -> subprocess.CompletedProcess:
    args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"] + (["-t"] if tty else []) + [ssh_target(t), remote]
    if tty:
        return subprocess.run(args, check=check)
    return subprocess.run(args, input=input_bytes, capture_output=True, check=check, timeout=timeout)


def container(t: dict, service: str = "hermes") -> str:
    """Running container of this tenant's compose service (by Coolify's labels, never by guess)."""
    q = (f"docker ps --filter label=coolify.applicationUuid={t['app_uuid']} "
         f"--filter label=com.docker.compose.service={service} --format '{{{{.Names}}}}'")
    names = ssh(t, q).stdout.decode().split()
    if len(names) != 1:
        raise OpError(f"expected one running {service} container for {t['slug']}, found {names}")
    return names[0]


def dexec(t: dict, cmd: str, *, user: str = "hermes", service: str = "hermes", check: bool = True,
          input_bytes: bytes | None = None, timeout: int = 600) -> subprocess.CompletedProcess:
    c = container(t, service)
    i = "-i " if input_bytes is not None else ""
    remote = f"docker exec {i}-u {shlex.quote(user)} -e HOME=/opt/data {c} sh -c {shlex.quote(cmd)}"
    return ssh(t, remote, check=check, input_bytes=input_bytes, timeout=timeout)


def out(obj) -> None:
    print(json.dumps(redact(obj), indent=2, sort_keys=True))


def main_guard(fn):
    def run():
        try:
            sys.exit(fn(sys.argv[1:]) or 0)
        except OpError as e:
            print(e.code if isinstance(e.code, str) else str(e), file=sys.stderr)
            sys.exit(1)
    return run
