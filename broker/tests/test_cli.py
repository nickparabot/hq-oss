"""The ops CLI end to end (`python -m hq_broker ...`, as `hqc` runs in the container)."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from hq_broker.identity import BEARER_RE, USER_ID_RE
from hq_broker.store import Store

BROKER = Path(__file__).resolve().parents[1]


def hqc(env: dict[str, str], *args: str) -> subprocess.CompletedProcess:
    full = {k: v for k, v in os.environ.items() if not k.startswith("HQC_")}
    full.update(env)
    full["PYTHONPATH"] = str(BROKER)
    return subprocess.run([sys.executable, "-m", "hq_broker", *args], env=full, text=True,
                          capture_output=True, timeout=30, cwd=BROKER)


def test_ops_flow(broker_env):
    r = hqc(broker_env, "check")
    assert r.returncode == 0, r.stderr
    assert "user_id_key" in r.stdout and "schema v1" in r.stdout
    key = Path(broker_env["HQC_COMPOSIO_API_KEY_FILE"]).read_text()
    assert key not in r.stdout + r.stderr

    r = hqc(broker_env, "tenant-add", "ayandas-salon", "--visa-org", "orgSalon01")
    assert r.returncode == 0, r.stderr
    user_id = r.stdout.split("user_id ")[1].strip()
    assert USER_ID_RE.fullmatch(user_id)
    assert hqc(broker_env, "tenant-add", "ayandas-salon", "--visa-org", "orgX").returncode == 2

    r = hqc(broker_env, "profile-token", "ayandas-salon", "frontdesk")
    assert r.returncode == 0, r.stderr
    bearer = r.stdout.strip()
    assert BEARER_RE.fullmatch(bearer) and "shown once" in r.stderr and bearer not in r.stderr
    r = hqc(broker_env, "profile-token", "ayandas-salon", "frontdesk")
    assert r.returncode == 2 and "rotate" in r.stderr

    r = hqc(broker_env, "rotate", "ayandas-salon", "frontdesk")
    new = r.stdout.strip()
    assert r.returncode == 0 and BEARER_RE.fullmatch(new) and new != bearer

    store = Store(broker_env["HQC_DB"])
    try:
        assert store.authenticate(bearer) is None
        assert store.authenticate(new).user_id == user_id
    finally:
        store.close()

    r = hqc(broker_env, "pause", "ayandas-salon")
    assert r.returncode == 0 and "paused" in r.stdout
    r = hqc(broker_env, "tenants")
    assert "ayandas-salon" in r.stdout and "paused" in r.stdout
    assert hqc(broker_env, "resume", "ayandas-salon").returncode == 0
    assert "on" in hqc(broker_env, "hold-all", "on").stdout
    assert "off" in hqc(broker_env, "hold-all", "off").stdout
    r = hqc(broker_env, "profiles", "ayandas-salon")
    assert "frontdesk" in r.stdout and "bearer issued" in r.stdout and new not in r.stdout
    r = hqc(broker_env, "revoke", "ayandas-salon", "frontdesk")
    assert r.returncode == 0 and "revoked" in r.stdout
    assert "no bearer" in hqc(broker_env, "profiles", "ayandas-salon").stdout


def test_cli_fails_closed_on_bad_secrets(broker_env):
    os.chmod(broker_env["HQC_COMPOSIO_API_KEY_FILE"], 0o644)
    r = hqc(broker_env, "check")
    assert r.returncode == 2 and "composio_api_key" in r.stderr and "0400" in r.stderr
    r = hqc({**broker_env, "HQC_COMPOSIO_API_KEY": "ak_inline"}, "check")
    assert r.returncode == 2 and "file mounts" in r.stderr and "ak_inline" not in r.stderr


def test_tenant_add_needs_a_strong_user_id_key(broker_env, tmp_path):
    from .conftest import write_secret

    weak = write_secret(tmp_path / "weak", b"short")
    r = hqc({**broker_env, "HQC_USER_ID_KEY_FILE": weak}, "tenant-add", "s1", "--visa-org", "o1")
    assert r.returncode == 2 and "too short" in r.stderr


@pytest.mark.skipif(os.geteuid() == 0, reason="the tests themselves run as root")
def test_root_refusal_is_wired():
    src = (BROKER / "hq_broker" / "cli.py").read_text()
    assert "os.geteuid() == 0" in src and "refusing to run as root" in src
