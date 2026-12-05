from __future__ import annotations

import argparse
import io
import json
import threading
import time

import pytest
from conftest import ORIGIN, audit_text, write_config
from hqclient import DeviceClient

from hermes_hq_connector import cli
from hermes_hq_connector.jws import device_key_from_jwk
from hermes_hq_connector.provider import normalise_short_code


def run(argv, *, inp=None, store=None, timeout=None):
    parser = argparse.ArgumentParser(prog="hermes hq")
    cli.setup_parser(parser)
    args = parser.parse_args(argv)
    if timeout is not None:
        args.timeout = timeout
    out = io.StringIO()
    rc = cli.handle(args, out=out, inp=inp or (lambda _p: ""), store=store, sleep=lambda s: time.sleep(0.02))
    return rc, out.getvalue()


def _manual(text):
    line = next(line for line in text.splitlines() if "code " in line and "Or enter manually" in line)
    code = line.rsplit("code ", 1)[1].strip()
    pid, rest = code.split("-", 1)
    return pid, rest


def test_doctor(hermes_home):
    rc, out = run(["doctor"])
    assert rc == 0 and "OK" in out
    rc, out = run(["doctor", "--json"])
    assert json.loads(out)["ok"] is True
    write_config(hermes_home, "hq:\n  public_origin: https://hq.test\n")
    rc, out = run(["doctor"])
    assert rc == 1 and "voice_client_direct" in out and "public_url_unset" in out and "REFUSING" in out


def test_pair_refuses_when_self_check_fails(hermes_home, store):
    write_config(hermes_home, "hq:\n  public_origin: https://hq.test\nvoice:\n  client_direct: true\n")
    rc, out = run(["pair", "--no-wait"], store=store)
    assert rc == 1 and "refusing" in out
    assert store.list_devices() == [] and not (hermes_home / "hq" / "audit.log").exists()


def test_pair_no_wait_prints_qr_and_code_without_logging_secrets(hermes_home, store):
    rc, out = run(["pair", "--no-wait", "--label", "Kuda S26"], store=store)
    assert rc == 0
    assert "\u2588" in out  # QR rendered
    pid, code = _manual(out)
    pairing = store.get_pairing(pid)
    assert pairing.state == "open" and pairing.label == "Kuda S26"
    log = audit_text(hermes_home)
    assert pid in log and normalise_short_code(code) not in log.upper().replace("-", "")
    assert "hq devices confirm" in out


def test_pair_no_qr(hermes_home, store):
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 0 and "\u2588" not in out


def _redeem_in_background(store, pid_holder, client, code_holder):
    def worker():
        for _ in range(200):
            if pid_holder:
                break
            time.sleep(0.01)
        pid = pid_holder[0]
        claims_key = device_key_from_jwk(client.jwk)
        store.redeem(pairing_id=pid, key=claims_key, reported_name="Pixel",
                     mac_ok=lambda s, c: normalise_short_code(c) == normalise_short_code(code_holder[0]))
    t = threading.Thread(target=worker, daemon=True)
    t.start()
    return t


@pytest.mark.parametrize("answer,status,rc", [("y", "active", 0), ("n", "revoked", 1), ("", "revoked", 1)])
def test_pair_waits_and_confirms(hermes_home, store, monkeypatch, answer, status, rc):
    client = DeviceClient(ORIGIN)
    pid_holder, code_holder = [], []
    real_create = store.create_pairing

    def create(**kw):
        new = real_create(**kw)
        code_holder.append(new.short_code)
        pid_holder.append(new.pairing.id)
        return new

    monkeypatch.setattr(store, "create_pairing", create)
    _redeem_in_background(store, pid_holder, client, code_holder)
    prompts = []
    got_rc, out = run(["pair", "--no-qr", "--label", "S26"], store=store, timeout=10,
                      inp=lambda p: prompts.append(p) or answer)
    assert got_rc == rc
    assert prompts and "anything you can do" in prompts[0]
    device = store.list_devices(include_revoked=True)[0]
    assert device.status == status
    assert "key " in out  # fingerprint shown for comparison


def test_pair_times_out_and_cancels(hermes_home, store):
    rc, out = run(["pair", "--no-qr"], store=store, timeout=0.1)
    pid, _ = _manual(out)
    assert rc == 1 and store.get_pairing(pid).state == "cancelled"


def test_devices_list_rename_confirm_revoke(hermes_home, store, paired):
    rc, out = run(["devices"], store=store)
    assert rc == 0 and paired.id in out and "Kuda S26" in out
    rc, out = run(["devices", "rename", paired.id, "Kuda phone"], store=store)
    assert rc == 0 and store.get_device(paired.id).label == "Kuda phone"
    rc, out = run(["devices", "confirm", paired.id], store=store)
    assert rc == 1 and "not pending" in out
    for bad in ("Kuda\u202ephone", "Ku\u200bda", "Ku\x85da"):
        assert run(["devices", "rename", paired.id, bad], store=store)[0] == 2
    rc, out = run(["devices", "revoke", paired.id], store=store)
    assert rc == 0 and store.get_device(paired.id).status == "revoked"
    # B1: never claim every socket is closed; tell the operator about the restart.
    assert "audio and kanban-events streams are NOT closed" in out and "restart the dashboard" in out
    rc, out = run(["devices"], store=store)
    assert "No paired devices." in out
    rc, out = run(["devices", "--all", "--json"], store=store)
    assert json.loads(out)[0]["status"] == "revoked"
    assert run(["devices", "revoke", "d_missing"], store=store)[0] == 1


def test_devices_confirm_pending(hermes_home, store):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing()
    dev, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name="x",
                          mac_ok=lambda s, cc: True)
    rc, out = run(["devices", "confirm", dev.id], store=store)
    assert rc == 0 and store.get_device(dev.id).status == "active"


def test_profile_selection(hermes_home, store, monkeypatch):
    (hermes_home / "profiles" / "linus").mkdir(parents=True)
    rc, out = run(["pair", "--no-wait", "--no-qr", "--app-profile", "linus"], store=store)
    assert rc == 0 and "(profile linus)" in out
    rc, out = run(["pair", "--no-wait", "--no-qr", "--app-profile", "ghost"], store=store)
    assert rc == 2 and "unknown profile" in out
    # Hermes' global --profile switches HERMES_HOME to the profile dir; the device table stays at the root.
    monkeypatch.setenv("HERMES_HOME", str(hermes_home / "profiles" / "linus"))
    rc, out = run(["pair", "--no-wait", "--no-qr"])
    assert rc == 0 and "(profile linus)" in out
    assert (hermes_home / "hq" / "hq.db").exists() and not (hermes_home / "profiles" / "linus" / "hq").exists()
