"""Static checks on the managed-tenant template (R-TENANT-1, addendum 2 SR-28c/d/f/h/i/j).

They fail bin/ci if the compose template, the Dockerfiles or the edge allowlist lose a
containment condition. The running tenant is checked by bin/tenant-check, not here.
"""
from __future__ import annotations

import hashlib
import re
import subprocess
from pathlib import Path

import pytest
import yaml

T = Path(__file__).resolve().parents[1]
REPO = T.parents[1]
FIVE = {"CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"}
# addendum-1 allowlist v1.5 (company-repo origin/master security/deliverables/2026-11-hq-media-delivery/,
# v1.2 + v1.3 + v1.4 + v1.5)
ALLOWLIST_V15_SHA256 = "a20d3421f217fe056ecf94f6665c8d5f2e3e6d1c8a60be400f4f62cb46ceddfb"
HERMES_DIGEST = "sha256:ef0650d523ee1b5ab32c779acabc446d9936869a9932591553688a62bcf0c42f"


@pytest.fixture(scope="module")
def compose() -> dict:
    return yaml.safe_load((T / "compose.yaml").read_text())


def test_no_forbidden_keys_anywhere(compose):
    for name, s in compose["services"].items():
        for k in ("ports", "network_mode", "pid", "ipc", "userns_mode", "devices", "privileged_mode"):
            assert k not in s, f"{name}: {k} is forbidden"
        assert s.get("privileged") is False, f"{name}: privileged must be explicitly false"
        assert "no-new-privileges:true" in s.get("security_opt", []), name
        assert s.get("cap_drop") == ["ALL"], name
        for v in s.get("volumes", []):
            assert isinstance(v, dict) and v["type"] == "volume", f"{name}: only named volumes, got {v}"
            assert "docker.sock" not in str(v)
        assert s.get("mem_limit") and s.get("memswap_limit") == s.get("mem_limit"), f"{name}: no swap"
        assert s.get("cpus") and s.get("pids_limit"), name
        assert s["logging"]["options"] == {"max-size": "10m", "max-file": "3"}, name
        assert s.get("restart") == "unless-stopped", name
    assert list(compose["networks"]) == ["hqt"], "one declared network only (plus Coolify's own)"
    for name, s in compose["services"].items():
        nets = s.get("networks")
        assert list(nets) == ["hqt"], f"{name}: only the pinned hqt network (never `coolify`)"


def _tenantlib():
    import importlib.util
    spec = importlib.util.spec_from_file_location("_tenantlib_t", T / "bin" / "_tenantlib.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ENV_RE = re.compile(r"\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}")


def render_compose(env: dict) -> dict:
    """compose.yaml with `docker compose`'s own interpolation applied (the subset this file uses:
    ${VAR}, ${VAR:-default}, ${VAR:?message}). Coolify renders the file the same way at deploy time."""
    def sub(m):
        name, op, arg = m.group(1), m.group(2), m.group(3)
        if name in env:
            return env[name]
        if op == "-":
            return arg
        if op == "?":
            raise KeyError(f"{name}: {arg}")
        return ""
    return yaml.safe_load(ENV_RE.sub(sub, (T / "compose.yaml").read_text()))


def plan_envs(slug: str, net_id: int) -> tuple[dict, dict]:
    L = _tenantlib()
    plan = L.network_plan(slug, net_id)
    env = {"HQ_TENANT_HOST": f"{slug}.invalid", "HQ_TENANT_UID": "20001"}
    env.update(L.plan_envs(slug, plan))
    return plan, env


def test_network_block_has_no_tenant_literals():
    body = "\n".join(ln for ln in (T / "compose.yaml").read_text().splitlines()
                     if not ln.lstrip().startswith("#"))
    for literal in ("10.201.", "hqt0", "hqt-tenant", "000000000000000000000000", "198.51.100.10"):
        assert literal not in body, f"compose.yaml still hard-codes {literal}: a second tenant on the host collides on it"


@pytest.mark.parametrize("slug,net_id", [("ayandas-salon", 0), ("plover", 1), ("a-second-shop", 2), ("x" * 41, 126)])
def test_compose_network_comes_from_the_tenant_plan(slug, net_id):
    plan, env = plan_envs(slug, net_id)
    c = render_compose(env)
    net = c["networks"]["hqt"]
    assert net["name"] == plan["stack_net"] and net["driver"] == "bridge"
    assert net["driver_opts"] == {"com.docker.network.bridge.name": plan["stack_bridge"]}
    assert "enable_ipv6" not in net and "internal" not in net
    assert net["ipam"]["config"] == [{"subnet": plan["stack_subnet"], "ip_range": plan["stack_ip_range"],
                                      "gateway": plan["stack_gateway"]}]
    assert c["services"]["hermes"]["networks"] == {"hqt": {"ipv4_address": plan["hermes_ip"]}}
    for svc in ("edge", "stub-llm"):
        assert list(c["services"][svc]["networks"]) == ["hqt"], svc


def test_net_id_zero_is_the_live_single_tenant_unchanged(compose):
    """The tenant deployed before t_404e34cf keeps its exact addressing: redeploying it must not try to
    create a second network for 10.201.1.0/24 next to the one already on the host."""
    plan, env = plan_envs("ayandas-salon", 0)
    c = render_compose(env)
    net = c["networks"]["hqt"]
    assert (net["name"], net["driver_opts"]["com.docker.network.bridge.name"]) == ("hqt-tenant", "hqt0")
    assert net["ipam"]["config"] == [{"subnet": "10.201.1.0/24", "ip_range": "10.201.1.128/25",
                                      "gateway": "10.201.1.1"}]
    assert c["services"]["hermes"]["networks"] == {"hqt": {"ipv4_address": "10.201.1.10"}}
    assert (plan["coolify_subnet"], plan["coolify_bridge"]) == ("10.201.2.0/24", "hqt0c")


def test_two_tenants_never_share_a_name_bridge_subnet_or_address():
    import ipaddress
    a, _ = plan_envs("ayandas-salon", 0)
    b, _ = plan_envs("plover", 1)
    assert a["stack_net"] != b["stack_net"]
    assert a["stack_bridge"] != b["stack_bridge"] and a["coolify_bridge"] != b["coolify_bridge"]
    for k in ("stack_net", "stack_bridge", "coolify_bridge", "stack_subnet", "coolify_subnet", "hermes_ip",
              "stack_gateway", "stack_ip_range"):
        assert a[k] != b[k], k
    for k in ("stack_bridge", "coolify_bridge"):
        assert len(a[k]) <= 15 and len(b[k]) <= 15, (k, a[k], b[k])
    assert not ipaddress.ip_network(a["stack_subnet"]).overlaps(ipaddress.ip_network(b["stack_subnet"]))
    assert not ipaddress.ip_network(a["coolify_subnet"]).overlaps(ipaddress.ip_network(b["coolify_subnet"]))
    assert ipaddress.ip_address(b["hermes_ip"]) in ipaddress.ip_network(b["stack_subnet"])


def test_firewall_unit_names_no_tenant():
    unit = (T / "systemd" / "hq-tenant-firewall.service").read_text()
    env = re.search(r'^Environment=HQT_ARGS="([^"]+)"$', unit, re.M).group(1)
    for literal in ("10.201.", "hqt0", "000000000000000000000000", "198.51.100.10", "ayandas"):
        assert literal not in unit, f"the unit still hard-codes {literal}"
    assert "--conf /etc/hq-tenant-firewall/tenants.conf" in env
    assert "ExecStop=/usr/local/sbin/hq-tenant-firewall-coolify.sh --remove $HQT_ARGS" in unit
    for k in ("After=docker.service", "PartOf=docker.service", "WantedBy=docker.service",
              "Type=oneshot", "RemainAfterExit=yes"):
        assert k in unit, k


def test_firewall_script_only_touches_its_own_chains():
    import subprocess
    p = T / "bin" / "tenant-firewall-coolify.sh"
    subprocess.run(["bash", "-n", str(p)], check=True)
    raw = p.read_text()
    src = "\n".join(ln for ln in raw.splitlines() if not ln.lstrip().startswith("#"))
    # never flush/delete/policy-change a chain it does not own; jumps only via -I/-D/-C into INPUT/DOCKER-USER
    assert not re.search(r"-(F|X|P|Z)\s+(INPUT|OUTPUT|FORWARD|DOCKER\S*)\b", src)
    assert not re.search(r"\b(iptables|ip6tables)(-restore|-save)?\s+(-t\s+\w+\s+)?-F\s*$", src, re.M)
    assert "-t nat" not in src and "-t mangle" not in src and "-t raw" not in src
    for c in re.findall(r"\$IP6?T -[FX] \"?\$?(c|tgt)\"?", src):
        assert c in ("c",), f"flush/delete only inside the loop over our own chain list, got {c}"
    blocked = re.search(r"^BLOCKED=\((.*?)\)", raw, re.M | re.S).group(1).split()
    assert blocked == ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
                       "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4"]
    assert "ESTABLISHED,RELATED -j RETURN" in src and src.count("-j LOG") == 3 and "-m limit" in src


def test_firewall_script_is_registry_driven_not_tenant_literal():
    """t_404e34cf: the tenant list is data (--conf), never a literal, and every chain is per tenant."""
    raw = (T / "bin" / "tenant-firewall-coolify.sh").read_text()
    src = "\n".join(ln for ln in raw.splitlines() if not ln.lstrip().startswith("#"))
    for literal in ("10.201.", "hqt0", "000000000000000000000000", "198.51.100.10", "ayandas"):
        assert literal not in src, f"the script still hard-codes {literal}"
    assert "--conf) CONF=" in src and "FIREWALL_CONF" not in src
    # one chain set per tenant, named from its allocation index
    for chain in ("HQT${n}-IN", "HQT${n}-FWD", "HQT${n}-DROP-IN", "HQT${n}-DROP-FWD", "HQT${n}6-DROP"):
        assert chain in src, chain
    # sources come from the registry arrays, never from a single $HERMES_IP, and each tenant's jumps
    # are emitted per index (jumps_v4_of "$i"), so one tenant is reconciled without the other
    assert "HERMES_IP" not in src
    assert "T_IP[i]}/32 -j HQT${n}-IN" in src and "T_CSUB[i]} -j HQT${n}-FWD" in src
    for fn in ("v4_chains_of", "v6_chains_of", "jumps_v4_of", "jumps_v6_of", "rules_v4_of",
               "rules_v6_of", "remove_tenant_rules"):
        assert f"{fn}()" in src, f"{fn} must exist: reconcile is per tenant"
    # apply must leave an unchanged tenant alone, and only ever rebuild the one that differs
    apply_body = src.split("apply_rules()", 1)[1].split("\nstatus()", 1)[0]
    assert "prune_stale" in apply_body and "tenant_intact \"$i\"" in apply_body
    assert apply_body.index("tenant_intact") < apply_body.index("remove_tenant_rules")
    assert "remove_rules   # rebuild from scratch" not in apply_body
    # the fingerprint that decides it covers the tenant's whole rule set plus its jumps
    assert "rules_v4_of \"$1\"; rules_v6_of \"$1\"; jumps_v4_of \"$1\"; jumps_v6_of \"$1\"" in src
    # the DROP is inside each tenant's own chain, so a co-tenant's 10.201.x is covered by 10.0.0.0/8
    assert "HQT${n}-FWD -d $d -j HQT${n}-DROP-FWD" in src
    # removal sweeps only our prefix (chains of a tenant dropped from the conf), and retries because a
    # chain cannot be deleted while another chain still jumps to it
    assert "drop_chains_by_prefix()" in src
    assert r"^-N \(HQT[0-9]\{1,3\}-[A-Z-]\{1,18\}\)$" in src and r"^-N \(HQT[0-9]\{1,3\}6-DROP\)$" in src
    assert 'drop_chains_by_prefix "$keep"' in src and 'drop_chains_by_prefix ""' in src


def test_broker_443_is_a_conf_field_not_a_host_local_patch():
    """t_f90ac756. The old single-tenant script had a host-only `--broker-443`; on prod it reached the
    host through a systemd drop-in overriding HQT_ARGS, which the conf-driven unit cannot carry (unknown
    args die). The G4 hermes -> host:443 allowance is therefore a per-tenant conf field, default off,
    rendered from the registry, and it must sit inside the tenant's own INPUT chain before its DROP."""
    raw = (T / "bin" / "tenant-firewall-coolify.sh").read_text()
    src = "\n".join(ln for ln in raw.splitlines() if not ln.lstrip().startswith("#"))
    assert "--broker-443" not in src and "--broker-443)" not in raw, \
        "the exemption is not a command-line option any more: tenants come from --conf"
    assert "allow_host_443" in src and "allow_host_443=(yes|no)" in src
    rule = 'echo "HQT${n}-IN -s ${T_IP[i]}/32 -d ${HOST_IP}/32 -p tcp -m tcp --dport 443 -j RETURN"'
    assert rule in src, "the exemption must be one source, one destination, tcp/443 only"
    in_chain = src.split("rules_v4_of() {", 1)[1].split("rules_v6_of() {", 1)[0]
    assert in_chain.index("--dport 443") < in_chain.index('echo "HQT${n}-IN -j HQT${n}-DROP-IN"'), \
        "the RETURN must come before the tenant's DROP, or it never fires"
    assert '[[ ${T_H443[$1]} == yes ]]' in src, "per tenant, from the conf line"
    # rendered from the operator's registry, default off, and the script and renderer use one field name
    conf_src = (T / "bin" / "tenant-firewall-conf").read_text()
    assert "allow_host_443=" in conf_src and "t.get('allow_host_443')" in conf_src
    assert '${f[9]:-allow_host_443=no}' in src, "a 9-field conf (the old rendering) must default to off"
    assert "'yes' if t.get('allow_host_443') else 'no'" in conf_src


def test_hermes_profile(compose):
    h = compose["services"]["hermes"]
    assert set(h["cap_add"]) == FIVE
    assert (h["mem_limit"], h["memswap_limit"], h["cpus"], h["pids_limit"]) == ("1g", "1g", 0.5, 512)
    env = h["environment"]
    assert env["S6_BEHAVIOUR_IF_STAGE2_FAILS"] == "2"
    assert env["HERMES_UID"].startswith("${HQ_TENANT_UID") and "10000" not in env["HERMES_UID"]
    assert [v["target"] for v in h["volumes"]] == ["/opt/data"]
    assert h["build"]["dockerfile"] == "deploy/tenant/Dockerfile"


def test_only_edge_and_stub_have_no_caps(compose):
    for name in ("edge", "stub-llm"):
        s = compose["services"][name]
        assert "cap_add" not in s and s.get("read_only") is True and s.get("user") == "65534:65534", name


def test_no_secret_values_or_allow_all_in_environment(compose):
    for name, s in compose["services"].items():
        for k, v in (s.get("environment") or {}).items():
            assert not re.search(r"ALLOW_ALL_USERS|BASIC_AUTH", k), f"{name}: {k}"
            if re.search(r"(?i)key|token|secret|passw", k):
                assert re.fullmatch(r"\$\{[A-Z_]+:-\}", str(v)), f"{name}: {k} must be a bare ${{VAR:-}} reference"
    raw = (T / "compose.yaml").read_text()
    assert "sk-or-" not in raw


def test_hermes_dockerfile_pinned_and_in_connector_range():
    df = (T / "Dockerfile").read_text()
    froms = re.findall(r"^FROM\s+(\S+)", df, re.M)
    assert froms == [f"nousresearch/hermes-agent:v0.23.4@{HERMES_DIGEST}"]
    assert not re.search(r"^\s*(ARG|ENV)\s", df, re.M), "no ARG/ENV in the tenant image"
    plugin = yaml.safe_load((REPO / "connector/hq/plugin.yaml").read_text())
    assert plugin["requires_hermes"] == ">=0.23.4,<0.24"


def test_edge_dockerfile_pinned_and_allowlist_is_v15():
    df = (T / "edge/Dockerfile").read_text()
    assert re.findall(r"^FROM\s+(\S+)", df, re.M)[0].startswith("caddy:2.11.2-alpine@sha256:")
    got = hashlib.sha256((T / "edge/00-hq-allowlist.caddy").read_bytes()).hexdigest()
    assert got == ALLOWLIST_V15_SHA256, "the allowlist must be addendum-1 v1.5 byte-for-byte (SA-9)"
    # The only build-time change: buffer request bodies so the caps answer 413 deterministically.
    seds = [ln for ln in df.splitlines() if "00-hq-allowlist.caddy" in ln and "sed " in ln]
    assert len(seds) == 1 and "request_buffers 256KB" in seds[0]
    assert df.count("sed ") == 1, "no other edit of the reviewed allowlist"
    # The second (and last) build-time change: the declared-length 413 pre-check.
    awks = [ln for ln in df.splitlines() if ln.startswith("RUN") and "awk " in ln]
    assert awks == ["RUN awk -f /etc/caddy/cap-precheck.awk /etc/caddy/00-hq-allowlist.caddy > /tmp/al.caddy \\"]


def test_cap_precheck_adds_one_413_per_cap_and_changes_nothing_else():
    src = (T / "edge/00-hq-allowlist.caddy").read_text()
    out = subprocess.run(
        ["awk", "-f", str(T / "edge/cap-precheck.awk"), str(T / "edge/00-hq-allowlist.caddy")],
        capture_output=True, text=True, check=True,
    ).stdout
    caps = re.findall(r"^\t\trequest_body \{\n\t\t\tmax_size (\d+)(KB|MB)$", src, re.M)
    assert len(caps) == 16
    cl = r"\{http\.request\.header\.Content-Length\}"
    over = rf"{cl} != \"\" && int\({cl}\) > (\d+)"
    added = re.findall(
        rf"^\t\t@hq_cap_(\d+) expression `{over}`\n"
        rf"(?:\t\t@hq_drain_\1 expression `{cl} != \"\" && int\({cl}\) > (\d+) && int\({cl}\) <= 512000`\n"
        r"\t\tvars @hq_drain_\1 hq_drain \"\{http\.request\.body\}\"\n)?"
        r"\t\trespond @hq_cap_\1 413\n"
        r"\t\trequest_body \{\n\t\t\tmax_size (\d+)(KB|MB)$",
        out, re.M,
    )
    assert len(added) == 16
    drains = 0
    for (_, limit, dlimit, num, unit), (cnum, cunit) in zip(added, caps):
        # Same bytes as Caddy's request_body (go-humanize: KB = 1000, MB = 1000000).
        assert (num, unit) == (cnum, cunit)
        assert int(limit) == int(num) * (1000 if unit == "KB" else 1000000)
        # Drain only caps below the 512000-byte bound (all but the 36 MB audio upload), same limit.
        assert (dlimit != "") == (int(limit) < 512000)
        if dlimit:
            drains += 1
            assert dlimit == limit
    assert drains == 15
    # Removing the inserted lines gives back the reviewed file byte-for-byte.
    stripped = re.sub(
        r"^\t\t(@hq_(cap|drain)_\d+ expression .*|vars @hq_drain_\d+ .*|respond @hq_cap_\d+ 413)\n",
        "", out, flags=re.M,
    )
    assert stripped == src


def test_caddyfile_site_matches_addendum2_shape():
    c = (T / "edge/Caddyfile").read_text()
    body = "\n".join(ln for ln in c.splitlines() if not ln.strip().startswith("#"))
    assert "import hq_allowlist hermes:9119 {$HQ_TENANT_HOST}" in body
    assert "import hq_headers" in body and "import hq_log" in body
    assert "basic_auth" not in body and "log_credentials" not in body
    assert body.count("reverse_proxy") == 0, "only the reviewed snippet may proxy"
    assert "admin off" in body


def test_team_bundle_has_no_answer_key():
    assert not list((T / "teams").rglob("answer_key"))
    ignore = (T / "Dockerfile.dockerignore").read_text().splitlines()
    assert ignore[ignore.index("*") if "*" in ignore else 0] == "*"


def test_scripts_never_print_key_material():
    for p in (T / "bin").iterdir():
        if p.is_file() and p.name != "test":
            src = p.read_text()
            assert not re.search(r"(print|write)\([^)]*(\{key\}|[(,]\s*key\s*[,)])", src), f"{p.name} may print a key"
            assert "api_token" not in src or p.name == "_tenantlib.py"


def test_edge_log_format_has_no_body_or_vars_and_never_logs_credentials():
    """C4: the access log drops credentials; it must never gain a vars/body field."""
    src = (T / "edge/00-hq-allowlist.caddy").read_text()
    log = src[src.index("(hq_log) {"):]
    log = log[: log.index("\n}\n")]
    fmt = log[log.index("format filter {"):]
    for forbidden in ("vars", "request>body", "request_body", ">body"):
        assert forbidden not in fmt, f"the access log must never carry a body ({forbidden})"
    for p in (T / "edge/00-hq-allowlist.caddy", T / "edge/Caddyfile"):
        body = "\n".join(ln for ln in p.read_text().splitlines() if not ln.lstrip().startswith("#"))
        assert "log_credentials" not in body, f"{p.name}: log_credentials must stay unset (SA-7)"


def test_no_prod_host_identifier_is_a_code_default():
    """hq-oss port: the tenant host and its Coolify server are env/registry, never literals."""
    files = [p for p in (T / "bin").iterdir() if p.is_file()]
    files += [T / "edge" / "Dockerfile", T / "compose.yaml", T / "systemd" / "hq-tenant-firewall.service"]
    for p in files:
        src = p.read_text()
        for literal in ("198.51.100.10", "555555555555555555555555"):
            assert literal not in src, f"{p.relative_to(T)} hard-codes {literal}"


def test_ssh_target_fails_closed_without_registry_or_env(monkeypatch):
    L = _tenantlib()
    monkeypatch.delenv("HQ_TENANT_SSH", raising=False)
    with pytest.raises(SystemExit):
        L.ssh_target({})
    assert L.ssh_target({"ssh": "root@example.invalid"}) == "root@example.invalid"
    monkeypatch.setenv("HQ_TENANT_SSH", "root@env.invalid")
    assert L.ssh_target({}) == "root@env.invalid"


def test_tenant_new_server_comes_from_env_or_flag():
    src = (T / "bin" / "tenant-new").read_text()
    assert 'os.environ.get("HQ_COOLIFY_SERVER_UUID")' in src and 'os.environ.get("HQ_SERVER_IP")' in src
    assert "required=SERVER_UUID is None" in src and "required=SERVER_IP is None" in src


def test_no_empty_lists_coolify_cannot_render(compose):
    # Coolify 4.5.3 turns `command: []` into an invalid value and the build fails before it starts.
    for name, svc in compose["services"].items():
        for k in ("command", "entrypoint"):
            assert svc.get(k, None) != [], f"{name}.{k} is an empty list"
