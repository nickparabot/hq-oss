"""Store (what is kept, and only that) and rate-limit windows."""

from __future__ import annotations

import os
import sqlite3
import stat

import pytest

from hq_relay.ratelimit import MultiWindow, SlidingWindow
from hq_relay.store import DeviceLimit, Store

from .conftest import fcm_token


@pytest.fixture
def store(tmp_path):
    now = [1_800_000_000.0]
    s = Store(str(tmp_path / "state" / "relay.db"), clock=lambda: now[0])
    s.now = now  # type: ignore[attr-defined]
    yield s
    s.close()


def test_registration_row_is_exactly_the_four_fields(store, tmp_path):
    db = sqlite3.connect(tmp_path / "state" / "relay.db")
    cols = [r[1] for r in db.execute("PRAGMA table_info(devices)")]
    assert cols == ["backend_id", "device_push_token", "platform", "created_at"]  # SR-16
    assert [r[1] for r in db.execute("PRAGMA table_info(backends)")] == [
        "backend_id", "key_hash", "created_at"
    ]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables == {"backends", "devices", "enrol_tokens"}
    db.close()


def test_files_are_private(store, tmp_path):
    d = tmp_path / "state"
    assert stat.S_IMODE(os.stat(d).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(d / "relay.db").st_mode) == 0o600


def test_secrets_are_stored_hashed(store, tmp_path):
    enrol = store.create_enrol_token()
    backend, key = store.enrol(enrol)
    store.close()
    blob = b"".join(p.read_bytes() for p in (tmp_path / "state").iterdir())
    assert key.encode() not in blob and key[5:].encode() not in blob
    assert enrol.encode() not in blob and enrol[5:].encode() not in blob
    assert len(backend) == 22 and key.startswith("hqrk_") and len(key) == 48


def test_enrol_token_uses_and_expiry(store):
    one = store.create_enrol_token(uses=1)
    assert store.enrol(one) is not None
    assert store.enrol(one) is None  # spent
    two = store.create_enrol_token(uses=2, ttl=600)
    assert store.enrol(two) and store.enrol(two) and store.enrol(two) is None
    late = store.create_enrol_token(ttl=60)
    store.now[0] += 61
    assert store.enrol(late) is None
    assert store.enrol("hqre_" + "A" * 43) is None
    with pytest.raises(ValueError):
        store.create_enrol_token(ttl=8 * 86400)


def test_enrol_token_revoke(store):
    tok = store.create_enrol_token()
    (info,) = store.list_enrol_tokens()
    assert store.revoke_enrol_token(info.id) == 1
    assert store.enrol(tok) is None


def test_rotate_and_delete(store):
    b, key = store.enrol(store.create_enrol_token())
    store.register(b, fcm_token(1), "fcm", 50)
    new = store.rotate_key(b)
    assert store.backend_for_key(key) is None and store.backend_for_key(new) == b
    assert store.devices(b) == [(fcm_token(1), "fcm")]
    assert store.delete_backend(b)
    assert store.backend_for_key(new) is None and store.devices(b) == []


def test_devices_are_per_backend(store):
    a, _ = store.enrol(store.create_enrol_token())
    b, _ = store.enrol(store.create_enrol_token())
    shared = fcm_token(7)
    assert store.register(a, shared, "fcm", 50) is True
    assert store.register(a, shared, "fcm", 50) is False  # idempotent
    assert store.register(b, shared, "fcm", 50) is True
    store.unregister(a, [shared])
    assert store.devices(a) == [] and store.devices(b) == [(shared, "fcm")]


def test_device_limit(store):
    a, _ = store.enrol(store.create_enrol_token())
    for i in range(3):
        store.register(a, fcm_token(i), "fcm", 3)
    with pytest.raises(DeviceLimit):
        store.register(a, fcm_token(9), "fcm", 3)
    store.register(a, fcm_token(0), "fcm", 3)  # re-registering an existing one is fine


def test_sliding_window():
    now = [0.0]
    w = SlidingWindow(2, 60, clock=lambda: now[0])
    assert w.take("k") == 0 and w.take("k") == 0
    assert w.take("k") == 60
    assert w.take("other") == 0
    now[0] = 30
    assert w.take("k") == 30
    now[0] = 60.5
    assert w.take("k") == 0


def test_multi_window_records_only_when_all_allow():
    now = [0.0]
    m = MultiWindow([(2, 10), (3, 100)], clock=lambda: now[0])
    assert m.take("k") == 0 and m.take("k") == 0
    assert m.take("k") == 10  # minute window full
    now[0] = 11
    assert m.take("k") == 0
    now[0] = 22
    assert m.take("k") == 78  # hour window full (3 in 100 s); first hit at 0


def test_backend_ids_never_look_like_options():
    import re

    from hq_relay.store import new_backend_id

    ids = {new_backend_id() for _ in range(5000)}
    assert len(ids) == 5000
    assert all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{21}", i) for i in ids)
