"""The connector's relay client and sender against the REAL relay (``relay/hq_relay``, R1), with
only FCM faked. This is the contract test for ``docs/protocol/push-relay.md``: if the relay and the
connector disagree on any request or response, it fails here.

Also drives ``hermes hq relay enrol|status|rotate|leave`` and ``hermes hq push`` through the CLI
handler the way an operator would.
"""
from __future__ import annotations

import argparse
import io
import os
import sys
import threading
from pathlib import Path

import pytest
from conftest import active_device, fcm_token

RELAY_DIR = Path(__file__).resolve().parents[2] / "relay"
sys.path.insert(0, str(RELAY_DIR))

import hq_relay.api as hq_relay_api  # noqa: E402  (a hard import: a broken relay must fail, not skip)
from hq_relay.config import Limits  # noqa: E402
from hq_relay.providers import ApnsProvider, Outcome  # noqa: E402
from hq_relay.server import RelayServer  # noqa: E402
from hq_relay.store import Store as RelayStore  # noqa: E402

from hermes_hq_connector import cli  # noqa: E402
from hermes_hq_connector.outbox import Outbox  # noqa: E402
from hermes_hq_connector.push import PushRegistry  # noqa: E402
from hermes_hq_connector.relay_client import load_credentials  # noqa: E402
from hermes_hq_connector.sender import PushSender  # noqa: E402


class FakeFcm:
    """Stands in for the FCM HTTP v1 sender: records exactly what the relay would send."""
    platform = "fcm"
    available = True

    def __init__(self):
        self.sent: list[tuple[str, dict, bool]] = []
        self.dead: set[str] = set()

    def send(self, token, data, high_priority):
        if token in self.dead:
            return Outcome.DEAD_TOKEN
        self.sent.append((token, dict(data), high_priority))
        return Outcome.OK


@pytest.fixture
def real_relay(tmp_path):
    store = RelayStore(str(tmp_path / "relay-state" / "relay.db"))
    fcm = FakeFcm()
    app = hq_relay_api.RelayApp(store, {"fcm": fcm, "apns": ApnsProvider()}, Limits())
    srv = RelayServer(("127.0.0.1", 0), app)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    yield {"url": f"http://127.0.0.1:{srv.server_address[1]}", "store": store, "fcm": fcm}
    srv.shutdown()
    srv.server_close()
    store.close()


def run_cli(argv, store, secret=None):
    parser = argparse.ArgumentParser()
    cli.setup_parser(parser)
    args = parser.parse_args(argv)
    out = io.StringIO()
    rc = cli.handle(args, out=out, store=store, read_secret=lambda prompt: secret or "")
    return rc, out.getvalue()


def test_enrol_register_send_rotate_leave_against_the_real_relay(store, real_relay, hermes_home):
    token = real_relay["store"].create_enrol_token()
    rc, out = run_cli(["relay", "enrol", "--url", real_relay["url"]], store, secret=token)
    assert rc == 0, out
    assert token not in out
    creds = load_credentials()
    assert creds is not None and creds.backend_key not in out
    path = hermes_home / "hq" / "relay.json"
    assert oct(path.stat().st_mode & 0o777) == "0o600"
    # The enrolment token is single-use (relay default --uses 1).
    rc, out = run_cli(["relay", "leave"], store)
    assert rc == 0
    rc, out = run_cli(["relay", "enrol", "--url", real_relay["url"]], store, secret=token)
    assert rc == 1 and "401" in out
    token = real_relay["store"].create_enrol_token()
    assert run_cli(["relay", "enrol", "--url", real_relay["url"]], store, secret=token)[0] == 0
    creds = load_credentials()

    _c, device = active_device(store)
    PushRegistry(store).upsert(device.id, token=fcm_token(1), platform="fcm", channels=None)
    sender = PushSender(store, needs_input_open=lambda b, t: True)
    eid = Outbox(store).add("approval", dedupe_key="hi:r1", ref_id="r1", session_id="s1")
    summary = sender.step()
    assert summary["status"] == "ok", summary
    # The relay holds (backend_id, token, platform, created_at) and nothing else of ours.
    assert real_relay["store"].devices(creds.backend_id) == [(fcm_token(1), "fcm")]
    sends = [s for s in real_relay["fcm"].sent if s[1]["e"] == eid]
    assert sends == [(fcm_token(1), {"v": "1", "b": creds.backend_id, "e": eid, "p": "1"}, True)]
    assert all(set(d) == {"v", "b", "e", "p"} for _t, d, _h in real_relay["fcm"].sent)

    # Rotate: same b, new key, phones notice nothing; the old key is dead.
    old_key = creds.backend_key
    rc, out = run_cli(["relay", "rotate"], store)
    assert rc == 0 and old_key not in out
    new = load_credentials()
    assert new.backend_id == creds.backend_id and new.backend_key != old_key
    e2 = Outbox(store).add("clarify", dedupe_key="hi:r2", ref_id="r2")
    assert sender.step()["status"] == "ok"
    assert any(d["e"] == e2 and d["p"] == "0" for _t, d, _h in real_relay["fcm"].sent)

    # A dead token reported by FCM is pruned at the relay and marked on the backend.
    real_relay["fcm"].dead.add(fcm_token(1))
    Outbox(store).add("test", dedupe_key="t-dead")
    sender.step()
    assert PushRegistry(store).get(device.id).state == "pruned"

    # Status never prints the key.
    rc, out = run_cli(["relay", "status", "--json"], store)
    assert rc == 0 and new.backend_key not in out and new.backend_id in out

    # Leave: the relay forgets the backend; the local key file is gone.
    rc, out = run_cli(["relay", "leave"], store)
    assert rc == 0 and load_credentials() is None
    assert real_relay["store"].backend_for_key(new.backend_key) is None


def test_revoke_unregisters_at_the_real_relay(store, real_relay):
    token = real_relay["store"].create_enrol_token()
    assert run_cli(["relay", "enrol", "--url", real_relay["url"]], store, secret=token)[0] == 0
    creds = load_credentials()
    _c, device = active_device(store)
    _c2, keep = active_device(store, "Keep")
    reg = PushRegistry(store)
    reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=None)
    reg.upsert(keep.id, token=fcm_token(2), platform="fcm", channels=None)
    sender = PushSender(store, needs_input_open=lambda b, t: True)
    sender.step()
    store.revoke_device(device.id, by="cli")
    sender.step()
    assert real_relay["store"].devices(creds.backend_id) == [(fcm_token(2), "fcm")]
    revoked_pushes = [d for t, d, _h in real_relay["fcm"].sent if t == fcm_token(1)]
    kinds = {e.id: e.kind for e in Outbox(store).recent()}
    assert all(kinds.get(d["e"]) != "device_revoked" for d in revoked_pushes)
    assert any(kinds.get(d["e"]) == "device_revoked" for t, d, _h in real_relay["fcm"].sent if t == fcm_token(2))


def test_enrol_refuses_plain_http_off_loopback_and_token_args(store):
    rc, out = run_cli(["relay", "enrol", "--url", "http://relay.example"], store, secret="x")
    assert rc == 2 and "https" in out
    rc, out = run_cli(["relay", "enrol", "--url", "https://relay.example", "--token", "hqre_x"], store)
    assert rc == 2 and "never pass the token" in out and "hqre_x" not in out


def test_token_file_must_be_private(store, tmp_path, real_relay):
    f = tmp_path / "tok"
    f.write_text(real_relay["store"].create_enrol_token())
    os.chmod(f, 0o644)
    rc, out = run_cli(["relay", "enrol", "--url", real_relay["url"], "--token-file", str(f)], store)
    assert rc == 2
    os.chmod(f, 0o600)
    rc, out = run_cli(["relay", "enrol", "--url", real_relay["url"], "--token-file", str(f)], store)
    assert rc == 0, out


def test_push_test_and_status_cli(store, real_relay):
    token = real_relay["store"].create_enrol_token()
    assert run_cli(["relay", "enrol", "--url", real_relay["url"]], store, secret=token)[0] == 0
    _c, device = active_device(store)
    PushRegistry(store).upsert(device.id, token=fcm_token(3), platform="fcm", channels=None)
    rc, out = run_cli(["push", "test"], store)
    assert rc == 0 and "Queued test event" in out
    PushSender(store, needs_input_open=lambda b, t: True).step()
    rc, out = run_cli(["push", "status", "--json"], store)
    import json
    info = json.loads(out)
    assert info["latency"]["sent"] >= 1 and info["registrations"][0]["state"] == "registered"
    assert fcm_token(3) not in out
    rc, out = run_cli(["decisions"], store)
    assert rc == 0 and "No decisions" in out
