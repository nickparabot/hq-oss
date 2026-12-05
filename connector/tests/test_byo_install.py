"""BYO kit: ``connector/install.sh`` (POSIX sh) against a temp HERMES_HOME and a fake ``hermes``.

The fake ``hermes`` logs every invocation. ``--version`` answers with $FAKE_HERMES_VERSION;
``plugins enable|disable`` edit nothing (logged only); ``hq ...`` runs the REAL connector CLI
in-process on the test interpreter, so install.sh -> ``hermes hq setup`` is exercised end to end.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import CONNECTOR_DIR, PLUGIN_DIR, write_config

INSTALL = CONNECTOR_DIR / "install.sh"
ALLOWLIST = CONNECTOR_DIR.parent / "dev-backend" / "00-hq-allowlist.caddy"
SH = shutil.which("dash") or "/bin/sh"  # dash when present: proves POSIX sh, not bash
HOST = "hq.example.com"
SECRET = "sk-install-FAKE-31415926"

HQ_SHIM = """\
import argparse, importlib, importlib.util, sys
from pathlib import Path
plugin = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("hq_plugin_shim", plugin / "__init__.py",
                                              submodule_search_locations=[str(plugin)])
mod = importlib.util.module_from_spec(spec); sys.modules["hq_plugin_shim"] = mod
spec.loader.exec_module(mod); mod._core()
cli = importlib.import_module("hermes_hq_connector.cli")
parser = argparse.ArgumentParser(prog="hermes hq"); cli.setup_parser(parser)
sys.exit(cli.handle(parser.parse_args(sys.argv[2:]), out=sys.stdout))
"""

FAKE_HERMES = """\
#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$1" in
  --version) printf 'Hermes Agent v%s (2026.9.24) \\302\\267 stable \\302\\267 local 3b42157858\\n' "$FAKE_HERMES_VERSION"; exit 0 ;;
  plugins) exit 0 ;;
  hq) shift; exec "$FAKE_PY" "$FAKE_SHIM" "$HERMES_HOME/plugins/hq" "$@" ;;
esac
echo "fake hermes: unexpected $*" >&2; exit 9
"""


@pytest.fixture
def kit(hermes_home, tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (bindir / "hermes").write_text(FAKE_HERMES)
    (bindir / "hermes").chmod(0o755)
    shim = tmp_path / "hq_shim.py"
    shim.write_text(HQ_SHIM)
    write_config(hermes_home, f"model:\n  api_key: {SECRET}\n")
    write_config(hermes_home / "profiles" / "alice", "voice:\n  client_direct: true\n")
    work = tmp_path / "work"
    work.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("HERMES_KANBAN", "HERMES_DELEGATED"))}
    env.update(PATH=f"{bindir}{os.pathsep}{env['PATH']}", HERMES_HOME=str(hermes_home),
               FAKE_LOG=str(tmp_path / "hermes.log"), FAKE_HERMES_VERSION="0.23.4", FAKE_PY=sys.executable,
               FAKE_SHIM=str(shim), PYTHONDONTWRITEBYTECODE="1", TMPDIR=str(tmp_path))

    class Kit:
        home = hermes_home
        log = tmp_path / "hermes.log"
        cwd = work

        def run(self, *args, version="0.23.4", extra_env=None, umask="022", drop_env=()):
            e = dict(env, FAKE_HERMES_VERSION=version, **(extra_env or {}))
            for k in drop_env:
                e.pop(k, None)
            return subprocess.run([SH, "-c", f'umask {umask}; exec "$0" "$@"', SH, str(INSTALL), *args], cwd=work,
                                  env=e, capture_output=True, text=True, timeout=180)

        def calls(self):
            return self.log.read_text().splitlines() if self.log.exists() else []

    return Kit()


def tree(root: Path) -> dict:
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(root.rglob("*"))
            if p.is_file() and "__pycache__" not in p.parts}


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def snapshot(root: Path) -> dict:
    return {str(p): (p.read_bytes() if p.is_file() else None) for p in sorted(root.rglob("*"))}


def test_range_in_install_sh_matches_the_connector():
    from hermes_hq_connector.constants import HERMES_RANGE
    text = INSTALL.read_text()
    assert f'RANGE_TEXT="{HERMES_RANGE}"' in text
    assert f'requires_hermes: "{HERMES_RANGE}"' in (PLUGIN_DIR / "plugin.yaml").read_text()
    assert text.startswith("#!/bin/sh\n")
    subprocess.run([SH, "-n", str(INSTALL)], check=True)


# BYO-1: out-of-range Hermes = plain message, exit 3, nothing written.
@pytest.mark.parametrize("version", ["0.24.0", "0.23.0", "0.22.1", "0.21.9", "1.0.0", "garbage"])
def test_out_of_range_hermes_is_refused_and_nothing_changes(kit, version):
    before = snapshot(kit.home)
    r = kit.run("--host", HOST, "--apply", version=version)
    assert r.returncode == 3, r.stdout + r.stderr
    shown = version if version != "garbage" else "unknown"
    assert f"this Hermes is version {shown}; the HQ connector supports Hermes >=0.23.4,<0.24 only" in r.stderr
    assert "Nothing was changed" in r.stderr
    assert snapshot(kit.home) == before
    assert kit.calls() == ["--version"]


def test_install_copies_root_and_profiles_with_the_allowlist_byte_identical(kit):
    r = kit.run()
    assert r.returncode == 0, r.stdout + r.stderr
    expected = tree(PLUGIN_DIR)
    for home in (kit.home, kit.home / "profiles" / "alice"):
        dst = home / "plugins" / "hq"
        got = tree(dst)
        assert {k: v for k, v in got.items() if not k.startswith("edge/")} == expected
        assert sha(dst / "edge" / "00-hq-allowlist.caddy") == sha(ALLOWLIST)
    assert "plugins enable hq" in kit.calls()
    assert not any(c.startswith("hq") for c in kit.calls())  # no --host: setup not run
    assert "Next: hermes hq setup --host" in r.stdout
    assert (kit.home / ".hq-install" / "state").read_text().splitlines() == [
        "orig . none", "orig profiles/alice none"]
    assert (os.stat(kit.home / ".hq-install").st_mode & 0o777) == 0o700


def test_byo_9_10_only_the_connector_and_never_group_or_world_writable(kit):
    r = kit.run(umask="000")
    assert r.returncode == 0, r.stderr
    for home in (kit.home, kit.home / "profiles" / "alice"):
        dst = home / "plugins" / "hq"
        paths = [dst, *dst.rglob("*")]
        assert all((p.stat().st_mode & 0o022) == 0 for p in paths), [str(p) for p in paths if p.stat().st_mode & 0o022]
        assert all(p.stat().st_uid == os.getuid() for p in paths)
        assert not list(dst.rglob("*devtoken*")) and not (home / "plugins" / "hq-a1-devtoken").exists()
    assert sorted(p.name for p in (kit.home / "plugins").iterdir()) == ["hq"]


def test_install_is_idempotent(kit):
    assert kit.run().returncode == 0
    first = snapshot(kit.home)
    r = kit.run()
    assert r.returncode == 0, r.stderr
    assert "already installed and up to date" in r.stdout
    assert snapshot(kit.home) == first
    assert not (kit.home / ".hq-install" / "backups").exists()


def test_n5_up_to_date_rerun_repairs_mode_drift(kit):
    """Anton N5: a re-run with the same kit ("up to date") still re-applies go-w (BYO-10)."""
    assert kit.run().returncode == 0
    drifted = []
    for home in (kit.home, kit.home / "profiles" / "alice"):
        dst = home / "plugins" / "hq"
        for p in (dst, dst / "plugin.yaml", dst / "edge"):
            p.chmod(p.stat().st_mode | 0o022)
            drifted.append(p)
    before = snapshot(kit.home)
    r = kit.run()
    assert r.returncode == 0, r.stdout + r.stderr
    assert "up to date: " in r.stdout and "already installed and up to date" in r.stdout
    assert snapshot(kit.home) == before  # contents unchanged, no backups
    assert not (kit.home / ".hq-install" / "backups").exists()
    for home in (kit.home, kit.home / "profiles" / "alice"):
        dst = home / "plugins" / "hq"
        bad = [str(p) for p in (dst, *dst.rglob("*")) if p.stat().st_mode & 0o022]
        assert bad == []


def test_n6_install_and_dry_run_write_no_bytecode(kit):
    """Anton N6: install.sh exports PYTHONDONTWRITEBYTECODE=1, so neither the install nor the setup
    dry-run it runs (the real connector, in a real interpreter) leaves __pycache__ under plugins/hq."""
    assert "PYTHONDONTWRITEBYTECODE=1\nexport PYTHONDONTWRITEBYTECODE" in INSTALL.read_text()
    for argv in ((), ("--host", HOST)):
        r = kit.run(*argv, drop_env=("PYTHONDONTWRITEBYTECODE",))
        assert r.returncode == 0, r.stdout + r.stderr
    assert "DRY-RUN" in r.stdout
    assert [c for c in kit.calls() if c.startswith("hq ")] == [f"hq setup --host {HOST}"]
    for home in (kit.home, kit.home / "profiles" / "alice"):
        assert list((home / "plugins" / "hq").rglob("__pycache__")) == []
        assert list((home / "plugins" / "hq").rglob("*.pyc")) == []


def test_update_backs_up_and_uninstall_restores_the_original_copy(kit):
    original = kit.home / "plugins" / "hq"
    original.mkdir(parents=True)
    (original / "plugin.yaml").write_text("name: hq\nversion: 0.0.1-old\n")
    r = kit.run()
    assert r.returncode == 0, r.stderr
    baks = list((kit.home / ".hq-install" / "backups").glob("*/hq"))
    assert len(baks) == 1 and (baks[0] / "plugin.yaml").read_text().endswith("0.0.1-old\n")
    assert (original / "edge" / "00-hq-allowlist.caddy").is_file()

    r = kit.run("--uninstall")
    assert r.returncode == 0, r.stderr
    assert (original / "plugin.yaml").read_text().endswith("0.0.1-old\n")
    assert not (original / "edge").exists()
    assert not (kit.home / "profiles" / "alice" / "plugins" / "hq").exists()
    assert not (kit.home / ".hq-install").exists()
    assert "plugins disable hq" not in kit.calls()  # root had its own copy: leave it enabled
    assert f"{kit.home}/hq (device table" in r.stdout


def test_uninstall_of_a_fresh_install_disables_and_removes(kit):
    assert kit.run("--host", HOST, "--apply").returncode == 0
    r = kit.run("--uninstall")
    assert r.returncode == 0, r.stderr
    assert "plugins disable hq" in kit.calls()
    assert not (kit.home / "plugins" / "hq").exists()
    assert "config.yaml.bak-hq-" in r.stdout  # points at setup's config backups, which it leaves
    assert kit.run("--uninstall").returncode != 0  # nothing left to uninstall


def test_host_runs_setup_dry_run_which_writes_no_config(kit):
    before = (kit.home / "config.yaml").read_bytes()
    r = kit.run("--host", HOST)
    assert r.returncode == 0, r.stderr
    assert f"hq setup --host {HOST}" in kit.calls()
    assert "DRY-RUN" in r.stdout
    assert (kit.home / "config.yaml").read_bytes() == before
    assert list(kit.cwd.iterdir()) == []


def test_host_apply_end_to_end_never_pairs_or_prints_secrets(kit):
    r = kit.run("--host", HOST, "--apply")
    assert r.returncode == 0, r.stdout + r.stderr
    from utils import fast_safe_load
    cfg = fast_safe_load((kit.home / "config.yaml").read_text())
    assert cfg["hq"]["public_origin"] == f"https://{HOST}" and cfg["voice"]["client_direct"] is False
    assert sha(kit.cwd / "00-hq-allowlist.caddy") == sha(ALLOWLIST)
    assert (kit.cwd / f"hq-{HOST}.caddy").is_file()
    assert SECRET not in r.stdout and SECRET not in r.stderr
    assert r.stdout.rstrip().endswith("run `hermes hq pair` yourself at a real terminal")
    calls = kit.calls()
    assert not any(re.match(r"^hq (pair|devices)", c) for c in calls), calls
    assert [c for c in calls if c.startswith("hq ")] == [f"hq setup --host {HOST} --apply"]


def test_no_root_or_system_paths_in_the_script():
    text = INSTALL.read_text()
    for banned in ("sudo ", "systemctl", "/etc/", "caddy reload", "hq pair\"", "hq pair "):
        code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#")
                         and "say " not in line and "die " not in line)
        assert banned not in code, banned


FAKE_DOCKER = """\
#!/bin/sh
# exec [-i] [-u USER] CONTAINER CMD... runs CMD locally; cp CONTAINER:SRC DST copies locally.
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
cmd=$1; shift
case $cmd in
  exec)
    while :; do case $1 in -i|-t) shift ;; -u) shift 2 ;; *) break ;; esac; done
    shift; exec "$@" ;;
  cp) src=${1#*:}; cp -R "$src" "$2" ;;
  *) exit 9 ;;
esac
"""


def test_docker_path_ships_the_kit_and_copies_edge_files_out(kit, tmp_path):
    docker = tmp_path / "bin" / "docker"
    docker.write_text(FAKE_DOCKER)
    docker.chmod(0o755)
    inner = tmp_path / "container-tmp" / "hq-kit"
    r = kit.run("--docker", "hermes-agent", "--host", HOST, "--apply",
                extra_env={"HQ_DOCKER_KIT_DIR": str(inner), "FAKE_DOCKER_LOG": str(tmp_path / "docker.log")})
    assert r.returncode == 0, r.stdout + r.stderr
    dlog = (tmp_path / "docker.log").read_text()
    assert "exec -i -u hermes hermes-agent" in dlog and f"exec -u hermes hermes-agent sh {inner}/install.sh" in dlog
    assert sha(kit.home / "plugins" / "hq" / "edge" / "00-hq-allowlist.caddy") == sha(ALLOWLIST)
    assert sha(kit.cwd / "00-hq-allowlist.caddy") == sha(ALLOWLIST)  # copied out of the "container"
    assert (kit.cwd / f"hq-{HOST}.caddy").is_file()
    assert not inner.exists()  # cleaned up
