"""Per-tenant network allocation (card t_404e34cf): N tenants share one host.

Covers the three things that made the second tenant impossible: the address/bridge/name plan, the
allocation that decides it, and the firewall input rendered from the registry. Everything here is
offline (no Docker, no ssh); the two-tenant coexistence proof is tests/firewall-coolify/run.sh.
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import subprocess
import sys
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

import pytest

T = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(T / "bin"))
import _tenantlib as L  # noqa: E402

SCRIPT = T / "bin" / "tenant-firewall-coolify.sh"


def load_script(name: str, path: Path):
    loader = SourceFileLoader(name, str(path))
    mod = module_from_spec(spec_from_loader(name, loader))
    loader.exec_module(mod)
    return mod


# ------------------------------------------------------------------ the plan

@pytest.mark.parametrize("net_id", [0, 1, 2, 9, 63, 126])
def test_plan_is_disjoint_valid_and_legible(net_id):
    p = L.network_plan("some-shop", net_id)
    a, b = 2 * net_id + 1, 2 * net_id + 2
    assert p["stack_subnet"] == f"10.201.{a}.0/24" and p["coolify_subnet"] == f"10.201.{b}.0/24"
    assert p["stack_gateway"] == f"10.201.{a}.1" and p["hermes_ip"] == f"10.201.{a}.10"
    assert p["stack_bridge"] == f"hqt{net_id}" and p["coolify_bridge"] == f"hqt{net_id}c"
    assert len(p["stack_bridge"]) <= 15 and len(p["coolify_bridge"]) <= 15
    net = ipaddress.ip_network(p["stack_subnet"])
    assert ipaddress.ip_address(p["hermes_ip"]) in net
    assert ipaddress.ip_address(p["stack_gateway"]) in net
    assert ipaddress.ip_address(p["hermes_ip"]) not in ipaddress.ip_network(p["stack_ip_range"]), \
        "the dynamic pool must not hand out hermes's address"
    assert not ipaddress.ip_network(p["stack_subnet"]).overlaps(ipaddress.ip_network(p["coolify_subnet"]))


def test_every_pair_of_plans_is_disjoint():
    plans = [L.network_plan(f"shop-{n}", n) for n in range(0, 20)]
    for key in ("stack_subnet", "coolify_subnet"):
        for i, a in enumerate(plans):
            for b in plans[i + 1:]:
                assert not ipaddress.ip_network(a[key]).overlaps(ipaddress.ip_network(b[key])), (key, a, b)
    for key in ("stack_bridge", "coolify_bridge", "hermes_ip", "stack_net", "stack_gateway", "stack_ip_range"):
        vals = [p[key] for p in plans]
        assert len(set(vals)) == len(vals), key


def test_out_of_range_ids_and_bad_slugs_are_refused():
    for bad in (-1, 127, 300):
        with pytest.raises(SystemExit):
            L.network_plan("some-shop", bad)
    with pytest.raises(SystemExit):
        L.network_plan("Bad_Slug", 1)


def test_plan_for_keeps_a_recorded_plan_and_defaults_old_records_to_zero():
    t = {"slug": "plover", "net": L.network_plan("plover", 3)}
    assert L.plan_for(t)["net_id"] == 3
    old = {"slug": "ayandas-salon"}            # written before t_404e34cf: the only tenant on its host
    assert L.plan_for(old) == L.network_plan("ayandas-salon", 0)


def test_plan_envs_are_exactly_what_compose_reads():
    p = L.network_plan("plover", 1)
    env = L.plan_envs("plover", p)
    assert env["HQ_TENANT_SLUG"] == "plover"
    for k, v in (("HQ_TENANT_HERMES_IP", p["hermes_ip"]), ("HQ_TENANT_SUBNET", p["stack_subnet"]),
                 ("HQ_TENANT_STACK_NET", p["stack_net"]), ("HQ_TENANT_STACK_BRIDGE", p["stack_bridge"]),
                 ("HQ_TENANT_IP_RANGE", p["stack_ip_range"]), ("HQ_TENANT_GATEWAY", p["stack_gateway"])):
        assert env[k] == v, k
    assert "HQ_TENANT_COOLIFY_BRIDGE" not in env, "the Coolify side of the plan is firewall input, not compose"
    # every one of those names is actually referenced by the template (HQ_TENANT_SLUG is informational:
    # it names the tenant in Coolify's env list; the network name carries the slug itself)
    compose = (T / "compose.yaml").read_text()
    for k in env:
        if k == "HQ_TENANT_SLUG":
            continue
        assert "${" + k in compose, k


# ------------------------------------------------------------------ allocation

def _reg(tmp_path, monkeypatch):
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    return tmp_path


def test_allocation_hands_out_the_lowest_free_index_per_host(tmp_path, monkeypatch):
    _reg(tmp_path, monkeypatch)
    L.save({"slug": "ayandas-salon", "server_ip": "10.9.9.9"})                   # legacy, no net block
    L.save({"slug": "plover", "server_ip": "10.9.9.9", "net": L.network_plan("plover", 1)})
    L.save({"slug": "elsewhere", "server_ip": "10.8.8.8", "net": L.network_plan("elsewhere", 2)})
    assert L.allocate_net_id("third-shop", "10.9.9.9") == 2     # 0 is the legacy tenant, 1 is plover
    assert L.allocate_net_id("third-shop", "10.8.8.8") == 1     # other host, its own table
    assert L.allocate_net_id("brand-new", "10.9.9.9") == 2
    assert L.allocate_net_id("plover", "10.9.9.9") == 1, "a tenant's own index is not in its way"
    for n in range(1, 127):
        L.save({"slug": f"shop-{n}", "server_ip": "10.7.7.7", "net": L.network_plan(f"shop-{n}", n)})
    with pytest.raises(SystemExit):
        L.allocate_net_id("one-too-many", "10.7.7.7")


# ------------------------------------------------------------------ Coolify network, pre-created
#
# The second tenant's live failures (NET-r "default route via 10.0.14.1", NET-0 "network ... not
# internal") were not a compose bug: Coolify creates its stack network from its own pool when it does
# not exist yet, and 10.0.14.0/24 is neither internal nor pinned. So the network has to exist before the
# first deploy, in exactly the shape the firewall script makes.

class _FakeSsh:
    """Stands in for L.ssh: records the remote commands, answers inspect with `shape`."""

    def __init__(self, shape: str = ""):
        self.shape = shape
        self.calls: list[str] = []

    def __call__(self, t, remote, **kw):
        self.calls.append(remote)
        return type("R", (), {"stdout": (self.shape + "\n").encode()})()


def test_coolify_net_is_created_internal_with_the_tenant_plan(monkeypatch):
    t = {"slug": "plover", "app_uuid": "1111111111111111111111", "net": L.network_plan("plover", 1)}
    fake = _FakeSsh("")
    monkeypatch.setattr(L, "ssh", fake)
    assert L.ensure_coolify_net(t) == "created"
    create = [c for c in fake.calls if c.startswith("docker network create")][0]
    assert "--internal" in create and "--attachable" in create
    assert "--subnet 10.201.4.0/24" in create
    assert "com.docker.network.bridge.name=hqt1c" in create
    assert "hq.tenant.created-by=tenant-firewall-coolify" in create
    assert create.rstrip().endswith("1111111111111111111111")
    # the exact same shape the bash firewall script makes
    bash = (T / "bin" / "tenant-firewall-coolify.sh").read_text()
    assert ("docker network create --driver bridge --internal --attachable --subnet" in bash)
    assert ('-o "com.docker.network.bridge.name=$bridge"' in bash)
    assert L.coolify_net_create_args(t["net"], "x")[4:9] == [
        "bridge", "--internal", "--attachable", "--subnet", t["net"]["coolify_subnet"]]


def test_coolify_net_present_is_a_no_op_and_a_foreign_shape_is_refused(monkeypatch):
    t = {"slug": "plover", "app_uuid": "u1", "net": L.network_plan("plover", 1)}
    fake = _FakeSsh("true 10.201.4.0/24 hqt1c")
    monkeypatch.setattr(L, "ssh", fake)
    assert L.ensure_coolify_net(t) == "present"
    assert not [c for c in fake.calls if c.startswith("docker network create")]
    # what Coolify made by itself on the prod host before this fix
    monkeypatch.setattr(L, "ssh", _FakeSsh("false 10.0.14.0/24 br-9d1c2"))
    with pytest.raises(SystemExit) as e:
        L.ensure_coolify_net(t)
    assert "Stop the app in Coolify" in str(e.value.code)


def test_tenant_new_creates_the_network_before_it_deploys():
    src = (T / "bin" / "tenant-new").read_text()
    assert src.index("L.ensure_coolify_net(") < src.index("dep = L.deploy("), \
        "the internal network must exist before the first deploy, or Coolify makes it from its pool"


# ------------------------------------------------------------------ firewall input

def conf(tmp_path, tenants, name="tenants.conf"):
    p = tmp_path / name
    p.write_text("# test\n" + "\n".join(tenants) + "\n")
    return p


def row(slug, net_id):
    p = L.network_plan(slug, net_id)
    return (f"{p['net_id']} {slug} {p['hermes_ip']} {p['stack_subnet']} {p['stack_gateway']} "
            f"{p['stack_ip_range']} {p['stack_bridge']},{p['coolify_bridge']} "
            f"uuid-{slug} {p['coolify_subnet']}")


def print_rules(path, *extra):
    return subprocess.run(["bash", str(SCRIPT), "--print", "--conf", str(path),
                           "--host-ip", "203.0.113.9", *extra], capture_output=True, text=True)


def test_two_tenants_get_two_independent_rule_sets(tmp_path):
    p = conf(tmp_path, [row("ayandas-salon", 0), row("plover", 1)])
    r = print_rules(p)
    assert r.returncode == 0, r.stderr
    out = r.stdout
    for n in (0, 1):
        for chain in (f"HQT{n}-IN", f"HQT{n}-FWD", f"HQT{n}-DROP-IN", f"HQT{n}-DROP-FWD", f"HQT{n}6-DROP"):
            assert f"-N {chain}" in out, chain
    # each tenant's jumps key on ITS own source, never the other's
    assert "-I INPUT 1 -s 10.201.1.10/32 -j HQT0-IN" in out
    assert "-I INPUT 1 -s 10.201.3.10/32 -j HQT1-IN" in out
    assert "-I INPUT 1 -s 10.201.2.0/24 -j HQT0-IN" in out
    assert "-I INPUT 1 -s 10.201.4.0/24 -j HQT1-IN" in out
    assert "10.201.3.10/32 -j HQT0" not in out and "10.201.1.10/32 -j HQT1" not in out
    # intra-tenant RETURNs are scoped to the tenant's own subnets: nothing of B appears in A's chain
    a_chain = [ln for ln in out.splitlines() if "-A HQT0-" in ln and " -A HQT0-" in ln]
    b_chain = [ln for ln in out.splitlines() if " -A HQT1-" in ln]
    assert a_chain and b_chain
    assert not [ln for ln in a_chain if "10.201.3." in ln or "10.201.4." in ln or "hqt1" in ln]
    assert not [ln for ln in b_chain if "10.201.1." in ln or "10.201.2." in ln or "hqt0" in ln]
    # ... and a co-tenant's address still hits the DROP, through 10.0.0.0/8 (10.201.x is inside it)
    for n in (0, 1):
        assert f"-A HQT{n}-FWD -d 10.0.0.0/8 -j HQT{n}-DROP-FWD" in out
        assert f"-A HQT{n}-FWD -d 203.0.113.9/32 -j HQT{n}-DROP-FWD" in out
        assert f"-A HQT{n}-FWD -m conntrack --ctorigdst 10.0.0.0/8 -j HQT{n}-DROP-FWD" in out


def test_broker_443_is_per_tenant_optional_and_before_the_drop(tmp_path):
    """t_f90ac756: the G4 hermes->host:443 exemption is a per-tenant conf field, not a host-local flag.

    The old single-tenant script carried `--broker-443` and the prod host kept it alive with a systemd
    drop-in that overrode HQT_ARGS; the conf-driven unit cannot carry that, so the allowance has to be
    expressible in the conf, per tenant, and ABSENT for tenants that do not ask.
    """
    p = conf(tmp_path, [row("ayandas-salon", 0), row("plover", 1) + " allow_host_443=yes"])
    r = print_rules(p)
    assert r.returncode == 0, r.stderr
    out = r.stdout
    lines = out.splitlines()
    rule = "-A HQT1-IN -s 10.201.3.10/32 -d 203.0.113.9/32 -p tcp -m tcp --dport 443 -j RETURN"
    assert f"iptables -w 10 {rule}" in lines
    # the other tenant does not have the exemption: its INPUT chain still ends in the DROP
    assert not [ln for ln in lines if "HQT0-" in ln and "--dport 443" in ln]
    # exactly one destination, one protocol, one tenant: nothing else may leak the exemption
    assert len([ln for ln in lines if "--dport 443" in ln]) == 1
    # ordering inside HQT1-IN: replies, then the exemption, then the DROP. Order is the whole point.
    i_est = next(i for i, ln in enumerate(lines) if "HQT1-IN" in ln and "ESTABLISHED,RELATED" in ln)
    i_ret = next(i for i, ln in enumerate(lines) if ln == f"iptables -w 10 {rule}")
    i_drop = next(i for i, ln in enumerate(lines) if ln.endswith("-A HQT1-IN -j HQT1-DROP-IN"))
    assert i_est < i_ret < i_drop
    # the header says which tenant has it (operators read this before applying)
    assert "host:443 allow yes" in out and "host:443 allow no" in out


def test_broker_443_is_off_for_a_conf_that_does_not_mention_it(tmp_path):
    """A conf rendered before the field existed (9 fields) must keep producing exactly today's rules."""
    p = conf(tmp_path, [row("ayandas-salon", 0), row("plover", 1)])
    r = print_rules(p)
    assert r.returncode == 0, r.stderr
    assert "--dport 443" not in r.stdout
    assert "host:443 allow yes" not in r.stdout


def test_broker_443_is_validated_before_anything_is_touched(tmp_path):
    for name, extra in {"bad value": " allow_host_443=maybe",
                        "bare yes": " yes",
                        "old flag name": " broker-443=yes",
                        "eleven fields": " allow_host_443=yes extra"}.items():
        r = print_rules(conf(tmp_path, [row("plover", 1) + extra], f"{name.replace(' ', '-')}.conf"))
        assert r.returncode == 2, (name, r.returncode, r.stdout[:200])
        assert "tenant-firewall-coolify:" in r.stderr, name


def test_conf_is_validated_before_anything_is_touched(tmp_path):
    bad = {
        "duplicate net id": [row("ayandas-salon", 0), row("plover", 0)],
        "duplicate hermes ip": [row("ayandas-salon", 0),
                                row("plover", 1).replace("10.201.3.10", "10.201.1.10")],
        "overlapping subnets": [row("ayandas-salon", 0),
                                row("plover", 1).replace("10.201.3.0/24", "10.201.1.0/24")],
        "hermes outside its subnet": [row("plover", 1).replace("10.201.3.10", "10.201.1.10")],
        "eight fields": [row("plover", 1).rsplit(" ", 1)[0]],
        "bad bridge": [row("plover", 1).replace("hqt1,hqt1c", "hqt-tenant-bridge-1,hqt1c")],
        "bad net id": [row("plover", 1).replace("1 plover", "127 plover")],
        "no tenants": [],
    }
    for name, rows in bad.items():
        r = print_rules(conf(tmp_path, rows, f"{name.replace(' ', '-')}.conf"))
        assert r.returncode == 2, (name, r.returncode, r.stdout[:200])
        assert "tenant-firewall-coolify:" in r.stderr, name


def test_apply_remove_and_status_refuse_to_guess_without_a_conf(tmp_path):
    r = subprocess.run(["bash", str(SCRIPT), "--print", "--conf", str(tmp_path / "nope.conf"),
                        "--host-ip", "203.0.113.9"], capture_output=True, text=True)
    assert r.returncode == 2 and "no tenant registry" in r.stderr


# ------------------------------------------------------------------ --status
#
# `--status` is the documented operator check (`docs/runbooks/tenant-host.md`, "Verify" and the
# one-tenant-unit upgrade), and it is the only place that says out loud whether the jumps into INPUT /
# DOCKER-USER are installed. It had no test at all (t_0cbf2383): the v4 line kept grepping the
# pre-rename chain name `-j HQT-` after every chain became `HQT<n>-IN` / `HQT<n>-FWD`, so it printed
# "(no HQT jump in INPUT)" and "(no HQT jump in DOCKER-USER)" even with the jumps live in front of it
# (evidence-2026-11-05-two-tenants.log section C shows exactly that, above `Chain HQT0-IN (2
# references)`). The expected jumps below are parsed out of `--print`, i.e. out of the same
# jumps_v4_of/jumps_v6_of the apply path uses, so a future rename fails here instead of silently
# hollowing out the check.

_FAKE_NET_TOOL = """#!/bin/sh
# answers iptables -S/-L from $FAKE_IPT_DIR/<basename>/S-<chain> and /L-<chain>; -C says "no such rule"
dir=${FAKE_IPT_DIR:?}/$(basename "$0")
while [ "${1:-}" = "-w" ]; do shift 2; done
op=${1:-}; shift || true
case $op in
  -S) [ -f "$dir/S-$1" ] && { cat "$dir/S-$1"; exit 0; }; exit 1 ;;
  -L) [ -f "$dir/L-$1" ] && { cat "$dir/L-$1"; exit 0; }; exit 1 ;;
  -C) exit 1 ;;
esac
exit 0
"""

_FAKE_DOCKER = """#!/bin/sh
# stands in for `docker network inspect`; --status only echoes it
echo "fake-docker ${*}"
"""


def _dump_rows(printed: str, tool: str, chains: tuple[str, ...]) -> list[str]:
    """The `-A <chain> ...` lines `iptables -S` would print for the jump lines `--print` shows."""
    pat = re.compile(rf"^{tool} -w \d+ -I ({'|'.join(chains)}) 1 (.+)$")
    return [f"-A {m.group(1)} {m.group(2)}" for ln in printed.splitlines() if (m := pat.match(ln))]


def status_run(tmp_path, tenants, v4=None, v4_chains=(), v6=None, v6_chains=()):
    """Run --status with iptables/ip6tables/docker faked. `v4`/`v6` are `iptables -S <chain>` dumps."""
    v4, v6 = v4 or {}, v6 or {}
    p = conf(tmp_path, [row(slug, n) for slug, n in tenants])
    fakebin, dumps = tmp_path / "fakebin", tmp_path / "ipt-dumps"
    fakebin.mkdir(exist_ok=True)
    dumps.mkdir(exist_ok=True)
    for name, body in (("iptables", _FAKE_NET_TOOL), ("ip6tables", _FAKE_NET_TOOL), ("docker", _FAKE_DOCKER)):
        f = fakebin / name
        f.write_text(body)
        f.chmod(0o755)
        if name != "docker":
            (dumps / name).mkdir(exist_ok=True)
    for chain, body in v4.items():
        (dumps / "iptables" / f"S-{chain}").write_text(body + "\n")
    for chain, body in v6.items():
        (dumps / "ip6tables" / f"S-{chain}").write_text(body + "\n")
    for chain in v4_chains:                      # our own chains: `-S` succeeds, `-L` shows counters
        (dumps / "iptables" / f"S-{chain}").write_text(f"-N {chain}\n")
        (dumps / "iptables" / f"L-{chain}").write_text(f"Chain {chain} (2 references)\n 7 588 -j DROP\n")
    for chain in v6_chains:
        (dumps / "ip6tables" / f"S-{chain}").write_text(f"-N {chain}\n")
        (dumps / "ip6tables" / f"L-{chain}").write_text(f"Chain {chain} (2 references)\n 1 84 -j DROP\n")
    env = {**os.environ, "FAKE_IPT_DIR": str(dumps), "PATH": f"{fakebin}:{os.environ['PATH']}",
           "HQT_STATE_DIR": str(tmp_path / "applied")}          # no fingerprints: rules: no
    return subprocess.run(["bash", str(SCRIPT), "--status", "--conf", str(p), "--host-ip", "203.0.113.9"],
                          capture_output=True, text=True, env=env)


def test_status_prints_the_v4_jumps_that_are_installed(tmp_path):
    tenants = [("ayandas-salon", 0), ("plover", 1)]
    printed = print_rules(conf(tmp_path, [row(s, n) for s, n in tenants]))
    assert printed.returncode == 0, printed.stderr
    v4_rows = _dump_rows(printed.stdout, "iptables", ("INPUT", "DOCKER-USER"))
    v6_rows = _dump_rows(printed.stdout, "ip6tables", ("INPUT", "DOCKER-USER"))
    assert len(v4_rows) == 8 and len(v6_rows) == 8, (v4_rows, v6_rows)     # 4 jumps x 2 tenants, v4 + v6
    chains4 = ["HQT0-IN", "HQT0-FWD", "HQT0-DROP-IN", "HQT0-DROP-FWD",
               "HQT1-IN", "HQT1-FWD", "HQT1-DROP-IN", "HQT1-DROP-FWD"]
    r = status_run(tmp_path, tenants,
                   v4={"INPUT": "-P INPUT ACCEPT\n" + "\n".join(x for x in v4_rows if "INPUT" in x),
                       "DOCKER-USER": "-N DOCKER-USER\n" + "\n".join(x for x in v4_rows if "DOCKER-USER" in x)},
                   v4_chains=chains4,
                   v6={"INPUT": "\n".join(x for x in v6_rows if "INPUT" in x),
                       "DOCKER-USER": "\n".join(x for x in v6_rows if "DOCKER-USER" in x)},
                   v6_chains=["HQT06-DROP", "HQT16-DROP"])
    assert r.returncode == 0, r.stderr
    out = r.stdout
    for row_line in v4_rows:
        assert row_line in out, f"--status hid an installed v4 jump: {row_line}"   # <-- the regression
    for target in ("-j HQT0-IN", "-j HQT0-FWD", "-j HQT1-IN", "-j HQT1-FWD"):
        assert target in out, target
    assert "(no HQT jump" not in out, "a jump is installed but --status says there is none"
    for row_line in v6_rows:
        assert row_line in out, row_line
    # our own chains are still listed with their counters (that half never broke)
    assert "Chain HQT0-DROP-IN (2 references)" in out
    assert "7 588 -j DROP" in out


def test_status_says_when_there_is_no_jump_at_all(tmp_path):
    """The other half of the fix: on a host where nothing is applied, --status must still say so."""
    r = status_run(tmp_path, [("ayandas-salon", 0)],
                   v4={"INPUT": "-P INPUT ACCEPT", "DOCKER-USER": "-N DOCKER-USER"},
                   v4_chains=["HQT0-IN", "HQT0-FWD", "HQT0-DROP-IN", "HQT0-DROP-FWD"])
    assert r.returncode == 0, r.stderr
    assert "(no HQT jump in INPUT)" in r.stdout
    assert "(no HQT jump in DOCKER-USER)" in r.stdout
    assert "(no HQT6 jump in v6 INPUT)" in r.stdout


# ------------------------------------------------------------------ conf rendering

def test_conf_renderer_emits_one_line_per_deployed_tenant(tmp_path, monkeypatch):
    tc = load_script("tenant_firewall_conf_t", T / "bin" / "tenant-firewall-conf")
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    L.save({"slug": "ayandas-salon", "server_ip": "10.9.9.9", "app_uuid": "000000"})
    L.save({"slug": "plover", "server_ip": "10.9.9.9", "app_uuid": "111111", "net": L.network_plan("plover", 1),
            "allow_host_443": True})
    L.save({"slug": "not-yet", "server_ip": "10.9.9.9"})                        # no app: skipped
    text = tc.render("10.9.9.9")
    body = [ln for ln in text.splitlines() if not ln.startswith("#")]
    assert len(body) == 2
    assert body[0].split() == ["0", "ayandas-salon", "10.201.1.10", "10.201.1.0/24", "10.201.1.1",
                               "10.201.1.128/25", "hqt0,hqt0c", "000000", "10.201.2.0/24", "allow_host_443=no"]
    assert body[1].split()[0] == "1" and body[1].split()[1] == "plover"
    assert body[1].split()[6] == "hqt1,hqt1c"
    # t_f90ac756: the G4 exemption is rendered from the tenant's own record and defaults to no
    assert body[1].split()[9] == "allow_host_443=yes" and body[0].split()[9] == "allow_host_443=no"
    # the string the script parses must be exactly 10 fields, and the script must accept it verbatim
    p = conf(tmp_path, body, "rendered.conf")
    r = print_rules(p)
    assert r.returncode == 0, r.stderr
    assert "-A HQT1-IN -s 10.201.3.10/32 -d 203.0.113.9/32 -p tcp -m tcp --dport 443 -j RETURN" in r.stdout
    assert not [ln for ln in r.stdout.splitlines() if "HQT0-" in ln and "--dport 443" in ln]
    with pytest.raises(SystemExit):
        tc.render("10.0.0.1")
