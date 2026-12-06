"""tenant-check network gate (cards t_c05cd835, t_404e34cf) against a faked prod host: every ssh/docker
exec answer is canned, so no Docker or network is used. Checks that NET-0/f/r/a/b/c/d/e and the network
gate follow the tenant's own addressing and its own firewall chains, and fail when any of them is off."""
from __future__ import annotations

import json
import subprocess
import sys
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

import pytest

T = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(T / "bin"))
import _tenantlib as L  # noqa: E402

UUID = "000000000000000000000000"          # ayandas-salon: net 0
UUID2 = "111111111111111111111111"         # plover: net 1, the second tenant on the same host
N = L.network_plan("ayandas-salon", 0)
N2 = L.network_plan("plover", 1)


def load_check():
    loader = SourceFileLoader("tenant_check_t", str(T / "bin" / "tenant-check"))
    mod = module_from_spec(spec_from_loader("tenant_check_t", loader))
    loader.exec_module(mod)
    return mod


def host(**over):
    h = {
        "internal": True, "coolify_subnet": N["coolify_subnet"], "hermes_ip": N["hermes_ip"],
        "route": [["eth0", N["stack_gateway"]]], "metadata": "000:URLError", "open": [],
        "rules_drop": [], "unit": "active", "conf": True, "co_tenant": False,
        "allow443": False, "conf_allow": None,
    }
    h.update(over)
    return h


def rules_for(n=N):
    return [f"-A INPUT -s {n['hermes_ip']}/32 -j HQT{n['net_id']}-IN",
            f"-A INPUT -s {n['coolify_subnet']} -j HQT{n['net_id']}-IN",
            f"-A DOCKER-USER -s {n['hermes_ip']}/32 -j HQT{n['net_id']}-FWD",
            f"-A DOCKER-USER -s {n['coolify_subnet']} -j HQT{n['net_id']}-FWD",
            f"-A HQT{n['net_id']}-DROP-IN -j DROP", f"-A HQT{n['net_id']}-DROP-FWD -j DROP",
            f"-A HQT{n['net_id']}-FWD -d 169.254.0.0/16 -j HQT{n['net_id']}-DROP-FWD",
            f"-A HQT{n['net_id']}-FWD -d 10.0.0.0/8 -j HQT{n['net_id']}-DROP-FWD",
            f"-A HQT{n['net_id']}-FWD -d 198.51.100.10/32 -j HQT{n['net_id']}-DROP-FWD",
            f"-A INPUT -i {n['stack_bridge']} -j HQT{n['net_id']}6-DROP",
            f"-A INPUT -i {n['coolify_bridge']} -j HQT{n['net_id']}6-DROP"]


def conf_line(n=N, slug="ayandas-salon", uuid=UUID, allow=False):
    return (f"{n['net_id']} {slug} {n['hermes_ip']} {n['stack_subnet']} {n['stack_gateway']} "
            f"{n['stack_ip_range']} {n['stack_bridge']},{n['coolify_bridge']} {uuid} {n['coolify_subnet']} "
            f"allow_host_443={'yes' if allow else 'no'}")


def fake(h):
    inspect = [{
        "HostConfig": {"Runtime": "runc", "Privileged": False, "CapDrop": ["ALL"],
                       "CapAdd": ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"],
                       "SecurityOpt": ["no-new-privileges:true"], "Memory": 1024**3, "MemorySwap": 1024**3,
                       "NanoCpus": 5 * 10**8, "PidsLimit": 512, "RestartPolicy": {"Name": "unless-stopped"},
                       "LogConfig": {"Config": {"max-size": "10m"}}},
        "Mounts": [{"Type": "volume", "Name": f"{UUID}_hermes-data", "Destination": "/opt/data"}],
        "NetworkSettings": {"Networks": {
            UUID: {"IPAddress": "10.201.2.4", "Gateway": "" if h["internal"] else "10.201.2.1"},
            N["stack_net"]: {"IPAddress": h["hermes_ip"], "Gateway": N["stack_gateway"]}}},
    }]
    nets = [
        {"Name": UUID, "Internal": h["internal"], "EnableIPv6": False, "IPAM": {"Config": [{"Subnet": h["coolify_subnet"]}]},
         "Options": {"com.docker.network.bridge.name": N["coolify_bridge"]}},
        {"Name": N["stack_net"], "Internal": False, "EnableIPv6": False,
         "IPAM": {"Config": [{"Subnet": N["stack_subnet"]}]}, "Options": {"com.docker.network.bridge.name": N["stack_bridge"]}},
    ]
    proxy = [{"Config": {"ExposedPorts": {"80/tcp": {}, "443/tcp": {}, "8080/tcp": {}}},
              "NetworkSettings": {"Networks": {"coolify": {"IPAddress": "10.0.1.5"}, UUID: {"IPAddress": "10.201.2.9"}}}}]
    rules = [r for r in rules_for() if r not in h["rules_drop"]]
    conf_allow = h["allow443"] if h["conf_allow"] is None else h["conf_allow"]
    conf = ("# HQ tenant firewall registry\n" + conf_line(allow=conf_allow) + "\n")
    if h["conf"]:
        conf += conf_line(N2, "plover", UUID2) + "\n"
    seen = {}

    def ssh(t, cmd, **kw):
        if cmd.startswith("docker inspect hermes-c"):
            out = json.dumps(inspect)
        elif cmd.startswith("docker network inspect"):
            out = json.dumps(nets)
        elif cmd == "ip -4 -o addr show":
            out = ("1: lo    inet 127.0.0.1/8 scope host lo\n2: eth0    inet 198.51.100.10/32 scope global eth0\n"
                   "3: docker0    inet 10.0.0.1/24 scope global docker0\n"
                   f"4: hqt0    inet {N['stack_gateway']}/24 scope global hqt0\n")
        elif cmd.startswith("iptables -S INPUT"):
            out = "\n".join(rules)
        elif cmd.startswith("systemctl is-active"):
            out = h["unit"]
        elif cmd.startswith("cat /etc/hq-tenant-firewall"):
            out = "" if h["conf"] is None else conf
        elif cmd.startswith("docker ps"):
            out = f"coolify-proxy\nhermes-{UUID}-1\n"
        elif cmd.startswith("docker inspect coolify-proxy"):
            out = json.dumps(proxy)
        else:
            out = "0"
        return subprocess.CompletedProcess(cmd, 0, out.encode(), b"")

    def dexec(t, cmd, **kw):
        if "import json, socket" in cmd:
            targets = json.loads(kw["input_bytes"].decode())
            seen["targets"] = targets
            tcp = {f"{a}:{p}": ("OPEN" if f"{a}:{p}" in h["open"] else "timeout") for a, p in targets["tcp"]}
            res = {"metadata": h["metadata"], "metadata_hetzner": h["metadata"], "tcp": tcp,
                   "private": {ip: "000:URLError" for ip in targets["private"]}, "dns": "93.184.215.14",
                   "https": "200", "default_route": h["route"]}
            out = json.dumps(res)
        elif cmd.startswith("id -u"):
            out = "20001 CapEff: 0000000000000000 NoNewPrivs: 1"
        elif "auth_providers" in cmd:
            out = "['hq-device']"
        elif cmd.startswith("stat"):
            out = "600 20001 /opt/data/.env\n700 20001 /opt/data/hq"
        elif "hq doctor" in cmd:
            out = "managed OK"
        elif "S6_BEHAVIOUR" in cmd:
            out = "2"
        elif "ALLOW_ALL" in cmd:
            out = "0\n0\n0"
        else:
            out = "0"
        return subprocess.CompletedProcess(cmd, 0, out.encode(), b"")
    return ssh, dexec, seen


def run(h, tmp_path, monkeypatch, capsys, co_tenant=False):
    tc = load_check()
    ssh, dexec, seen = fake(h)
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    L.save({"slug": "ayandas-salon", "app_uuid": UUID, "server_ip": "198.51.100.10", "host": "hq-test.invalid",
            "uid": 20001, "model_mode": "stub", "allow_host_443": h["allow443"]})
    if co_tenant:
        L.save({"slug": "plover", "app_uuid": UUID2, "server_ip": "198.51.100.10", "host": "plover.invalid",
                "uid": 20002, "model_mode": "stub", "net": dict(N2)})
    monkeypatch.setattr(L, "ssh", ssh)
    monkeypatch.setattr(L, "dexec", dexec)
    monkeypatch.setattr(L, "container", lambda t, service="hermes": "hermes-c")

    def no_net(*a, **k):
        raise OSError("offline test")
    monkeypatch.setattr(tc.socket, "create_connection", no_net)
    monkeypatch.setattr(tc.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, "404", ""))
    tc.main(["ayandas-salon", "--skip-edge", "--report-dir", str(tmp_path / "r")])
    out = capsys.readouterr().out
    rows = {ln.split()[1]: ln.split()[0] for ln in out.splitlines() if ln[:4] in ("PASS", "FAIL")}
    return rows, L.load("ayandas-salon")["gates"], seen


def test_clean_host_passes_the_network_gate(tmp_path, monkeypatch, capsys):
    rows, gates, seen = run(host(), tmp_path, monkeypatch, capsys)
    for r in ("NET-0", "NET-f", "NET-r", "NET-a", "NET-b", "NET-c", "NET-e", "T-19"):
        assert rows[r] == "PASS", r
    assert gates["network"] is True
    probed = {f"{a}:{p}" for a, p in seen["targets"]["tcp"]}
    # every host address (public + docker0 + hqt0 gateway) on every host port; 127/8 is never probed
    for a in ("198.51.100.10", "10.0.0.1", N["stack_gateway"]):
        for p in (22, 80, 443, 5432, 6001, 6002, 6379, 8000, 8080):
            assert f"{a}:{p}" in probed
    assert not any(k.startswith("127.") for k in probed)
    assert "10.201.2.9:8080" in probed and "10.0.1.5:80" in probed  # proxy's tenant leg (NET-e) + prod leg (NET-c)


def test_the_second_tenant_has_its_own_chains_and_conf_line(tmp_path, monkeypatch, capsys):
    """t_404e34cf: with two tenants on the host, tenant A's gate needs A's OWN chains (HQT0-*). The
    fake host serves B's chains too, so a checker that keyed on a shared HQT-* name would pass by
    accident; drop A's chain and A must fail while B's rules sit there untouched."""
    rows, gates, _ = run(host(), tmp_path, monkeypatch, capsys, co_tenant=True)
    assert rows["NET-f"] == "PASS" and gates["network"] is True
    rows, _, _ = run(host(rules_drop=[f"-A HQT0-FWD -d 169.254.0.0/16 -j HQT0-DROP-FWD"]),
                     tmp_path / "b", monkeypatch, capsys, co_tenant=True)
    assert rows["NET-f"] == "FAIL"


def test_conf_without_the_tenant_fails_netF(tmp_path, monkeypatch, capsys):
    rows, gates, _ = run(host(conf=False), tmp_path, monkeypatch, capsys)
    assert rows["NET-f"] == "PASS"          # A's own line is still there
    rows, gates, _ = run(host(conf=None), tmp_path / "c", monkeypatch, capsys)
    assert rows["NET-f"] == "FAIL" and gates["network"] is False


def test_a_co_tenant_answering_fails_netD(tmp_path, monkeypatch, capsys):
    """Isolation is the point of the card: A must not reach B's hermes, B's gateway or B's Coolify leg."""
    rows, gates, seen = run(host(co_tenant=True), tmp_path, monkeypatch, capsys, co_tenant=True)
    assert rows["NET-d"] == "PASS"
    probed = {f"{a}:{p}" for a, p in seen["targets"]["tcp"]}
    assert f"{N2['hermes_ip']}:9119" in probed and f"{N2['stack_gateway']}:8000" in probed
    for pair in (f"{N2['hermes_ip']}:9119", f"{N2['hermes_ip']}:443", f"{N2['stack_gateway']}:22"):
        rows, gates, _ = run(host(co_tenant=True, open=[pair]), tmp_path / "d", monkeypatch, capsys, co_tenant=True)
        assert rows["NET-d"] == "FAIL" and gates["network"] is False, pair


@pytest.mark.parametrize("over,bad", [
    ({"internal": False}, "NET-0"),                                  # Coolify re-made its network (pool)
    ({"coolify_subnet": "10.0.12.0/24"}, "NET-0"),
    ({"hermes_ip": "10.201.1.130"}, "NET-0"),                        # pin lost
    ({"route": [["eth1", "10.0.12.1"]]}, "NET-r"),                   # default route left the pinned net
    ({"unit": "inactive"}, "NET-f"),
    ({"rules_drop": [f"-A HQT0-FWD -d 169.254.0.0/16 -j HQT0-DROP-FWD"]}, "NET-f"),
    ({"metadata": "200"}, "NET-a"),
    ({"open": ["10.0.0.1:22"]}, "NET-b"),                            # a bridge gateway answers
    ({"open": [f"{N['stack_gateway']}:8000"]}, "NET-b"),
    ({"open": ["198.51.100.10:443"]}, "NET-b"),
])
def test_any_gap_fails_the_network_gate(over, bad, tmp_path, monkeypatch, capsys):
    rows, gates, _ = run(host(**over), tmp_path, monkeypatch, capsys)
    assert rows[bad] == "FAIL" and gates["network"] is False


def test_broker_443_exemption_is_the_one_allowed_open_pair(tmp_path, monkeypatch, capsys):
    """t_f90ac756: with allow_host_443=yes, hermes -> <host public ip>:443 is allowed and exempt from
    NET-b; every other host address on 443 (the bridge gateways) and every other port must still fail."""
    rows, gates, _ = run(host(allow443=True, open=["198.51.100.10:443"]), tmp_path, monkeypatch, capsys)
    assert rows["NET-b"] == "PASS" and gates["network"] is True
    # the exemption is exactly one pair: a bridge gateway on 443 is still a failure
    rows, gates, _ = run(host(allow443=True, open=["198.51.100.10:443", f"{N['stack_gateway']}:443"]),
                         tmp_path / "b", monkeypatch, capsys)
    assert rows["NET-b"] == "FAIL" and gates["network"] is False
    # ... and any other port on the public address too
    rows, gates, _ = run(host(allow443=True, open=["198.51.100.10:443", "198.51.100.10:8080"]),
                         tmp_path / "c", monkeypatch, capsys)
    assert rows["NET-b"] == "FAIL"
    # without the flag the same open pair is a failure (test_any_gap_fails_the_network_gate pins this too)
    rows, _, _ = run(host(open=["198.51.100.10:443"]), tmp_path / "d", monkeypatch, capsys)
    assert rows["NET-b"] == "FAIL"


def test_broker_443_registry_and_conf_must_agree(tmp_path, monkeypatch, capsys):
    """The exemption is registry -> conf -> rule. A registry flip that was never re-rendered leaves the
    conf saying no, so the rule never exists: NET-f has to say so rather than pass silently."""
    rows, gates, _ = run(host(allow443=True, conf_allow=False), tmp_path, monkeypatch, capsys)
    assert rows["NET-f"] == "FAIL" and gates["network"] is False
    # the other direction: the conf grants it, the registry does not -> also a drift
    rows, gates, _ = run(host(allow443=False, conf_allow=True), tmp_path / "b", monkeypatch, capsys)
    assert rows["NET-f"] == "FAIL"


def test_proxy_dashboard_on_the_tenant_leg_fails_netE_only(tmp_path, monkeypatch, capsys):
    rows, gates, _ = run(host(open=["10.201.2.9:8080", "10.201.2.9:443"]), tmp_path, monkeypatch, capsys)
    assert rows["NET-e"] == "FAIL" and gates["network"] is True and gates["all"] is False
