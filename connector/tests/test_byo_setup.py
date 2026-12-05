"""BYO kit: ``hermes hq setup`` (dry-run by default, ``--apply`` writes). Temp HERMES_HOME only."""
from __future__ import annotations

import argparse
import hashlib
import io
import os
from pathlib import Path

import pytest
from conftest import CONNECTOR_DIR, write_config

from hermes_hq_connector import cli, cli_setup
from hermes_hq_connector.config import config_findings, has_errors, load_settings

ALLOWLIST = CONNECTOR_DIR.parent / "dev-backend" / "00-hq-allowlist.caddy"
HOST = "hq.example.com"
ROOT_SECRET = "sk-root-FAKE-7f3a9c1e5b"
PROFILE_SECRET = "sk-alice-FAKE-0d2e4c6a8b"
ROOT_CONFIG = f"""\
# operator comment, must survive
model:
  provider: openrouter
  api_key: {ROOT_SECRET}   # inline comment
dashboard:
  host: 127.0.0.1
"""
ALICE_CONFIG = f"""\
voice:
  client_direct: true
model:
  api_key: {PROFILE_SECRET}
"""
BOB_CONFIG = "agent:\n  max_turns: 30\n"


@pytest.fixture
def byo(hermes_home, tmp_path, monkeypatch):
    """A BYO-shaped home: root + two profiles, a secret in root and alice, nothing configured for HQ."""
    write_config(hermes_home, ROOT_CONFIG)
    write_config(hermes_home / "profiles" / "alice", ALICE_CONFIG)
    write_config(hermes_home / "profiles" / "bob", BOB_CONFIG)
    edge = tmp_path / "edge"
    edge.mkdir()
    monkeypatch.chdir(edge)
    return hermes_home


def run(argv):
    parser = argparse.ArgumentParser(prog="hermes hq")
    cli.setup_parser(parser)
    args = parser.parse_args(["setup", *argv])
    out = io.StringIO()
    rc = cli.handle(args, out=out)
    return rc, out.getvalue()


def snapshot(*roots: Path) -> dict:
    snap = {}
    for root in roots:
        for p in sorted(root.rglob("*")):
            snap[str(p)] = p.read_bytes() if p.is_file() else "<dir>"
    return snap


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_cfg(path: Path) -> dict:
    from utils import fast_safe_load
    return fast_safe_load(path.read_text(encoding="utf-8")) or {}


def backups(home: Path) -> list[Path]:
    return sorted(home.rglob("config.yaml.bak-hq-*"))


def test_dry_run_writes_nothing(byo, tmp_path):
    before = snapshot(tmp_path)
    rc, out = run(["--host", HOST])
    assert rc == 0, out
    assert snapshot(tmp_path) == before
    assert "DRY-RUN" in out
    assert "hq.public_origin: unset -> https://hq.example.com" in out
    assert "voice.client_direct: (current value differs) -> false" in out  # alice
    assert "00-hq-allowlist.caddy: new file" in out and f"sha256 {sha(ALLOWLIST)}" in out
    assert not (byo / "hq").exists() and not (byo / "profiles" / "alice" / "hq").exists()


def test_apply_sets_keys_backs_up_and_passes_the_self_check(byo, tmp_path):
    originals = {p: p.read_bytes() for p in byo.rglob("config.yaml")}
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    root = read_cfg(byo / "config.yaml")
    assert root["hq"] == {"public_origin": f"https://{HOST}", "deployment": "selfhosted", "require_confirmation": True}
    assert root["voice"]["client_direct"] is False
    assert root["dashboard"] == {"host": "127.0.0.1", "public_url": f"https://{HOST}"}
    assert "hq" in root["plugins"]["enabled"]
    assert root["model"]["api_key"] == ROOT_SECRET  # untouched
    text = (byo / "config.yaml").read_text()
    assert "# operator comment, must survive" in text and "# inline comment" in text
    for name in ("alice", "bob"):
        cfg = read_cfg(byo / "profiles" / name / "config.yaml")
        assert cfg["voice"]["client_direct"] is False and "hq" in cfg["plugins"]["enabled"]
        assert "hq" not in cfg
    assert read_cfg(byo / "profiles" / "bob" / "config.yaml")["agent"] == {"max_turns": 30}

    # One timestamped 0600 backup per changed file, holding the original bytes.
    baks = backups(byo)
    assert len(baks) == 3
    for bak in baks:
        original = bak.with_name("config.yaml")
        assert bak.read_bytes() == originals[original]
        assert (bak.stat().st_mode & 0o777) == 0o600

    # The connector's own start-up checks now pass (no `hermes_version` / client_direct / public_url errors).
    settings = load_settings()
    findings = config_findings(settings)
    assert findings == [], findings  # no errors, and no BYO-S12 dogfood warning either
    assert settings.public_origin == f"https://{HOST}" and settings.require_confirmation and settings.selfhosted


def test_dogfood_and_confirmation_off_are_corrected(byo):
    """BYO-5/BYO-6: a copied agentbox-style config is moved to selfhosted with confirmation on."""
    write_config(byo, ROOT_CONFIG + "hq:\n  deployment: dogfood\n  require_confirmation: false\n")
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert "hq.deployment: (current value differs) -> selfhosted" in out
    assert "hq.require_confirmation: (current value differs) -> true" in out
    assert read_cfg(byo / "config.yaml")["hq"]["deployment"] == "selfhosted"
    assert not has_errors(config_findings(load_settings()))


def test_edge_files_allowlist_byte_identical_and_site_block(byo, tmp_path):
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    edge = tmp_path / "edge"
    assert sorted(p.name for p in edge.iterdir()) == ["00-hq-allowlist.caddy", f"hq-{HOST}.caddy"]
    emitted = edge / "00-hq-allowlist.caddy"
    assert sha(emitted) == sha(ALLOWLIST)
    assert emitted.read_bytes() == ALLOWLIST.read_bytes()
    site = (edge / f"hq-{HOST}.caddy").read_text()
    assert f"\n{HOST} {{\n" in site
    assert f"\timport hq_allowlist 127.0.0.1:9119 {HOST}\n" in site
    assert "\timport hq_headers\n" in site and f"\timport hq_log hq-{HOST}-access.log\n" in site
    body = site.split(f"{HOST} {{", 1)[1]
    for banned in ("basic_auth", "log_credentials", "reverse_proxy", "handle", "respond"):
        assert banned not in body, banned


def test_apply_is_idempotent(byo, tmp_path):
    rc, _ = run(["--host", HOST, "--apply"])
    assert rc == 0
    after_first = snapshot(tmp_path)
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert snapshot(tmp_path) == after_first  # no rewrite, no new backup
    assert out.count(": no changes") == 3 and "wrote:" not in out and "backup:" not in out
    assert "already up to date" in out


def test_out_of_range_hermes_is_refused_and_nothing_is_written(byo, tmp_path, monkeypatch):
    before = snapshot(tmp_path)
    for version in ("0.24.0", "0.23.0", "0.22.1", "1.0.0", "unknown"):
        monkeypatch.setattr(cli_setup, "hermes_version", lambda v=version: v)
        rc, out = run(["--host", HOST, "--apply"])
        assert rc == 2, out
        assert f"this Hermes is version {version}" in out and ">=0.23.4,<0.24" in out
        assert "Nothing was changed" in out
        assert snapshot(tmp_path) == before


def test_existing_secret_values_never_appear_in_output(byo, tmp_path, capfd):
    """BYO-11. Existing values that differ are never echoed either (any key may hold a secret).
    The ONE exception (Anton N2): the host of an existing dashboard.public_url, printed only on the
    site-block line because it is written into that file. It is a validated hostname (N3), never a
    user, path or query."""
    write_config(byo, ROOT_CONFIG.replace("  host: 127.0.0.1\n", "  host: 127.0.0.1\n  public_url: https://kept-dash.example.org\n")
                 + "hq:\n  public_origin: https://old-SECRETISH.example\n")
    for argv in (["--host", HOST], ["--host", HOST, "--apply"], ["--host", HOST, "--apply"]):
        rc, out = run(argv)
        assert rc == 0, out
        captured = capfd.readouterr()
        for text in (out, captured.out, captured.err):
            assert ROOT_SECRET not in text and PROFILE_SECRET not in text
            assert "SECRETISH" not in text
        shown = [line for line in out.splitlines() if "kept-dash.example.org" in line]
        assert shown == [f"  hq-{HOST}.caddy: {line.split(': ', 1)[1]}" for line in shown] and len(shown) == 1, shown
        assert shown[0].endswith("with Host kept-dash.example.org")


def test_unparseable_config_is_refused_without_echoing_it(byo, tmp_path, capfd):
    bad = f"model:\n  api_key: {ROOT_SECRET}\n  - broken: [\n"
    write_config(byo / "profiles" / "alice", bad)
    before = snapshot(tmp_path)
    rc, out = run(["--host", HOST, "--apply"])
    captured = capfd.readouterr()
    assert rc == 2 and "cannot be read or parsed" in out and "Nothing was changed" in out
    for text in (out, captured.out, captured.err):
        assert ROOT_SECRET not in text
    assert snapshot(tmp_path) == before


def test_setup_never_pairs(byo, tmp_path, monkeypatch):
    from hermes_hq_connector import pairing, store

    def boom(*a, **k):
        raise AssertionError("setup must never create a pairing")

    monkeypatch.setattr(store.Store, "create_pairing", boom)
    monkeypatch.setattr(pairing, "pairing_uri", boom)
    monkeypatch.setattr(pairing, "render_qr_terminal", boom)
    for argv in (["--host", HOST], ["--host", HOST, "--apply"]):
        rc, out = run(argv)
        assert rc == 0, out
        assert out.rstrip().endswith(cli_setup.PAIR_LAST_LINE)
        assert "hq-pair:" not in out and "\u2588" not in out and "Or enter manually" not in out
        assert "pair_redeem" not in out and "Pair a phone with" not in out
    assert not (byo / "hq").exists()  # no device table, no audit log
    src = Path(cli_setup.__file__).read_text(encoding="utf-8")
    for needle in ("create_pairing", "pairing_uri", "render_qr", "from .pairing", "_pair("):
        assert needle not in src, needle


def test_managed_deployment_is_never_loosened(byo):
    write_config(byo, ROOT_CONFIG + "hq:\n  deployment: managed\n")
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert read_cfg(byo / "config.yaml")["hq"]["deployment"] == "managed"
    assert "managed is never loosened" in out


def test_existing_dashboard_url_is_kept_and_used_as_upstream_host(byo, tmp_path):
    write_config(byo, ROOT_CONFIG.replace("  host: 127.0.0.1\n", "  host: 127.0.0.1\n  public_url: https://ai.example.org\n"))
    rc, out = run(["--host", HOST, "--dashboard-url", "https://other.example.net", "--upstream", "10.0.0.5:9119", "--apply"])
    assert rc == 0, out
    assert read_cfg(byo / "config.yaml")["dashboard"]["public_url"] == "https://ai.example.org"
    assert "--dashboard-url ignored" in out and "ai.example.org" not in out.split("Edge")[0]
    site = (tmp_path / "edge" / f"hq-{HOST}.caddy").read_text()
    assert "\timport hq_allowlist 10.0.0.5:9119 ai.example.org\n" in site


@pytest.mark.parametrize("public_url", [
    "https://dash.example.org}\n\timport evil\n{",   # newline + braces (urlsplit drops the newline)
    "https://dash example.org",                        # space: a second Caddyfile argument
    "https://dash.example.org{",
    "https://dash.example.org}",
    "https://dash.example.org\"",
    "https://[2001:db8::1]",                           # IPv6 literal: brackets refused
    "https://dash.example.org:99999",
])
def test_n3_dashboard_host_is_validated_before_it_reaches_caddy(byo, tmp_path, public_url):
    """Anton N3: an injection-shaped dashboard.public_url is refused in plain words; nothing written."""
    import json  # a JSON string is a valid YAML double-quoted scalar, escapes included
    write_config(byo, ROOT_CONFIG.replace("  host: 127.0.0.1\n",
                                          f"  host: 127.0.0.1\n  public_url: {json.dumps(public_url)}\n"))
    before = snapshot(tmp_path)
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 2, out
    assert ("not a plain hostname" in out or "not a usable https origin" in out), out
    assert "Nothing was changed" in out and "evil" not in out
    assert snapshot(tmp_path) == before
    assert not list((tmp_path / "edge").iterdir())


@pytest.mark.parametrize("flag", ["https://dash example.org", "https://dash.example.org}"])
def test_n3_dashboard_url_flag_is_validated_too(byo, tmp_path, flag):
    before = snapshot(tmp_path)
    rc, out = run(["--host", HOST, "--dashboard-url", flag, "--apply"])
    assert rc == 2 and ("not a plain hostname" in out or "must be an https origin" in out), out
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize("netloc, ok", [
    ("dash.example.org", True), ("dash.example.org:8443", True), ("10.0.0.5:9119", True), ("dashboard", True),
    ("dash example.org", False), ("dash.example.org}", False), ("a{b}.org", False), ("dash.example.org\n}", False),
    ("[2001:db8::1]", False), ("dash.example.org:0", False), ("dash.example.org:65536", False),
    ("Dash.Example.org", False), ("-dash.example.org", False), ("", False), ("dash.example.org:", False),
])
def test_n3_validate_dashboard_host_fullmatch(netloc, ok):
    if ok:
        assert cli_setup.validate_dashboard_host(netloc) == netloc
    else:
        with pytest.raises(cli_setup.SetupError) as exc:
            cli_setup.validate_dashboard_host(netloc)
        assert netloc.strip() == "" or netloc not in str(exc.value)
        with pytest.raises(cli_setup.SetupError):
            cli_setup.site_block(HOST, "127.0.0.1:9119", netloc)


def test_n6_dry_run_writes_no_bytecode(byo, monkeypatch):
    """Anton N6: modules imported during a dry-run write no __pycache__; --apply leaves the flag alone."""
    import sys
    seen = []
    real = cli_setup.build_plan
    monkeypatch.setattr(cli_setup, "build_plan", lambda a: (seen.append(sys.dont_write_bytecode), real(a))[1])
    monkeypatch.setattr(sys, "dont_write_bytecode", False)
    rc, out = run(["--host", HOST])
    assert rc == 0, out
    assert seen == [True] and sys.dont_write_bytecode is False
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert seen == [True, False]


def test_dashboard_url_flag_used_when_unset(byo, tmp_path):
    rc, out = run(["--host", HOST, "--dashboard-url", "https://dash.example.net/", "--apply"])
    assert rc == 0, out
    assert read_cfg(byo / "config.yaml")["dashboard"]["public_url"] == "https://dash.example.net"
    assert "hq_allowlist 127.0.0.1:9119 dash.example.net\n" in (tmp_path / "edge" / f"hq-{HOST}.caddy").read_text()


def test_profiles_subset_still_sets_client_direct_everywhere(byo):
    rc, out = run(["--host", HOST, "--profiles", "alice", "--apply"])
    assert rc == 0, out
    alice = read_cfg(byo / "profiles" / "alice" / "config.yaml")
    bob = read_cfg(byo / "profiles" / "bob" / "config.yaml")
    assert "hq" in alice["plugins"]["enabled"]
    assert "plugins" not in bob and bob["voice"]["client_direct"] is False
    assert "hq" in read_cfg(byo / "config.yaml")["plugins"]["enabled"]  # the dashboard needs it


def test_plugin_removed_from_disabled_list(byo):
    write_config(byo, ROOT_CONFIG + "plugins:\n  enabled: [other]\n  disabled: [hq, legacy]\n")
    rc, out = run(["--host", HOST, "--profiles", "none", "--apply"])
    assert rc == 0, out
    plugins = read_cfg(byo / "config.yaml")["plugins"]
    assert plugins == {"enabled": ["other", "hq"], "disabled": ["legacy"]}


@pytest.mark.parametrize("argv, message", [
    (["--host", "https://hq.example.com"], "--host must be a plain public hostname"),
    (["--host", "hq.example.com:8443"], "--host must be a plain public hostname"),
    (["--host", "10.1.2.3"], "--host must be a plain public hostname"),
    (["--host", HOST, "--dashboard-url", "http://dash.example.com"], "--dashboard-url must be an https origin"),
    (["--host", HOST, "--dashboard-url", "https://127.0.0.1"], "--dashboard-url must be an https origin"),
    (["--host", HOST, "--profiles", "carol"], "do not exist"),
    (["--host", HOST, "--upstream", "nope"], "--upstream must be host:port"),
])
def test_bad_arguments_are_refused_without_writing(byo, tmp_path, argv, message):
    before = snapshot(tmp_path)
    rc, out = run([*argv, "--apply"])
    assert rc == 2 and message in out, out
    assert snapshot(tmp_path) == before


def test_loopback_public_url_blocks_setup(byo, tmp_path):
    write_config(byo, ROOT_CONFIG.replace("  host: 127.0.0.1\n", "  host: 127.0.0.1\n  public_url: https://localhost\n"))
    before = snapshot(tmp_path)
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 2 and "dashboard.public_url is set but is not a usable https origin" in out
    assert snapshot(tmp_path) == before


def test_changed_edge_file_is_backed_up_not_clobbered(byo, tmp_path):
    edge = tmp_path / "edge"
    (edge / "00-hq-allowlist.caddy").write_bytes(b"# stale allowlist\n")
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert sha(edge / "00-hq-allowlist.caddy") == sha(ALLOWLIST)
    baks = list(edge.glob("00-hq-allowlist.caddy.bak-hq-*"))
    assert len(baks) == 1 and baks[0].read_bytes() == b"# stale allowlist\n"


def test_creates_root_config_when_missing(hermes_home, tmp_path, monkeypatch):
    (hermes_home / "config.yaml").unlink()
    monkeypatch.chdir(tmp_path)
    rc, out = run(["--host", HOST, "--apply"])
    assert rc == 0, out
    assert "(new file)" in out
    assert read_cfg(hermes_home / "config.yaml")["hq"]["public_origin"] == f"https://{HOST}"
    assert (os.stat(hermes_home / "config.yaml").st_mode & 0o077) == 0
