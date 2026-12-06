"""Store, identity and secret-file unit tests."""

from __future__ import annotations

import hashlib
import os
import sqlite3

import pytest

from hq_broker import identity
from hq_broker.config import Config, ConfigError
from hq_broker.secretfile import load_secret
from hq_broker.store import MIGRATIONS, Store, StoreError

from .conftest import USER_ID_KEY, write_secret

ORG = "orgXyZ123"


# -- identity -----------------------------------------------------------------------------------


def test_bearer_is_256_bit_and_stored_only_as_sha256(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    bearer = store.issue_profile_token("salon", "frontdesk")
    assert identity.BEARER_RE.fullmatch(bearer)
    raw = identity._b64  # noqa: F841 - format documented in identity.py
    body = bearer.removeprefix("hqcb_")
    import base64

    assert len(base64.urlsafe_b64decode(body + "=")) == 32
    rows = store._db.execute("SELECT bearer_hash FROM profiles").fetchall()
    assert rows == [(hashlib.sha256(bearer.encode()).digest(),)]
    dump = "\n".join(store._db.iterdump())
    assert bearer not in dump and body not in dump


def test_user_id_is_opaque_stable_and_keyed():
    a1 = identity.derive_user_id(USER_ID_KEY, ORG)
    assert a1 == identity.derive_user_id(USER_ID_KEY, ORG)
    assert identity.USER_ID_RE.fullmatch(a1) and a1.startswith("t_")  # spec v1.3 AC-2 shape
    assert ORG not in a1 and ORG.lower() not in a1
    assert a1 != identity.derive_user_id(USER_ID_KEY, "orgOther")
    assert a1 != identity.derive_user_id(os.urandom(32), ORG)  # keyed: can't be recomputed
    with pytest.raises(ValueError):
        identity.derive_user_id(b"short", ORG)
    with pytest.raises(ValueError):
        identity.derive_user_id(USER_ID_KEY, "ayanda@example.com")


def test_ids_are_prefixed_random_and_cli_safe():
    ids = {identity.new_id("ev") for _ in range(1000)}
    assert len(ids) == 1000
    assert all(identity.ID_RE.fullmatch(i) and i[3].isalnum() for i in ids)


# -- store --------------------------------------------------------------------------------------


def test_migrations_are_versioned_and_idempotent(tmp_path):
    path = str(tmp_path / "b.db")
    s = Store(path)
    assert s.schema_version == len(MIGRATIONS)
    s.close()
    s = Store(path)  # reopen: no re-run
    assert s.schema_version == len(MIGRATIONS)
    tables = {r[0] for r in s._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"tenants", "profiles", "settings", "composio_sessions", "connections", "device_keys",
            "connect_attempts", "holds", "events", "activity"} <= tables
    s.close()
    assert oct(os.stat(path).st_mode & 0o777) == "0o600"


def test_newer_schema_is_refused(tmp_path):
    path = str(tmp_path / "b.db")
    Store(path).close()
    db = sqlite3.connect(path)
    db.execute(f"PRAGMA user_version = {len(MIGRATIONS) + 1}")
    db.commit()
    db.close()
    with pytest.raises(StoreError, match="newer"):
        Store(path)


def test_every_tenant_table_carries_tenant_id(store):
    """The tenancy rule in store.py: everything a tenant can reach is keyed by tenant."""
    tables = [r[0] for r in store._db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    for t in tables:
        # Global, not tenant-reachable: ops settings, the toolkit -> auth config catalogue, unbound
        # single-use challenges and the jti replay cache (E3).
        if t in ("settings", "tenants", "activity", "catalogue", "challenges", "seen_jti"):
            continue
        cols = {r[1]: r for r in store._db.execute(f"PRAGMA table_info({t})")}
        assert "tenant_id" in cols, t
        assert cols["tenant_id"][3] == 1, f"{t}.tenant_id must be NOT NULL"


def test_tenant_add_rejects_duplicates_and_bad_input(store):
    uid = identity.derive_user_id(USER_ID_KEY, ORG)
    store.add_tenant("salon", ORG, uid)
    with pytest.raises(StoreError):
        store.add_tenant("salon", "orgOther", identity.derive_user_id(USER_ID_KEY, "orgOther"))
    with pytest.raises(StoreError):
        store.add_tenant("salon-2", ORG, uid)  # same Visa org twice
    with pytest.raises(StoreError, match="opaque"):
        store.add_tenant("salon-3", "org3", "ayanda@example.com")
    for bad in ("-x", "A", "a b", "x" * 70):
        with pytest.raises(ValueError):
            store.add_tenant(bad, "org9", identity.derive_user_id(USER_ID_KEY, "org9"))


def test_profile_token_refuses_to_silently_replace(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    first = store.issue_profile_token("salon", "frontdesk")
    with pytest.raises(StoreError, match="rotate"):
        store.issue_profile_token("salon", "frontdesk")
    assert store.authenticate(first) is not None
    with pytest.raises(StoreError, match="profile-token"):
        store.rotate("salon", "marketing")
    with pytest.raises(StoreError, match="no tenant"):
        store.issue_profile_token("nope", "frontdesk")
    with pytest.raises(ValueError):
        store.issue_profile_token("salon", "Front Desk")


def test_revoke_then_profile_token_reissues(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    first = store.issue_profile_token("salon", "frontdesk")
    assert store.revoke("salon", "frontdesk")
    assert not store.revoke("salon", "frontdesk")
    assert store.authenticate(first) is None
    second = store.issue_profile_token("salon", "frontdesk")
    assert store.authenticate(second).profile == "frontdesk"
    assert len(store.profiles("salon")) == 1


def test_offboarded_tenant_cannot_authenticate(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    bearer = store.issue_profile_token("salon", "frontdesk")
    store._db.execute("UPDATE tenants SET status = 'offboarded'")
    assert store.authenticate(bearer) is None
    with pytest.raises(StoreError, match="offboarded"):
        store.rotate("salon", "frontdesk")


def test_hold_all_switch(store):
    assert store.hold_all() is False
    store.set_hold_all(True)
    assert store.hold_all() is True
    store.set_hold_all(False)
    assert store.hold_all() is False


def test_event_dedupe_on_composio_ids(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    p = store.authenticate(store.issue_profile_token("salon", "frontdesk"))
    scope = (p.tenant_id, p.profile_id)
    assert store.add_event(scope, "s", "t", {}, webhook_id="w1", msg_id="m1")
    assert store.add_event(scope, "s", "t", {}, webhook_id="w1", msg_id="m2") is None
    assert store.add_event(scope, "s", "t", {}, webhook_id="w2", msg_id="m1") is None
    with pytest.raises(StoreError, match="too large"):
        store.add_event(scope, "s", "t", {"x": "y" * 9000})


def test_activity_is_metadata_only(store):
    store.add_tenant("salon", ORG, identity.derive_user_id(USER_ID_KEY, ORG))
    bearer = store.issue_profile_token("salon", "frontdesk")
    store.rotate("salon", "frontdesk")
    store.set_paused("salon", True)
    rows = store.activity()
    assert [r[3] for r in rows] == ["tenant.pause", "bearer.rotate", "bearer.issue", "tenant.add"]
    assert bearer not in repr(rows) and ORG not in repr(rows)


# -- secret files -------------------------------------------------------------------------------


def test_secret_file_rules(tmp_path):
    good = write_secret(tmp_path / "k", b"ak_" + b"x" * 20 + b"\n")
    s = load_secret("composio_api_key", good)
    assert s.reveal() == b"ak_" + b"x" * 20
    assert "x" * 5 not in repr(s) and "x" * 5 not in str(s) and "x" * 5 not in f"{s}"
    with pytest.raises(TypeError):
        import pickle

        pickle.dumps(s)
    for mode, msg in ((0o440, "group or others"), (0o404, "group or others"),
                      (0o600, "writable")):
        p = write_secret(tmp_path / f"m{mode:o}", b"secretvalue", mode)
        with pytest.raises(ConfigError, match=msg):
            load_secret("x", p)
    empty = write_secret(tmp_path / "e", b"  \n")
    with pytest.raises(ConfigError, match="empty"):
        load_secret("x", empty)
    two = write_secret(tmp_path / "two", b"a\nb")
    with pytest.raises(ConfigError, match="single line"):
        load_secret("x", two)
    os.symlink(good, tmp_path / "link")
    with pytest.raises(ConfigError, match="cannot open"):
        load_secret("x", str(tmp_path / "link"))
    with pytest.raises(ConfigError, match="cannot open"):
        load_secret("x", str(tmp_path / "missing"))
    try:
        load_secret("x", empty)
    except ConfigError as exc:
        assert "ak_" not in str(exc)


def test_config_refuses_secret_values_in_env():
    base = {"HQC_DB": "/tmp/x.db"}
    assert Config.from_env(base).secret_paths["composio_api_key"] == "/run/secrets/composio-api-key"
    for var in ("HQC_COMPOSIO_API_KEY", "HQC_WEBHOOK_SECRET", "HQC_TOKEN"):
        with pytest.raises(ConfigError, match="file mounts"):
            Config.from_env({**base, var: "ak_live"})
    with pytest.raises(ConfigError):
        Config.from_env({})
    with pytest.raises(ConfigError):
        Config.from_env({**base, "HQC_PORT": "x"})
