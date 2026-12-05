"""CLI (admin, check, serve) as subprocesses. The container packaging is in test_container.py."""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from .conftest import Client, fcm_token, start_relay

RELAY = Path(__file__).resolve().parents[1]


def run_cli(args, env_extra, timeout=30):
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(RELAY),
        "PYTHONDONTWRITEBYTECODE": "1",
        **env_extra,
    }
    return subprocess.run(
        [sys.executable, "-m", "hq_relay", *args],
        env=env, capture_output=True, text=True, timeout=timeout, cwd=RELAY,
    )


@pytest.fixture
def cli_env(tmp_path, sa_file, creds_dir, fake_google):
    return {
        "HQ_RELAY_DB": str(tmp_path / "state" / "relay.db"),
        "HQ_RELAY_FCM_CREDENTIALS": str(sa_file),
        "CREDENTIALS_DIRECTORY": str(creds_dir),
        "HQ_RELAY_FCM_ENDPOINT": fake_google.url,
    }


def test_admin_enrol_tokens(cli_env):
    r = run_cli(["admin", "enrol-token", "create", "--uses", "2", "--ttl", "2h"], cli_env)
    assert r.returncode == 0, r.stderr
    token = r.stdout.strip()
    assert re.fullmatch(r"hqre_[A-Za-z0-9_-]{43}", token)
    assert "shown once" in r.stderr and token not in r.stderr
    listed = run_cli(["admin", "enrol-token", "list"], cli_env).stdout
    assert "2 use(s) left" in listed and token not in listed and token[5:] not in listed
    tid = listed.split()[0]
    assert run_cli(["admin", "enrol-token", "revoke", tid], cli_env).returncode == 0
    assert run_cli(["admin", "enrol-token", "list"], cli_env).stdout.strip() == ""


def test_admin_backends_and_test_push(cli_env, fake_google):
    from hq_relay.store import Store

    store = Store(cli_env["HQ_RELAY_DB"])
    b, _ = store.enrol(store.create_enrol_token())
    store.register(b, fcm_token(1), "fcm", 50)
    store.close()
    listed = run_cli(["admin", "backends", "list"], cli_env)
    assert b in listed.stdout and "devices 1" in listed.stdout
    r = run_cli(["admin", "test-push", b, "--priority", "1"], cli_env)
    assert (r.returncode, r.stdout.strip()) == (0, "results: ok=1"), r.stderr
    (sent,) = fake_google.sends
    data = sent["body"]["message"]["data"]
    assert set(data) == {"v", "b", "e", "p"} and data["b"] == b and data["p"] == "1"
    assert fcm_token(1) not in r.stdout + r.stderr
    assert run_cli(["admin", "backends", "delete", b], cli_env).stdout.strip() == "deleted"


def test_check_ok_and_refusals(cli_env, sa_file):
    r = run_cli(["check"], cli_env)
    assert r.returncode == 0 and r.stdout.startswith("ok:"), r.stderr
    os.chmod(sa_file, 0o644)
    r = run_cli(["check"], cli_env)
    assert r.returncode == 2 and "must be 0600" in r.stderr
    assert "PRIVATE KEY" not in r.stderr + r.stdout
    os.chmod(sa_file, 0o600)
    no_creds = {k: v for k, v in cli_env.items() if k != "HQ_RELAY_FCM_CREDENTIALS"}
    r = run_cli(["serve"], no_creds)
    assert r.returncode == 2 and "HQ_RELAY_FCM_CREDENTIALS" in r.stderr


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_health(port: int, proc=None, timeout=15.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            raise AssertionError(f"process exited {proc.returncode}")
        try:
            if Client(port).call("GET", "/v1/health")[0] == 200:
                return
        except OSError:
            pass
        time.sleep(0.1)
    raise AssertionError("not healthy in time")


def test_serve_runs_logs_and_stops_on_sigterm(cli_env, tmp_path):
    port = _free_port()
    env = {**cli_env, "HQ_RELAY_PORT": str(port)}
    proc = subprocess.Popen(
        [sys.executable, "-m", "hq_relay", "serve"],
        env={"PATH": os.environ["PATH"], "PYTHONPATH": str(RELAY), **env},
        cwd=RELAY, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        _wait_health(port, proc)
        c = Client(port)
        assert c.call("POST", "/v1/events", {"e": "evt_12345678", "p": 1},
                      key="hqrk_" + "Z" * 43)[0] == 401
    finally:
        proc.send_signal(signal.SIGTERM)
        out, err = proc.communicate(timeout=10)
    assert proc.returncode == 0
    assert "listening on 127.0.0.1" in err
    assert "POST /v1/events 401" in err and "Z" * 20 not in err
    db = Path(cli_env["HQ_RELAY_DB"])
    assert stat.S_IMODE(db.stat().st_mode) == 0o600
    assert stat.S_IMODE(db.parent.stat().st_mode) == 0o700


def test_refuses_to_run_as_root(monkeypatch, capsys):
    """R-RELAY-1 condition 2, in code: no command runs as root (not even `docker exec -u 0`)."""
    from hq_relay import cli

    monkeypatch.setattr(os, "geteuid", lambda: 0)
    for argv in (["serve"], ["check"], ["admin", "backends", "list"]):
        assert cli.main(argv) == 2
        assert "refusing to run as root" in capsys.readouterr().err


def test_healthcheck_module(relay, monkeypatch):
    from hq_relay import healthcheck

    monkeypatch.setenv("HQ_RELAY_PORT", str(relay.client.port))
    assert healthcheck.main() == 0
    monkeypatch.setenv("HQ_RELAY_PORT", str(_free_port()))  # nothing listening
    assert healthcheck.main() == 1
