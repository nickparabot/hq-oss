"""Every route into a revoked device, and the one writer they all have to use.

The finding these tests answer: a revoke closed sockets and purged tickets, and on two of the
three paths into ``status = 'revoked'`` it left the push registration alone. That keeps a phone we
can no longer authenticate on the relay's distribution list, and the cleanup only ever arrives as a
``pruned`` answer — which the relay only sends *when we send*. So the revoked device is woken at
least once per send, and forever if the push service keeps accepting its token.

Two halves, because either one alone is a test that can pass while the bug returns:

* behaviour — a denied pairing loses its registration and tombstones its token (the revoke
  transaction is one transaction, so nothing can be half-undone);
* shape — no line outside ``Store._revoke_locked`` may write a revoked status, so a fourth route
  added later cannot inherit the gap by omission.
"""
from __future__ import annotations

import pathlib

from conftest import fcm_token
from hqclient import DeviceClient

import hermes_hq_connector
from hermes_hq_connector.jws import device_key_from_jwk
from hermes_hq_connector.push import PushRegistry

REVOKED_UPDATE = "UPDATE devices SET status = 'revoked'"


def _pending_device(store, label="Denied"):
    c = DeviceClient("https://hq.test")
    new = store.create_pairing(label=label, require_confirm=True)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk),
                             reported_name=label, mac_ok=lambda s, code: True)
    return device


def _events(store, device_id):
    with store._conn() as conn:
        rows = conn.execute("SELECT kind, ref_id FROM push_events WHERE ref_id = ?", (device_id,)).fetchall()
    return sorted(r["kind"] for r in rows)


def test_deny_at_operator_confirmation_prunes_the_push_registration(store):
    device = _pending_device(store)
    reg = PushRegistry(store)
    # A pending device cannot register through the route (pending tokens are refused), so the row is
    # written here directly: the point of the test is the invariant on revoke, whatever put the row
    # there — a row that predates this fix, or a hand-run sqlite3, must not survive the revoke.
    reg.upsert(device.id, token=fcm_token(7), platform="fcm", channels=None)
    assert reg.get(device.id) is not None

    denied = store.confirm_device(device.id, approve=False, by="cli")

    assert denied.status == "revoked"
    assert reg.get(device.id) is None
    assert reg.tombstones() == [fcm_token(7)]  # the relay is asked to forget it
    assert _events(store, device.id) == ["device_revoked"]


def test_only_one_writer_marks_a_device_revoked():
    """A source-level guard, not a docstring: one UPDATE, in one function."""
    package = pathlib.Path(next(iter(hermes_hq_connector.__path__)))
    writers = {path.name: path.read_text(encoding="utf-8").count(REVOKED_UPDATE)
               for path in sorted(package.glob("*.py"))}
    assert {name: n for name, n in writers.items() if n} == {"store.py": 1}, writers

    source = (package / "store.py").read_text(encoding="utf-8")
    start = source.index("def _revoke_locked")
    end = source.index("\n    def ", start + 1)
    assert start < source.index(REVOKED_UPDATE) < end, "the one revoke writer is not inside _revoke_locked"
