"""P0 attribution spine: ``session_org``, the org cache and the usage view.

Plan: ``docs/plans/hq-admin-console.md``. The three acceptance criteria of the card are the three
groups below: one row per new HQ conversation naming the right org and device; ``orgs sync`` twice
is idempotent with created/updated/unchanged counts; an unattributed session is reported as
"unattributed", never as zero.
"""
from __future__ import annotations

import argparse
import io
import json
import sqlite3
import time

import pytest

import fakelogto_mgmt
from fakelogto_mgmt import CLIENT_ID, CLIENT_SECRET

ORG = "1j2fcble9vob"
ORG2 = "orgdoro00000000000001"
DEVICE = "d_dD7IjCOwwMf7"
DEVICE_NO_ORG = "d_lbAgIShthDRH"


# ---- fixtures / helpers -----------------------------------------------------------------------

def _device(store, device_id: str, *, visa_org: str = "", role: str = "owner", status: str = "active") -> None:
    with store._conn(write=True) as conn:
        conn.execute(
            "INSERT INTO devices (id, label, jwk_x, jwk_y, thumbprint, status, created_at, confirmed_at,"
            " role, visa_sub, visa_org) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (device_id, "Kuda S26", f"x-{device_id}", f"y-{device_id}", f"t-{device_id}", status,
             int(time.time()), int(time.time()), role, "sub-1" if visa_org else "", visa_org))


def _state_db(home, profile: str = "default") -> sqlite3.Connection:
    path = home / "state.db" if profile == "default" else home / "profiles" / profile / "state.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY, source TEXT, user_id TEXT, started_at REAL, message_count INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS session_model_usage (
            session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
            estimated_cost_usd REAL);
    """)
    return conn


def _session(conn, session_id: str, *, user_id: str | None, source: str = "hq", started_at: float | None = None,
             messages: int = 3, tokens: tuple[int, int, int, float] = (1000, 100, 5000, 0.25)) -> None:
    conn.execute("INSERT INTO sessions (id, source, user_id, started_at, message_count) VALUES (?, ?, ?, ?, ?)",
                 (session_id, source, user_id, started_at if started_at is not None else time.time(), messages))
    conn.execute("INSERT INTO session_model_usage (session_id, input_tokens, output_tokens, cache_read_tokens,"
                 " estimated_cost_usd) VALUES (?, ?, ?, ?, ?)", (session_id, *tokens))
    conn.commit()


def _rows(store) -> list[dict]:
    with store._conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM session_org ORDER BY session_id")]


# ---- pure helpers -----------------------------------------------------------------------------

@pytest.mark.parametrize("description,expected", [
    ("hq:v1 origin=https://ayandas-salon.hq.ourco.example", "https://ayandas-salon.hq.ourco.example"),
    ("hq:v1 origin=http://a.example.com", None),
    ("hq:v1 origin=https://a.example.com/", None),
    ("hq:v1 origin=https://A.example.com", None),
    (" hq:v1 origin=https://a.example.com", None),
    ("hq:v2 origin=https://a.example.com", None),
    ("hq:v1 origin=https://localhost", None),
    ("", None),
    (None, None),
])
def test_parse_org_host_is_the_apps_strict_string(description, expected):
    from hermes_hq_connector.orgs import parse_org_host
    assert parse_org_host(description) == expected


@pytest.mark.parametrize("user_id,expected", [
    ("hq-device:hq-device:d_dD7IjCOwwMf7", "d_dD7IjCOwwMf7"),
    ("hq-device:d_dD7IjCOwwMf7", "d_dD7IjCOwwMf7"),
    ("hq-device:hq-device:hq-device:d_dD7IjCOwwMf7", "d_dD7IjCOwwMf7"),
    ("hq-device:alice", None),
    ("basic:alice", None),
    (None, None),
])
def test_device_id_from_user_id(user_id, expected):
    from hermes_hq_connector.orgs import device_id_from_user_id
    assert device_id_from_user_id(user_id) == expected


# ---- 1. one row per new HQ conversation -------------------------------------------------------

def test_hook_writes_exactly_one_row_naming_org_and_device(store, hermes_home):
    from hermes_hq_connector.orgs import Attribution

    _device(store, DEVICE, visa_org=ORG)
    conn = _state_db(hermes_home)
    _session(conn, "s1", user_id=f"hq-device:hq-device:{DEVICE}")
    conn.close()

    hook = Attribution(lambda: store, profile=lambda: "default")
    hook.on_session_start(session_id="s1")
    hook.on_session_start(session_id="s1")  # a second fire (two call sites) is still one row

    rows = _rows(store)
    assert len(rows) == 1
    assert rows[0]["session_id"] == "s1"
    assert rows[0]["org_id"] == ORG
    assert rows[0]["device_id"] == DEVICE


def test_hook_never_guesses_for_a_device_without_visa_org(store, hermes_home):
    from hermes_hq_connector.orgs import Attribution

    _device(store, DEVICE_NO_ORG, visa_org="", role="")
    conn = _state_db(hermes_home)
    _session(conn, "s2", user_id=f"hq-device:hq-device:{DEVICE_NO_ORG}")
    conn.close()

    Attribution(lambda: store, profile=lambda: "default").on_session_start(session_id="s2")
    assert _rows(store) == []


def test_hook_decides_by_device_login_not_client_source(store, hermes_home):
    from hermes_hq_connector.orgs import Attribution

    _device(store, DEVICE, visa_org=ORG)
    conn = _state_db(hermes_home)
    # The source label is written by the caller; a phone that says "cli" is still an hq-device.
    _session(conn, "cli-1", user_id=f"hq-device:hq-device:{DEVICE}", source="cli")
    _session(conn, "nobody", user_id=None)
    conn.close()

    hook = Attribution(lambda: store, profile=lambda: "default")
    hook.on_session_start(session_id="cli-1")
    hook.on_session_start(session_id="nobody")
    hook.on_session_start(session_id="does-not-exist")
    hook.on_session_start(session_id="")
    assert [r["session_id"] for r in _rows(store)] == ["cli-1"]


def test_method_guard_attributes_from_transport_identity_not_source(store, monkeypatch):
    """F-1: a phone that sends source=cli is still attributed -- the hq-device transport decides."""
    from hermes_hq_connector import method_guard

    _device(store, DEVICE, visa_org=ORG)
    monkeypatch.setattr(method_guard, "_identity", lambda: ("hq-device", f"hq-device:{DEVICE}"))

    def inner(rid, params):
        return {"jsonrpc": "2.0", "id": rid,
                "result": {"stored_session_id": "s_" + str(params.get("source"))}}

    handler = method_guard._guard_session_create(server=None, inner=inner)
    handler(1, {"source": "cli"})
    handler(2, {"source": "hq"})
    assert [(r["session_id"], r["org_id"]) for r in _rows(store)] == [
        ("s_cli", ORG), ("s_hq", ORG)]


def test_attribution_is_immutable_and_never_deleted(store):
    from hermes_hq_connector.orgs import attribute_session

    assert attribute_session(store, session_id="s3", device_id=DEVICE, org_id=ORG, started_at=1) is True
    assert attribute_session(store, session_id="s3", device_id=DEVICE, org_id=ORG2, started_at=1) is False
    assert _rows(store)[0]["org_id"] == ORG
    with pytest.raises(sqlite3.IntegrityError):
        with store._conn(write=True) as conn:
            conn.execute("UPDATE session_org SET org_id = ? WHERE session_id = 's3'", (ORG2,))
    with pytest.raises(sqlite3.IntegrityError):
        with store._conn(write=True) as conn:
            conn.execute("DELETE FROM session_org WHERE session_id = 's3'")


def test_attribution_refuses_a_malformed_org_id(store):
    from hermes_hq_connector.orgs import attribute_session
    assert attribute_session(store, session_id="s4", device_id=DEVICE, org_id="../../etc") is False
    assert _rows(store) == []


# ---- 2. backfill ------------------------------------------------------------------------------

def test_sweep_attributes_what_it_can_and_reports_the_rest(store, hermes_home):
    from hermes_hq_connector.orgs import sweep

    _device(store, DEVICE, visa_org=ORG)
    _device(store, DEVICE_NO_ORG, visa_org="", role="")
    conn = _state_db(hermes_home)
    _session(conn, "a1", user_id=f"hq-device:hq-device:{DEVICE}")
    _session(conn, "a2", user_id=f"hq-device:hq-device:{DEVICE_NO_ORG}")
    _session(conn, "a3", user_id=None)
    _session(conn, "a4", user_id=f"hq-device:hq-device:{DEVICE}", source="cli")
    conn.close()

    dry = sweep(store, dry_run=True)
    assert [r["session_id"] for r in dry["attributed"]] == ["a1", "a4"]
    assert {r["session_id"] for r in dry["unattributed"]} == {"a2", "a3"}
    assert _rows(store) == [], "a dry run writes nothing"

    result = sweep(store)
    assert [r["session_id"] for r in result["attributed"]] == ["a1", "a4"]
    assert len(result["unattributed"]) == 2
    assert _rows(store)[0]["org_id"] == ORG

    again = sweep(store)
    assert again["attributed"] == [] and again["already"] == 2


# ---- 3. usage: unattributed is its own line ---------------------------------------------------

def test_usage_keeps_unattributed_out_of_the_total(store, hermes_home):
    from hermes_hq_connector.orgs import attribute_session, usage

    attribute_session(store, session_id="u1", device_id=DEVICE, org_id=ORG, started_at=int(time.time()))
    conn = _state_db(hermes_home)
    _session(conn, "u1", user_id=f"hq-device:hq-device:{DEVICE}", tokens=(1000, 100, 5000, 0.25))
    _session(conn, "u2", user_id=None, tokens=(2000, 200, 7000, 0.50))
    _session(conn, "u3", user_id=None, source="cli", tokens=(9000, 900, 9000, 9.0))
    conn.close()

    data = usage(store, days=7)
    assert data["attributed_total"]["sessions"] == 1
    assert data["attributed_total"]["input_tokens"] == 1000
    assert data["unattributed"]["sessions"] == 1
    assert data["unattributed"]["input_tokens"] == 2000
    assert data["unattributed"]["session_ids"] == ["u2"]
    # The CLI session is not an HQ conversation at all: it is in neither bucket.
    assert data["attributed_total"]["sessions"] + data["unattributed"]["sessions"] == 2


def test_usage_cli_prints_unattributed_not_zero(store, hermes_home):
    from hermes_hq_connector import cli

    conn = _state_db(hermes_home)
    _session(conn, "u9", user_id=None, tokens=(1234, 12, 0, 0.01))
    conn.close()

    out = io.StringIO()
    args = argparse.Namespace(hq_command="usage", days=7, json=False)
    assert cli.handle(args, out=out, store=store) == 0
    text = out.getvalue()
    assert "UNATTRIBUTED" in text
    assert "sessions    1" in text
    assert "1.2k" in text


# ---- 4. orgs sync -----------------------------------------------------------------------------

@pytest.fixture
def fake_mgmt():
    server = fakelogto_mgmt.FakeLogtoManagement(
        orgs=[
            {"id": ORG, "name": "Kudapara Dogfood", "description": "hq:v1 origin=https://hq.ourhost.example",
             "customData": {"plan": "dogfood", "slug": "kudapara"}},
            {"id": ORG2, "name": "Doro", "description": "hq:v1 origin=https://doro.test",
             "customData": {}},
            {"id": "not-an-org", "name": "Broken", "description": "nonsense"},
        ],
        users={ORG: [{"id": "sub-owner", "primaryEmail": "kuda@ourco.example"},
                     {"id": "sub-staff", "primaryEmail": "staff@ourco.example"}],
               ORG2: [{"id": "sub-doro", "primaryEmail": "doro@example.com"}]},
        roles={(ORG, "sub-owner"): ["hq-owner"], (ORG, "sub-staff"): ["hq-staff"],
               (ORG2, "sub-doro"): ["hq-owner"]},
    )
    server.start()
    yield server
    server.stop()


def _client(fake_mgmt, monkeypatch):
    from hermes_hq_connector.orgs import LogtoClient, LogtoSettings
    monkeypatch.setenv("HQ_LOGTO_M2M_SECRET", CLIENT_SECRET)
    return LogtoClient(LogtoSettings(endpoint=fake_mgmt.base_url, m2m_client_id=CLIENT_ID))


def test_orgs_sync_is_idempotent_and_reports_counts(store, fake_mgmt, monkeypatch):
    from hermes_hq_connector.orgs import sync

    client = _client(fake_mgmt, monkeypatch)
    first = sync(store, client)
    assert (first["created"], first["updated"], first["unchanged"]) == (2, 0, 0)
    assert first["members"] == 3
    assert first["stale"] == []

    second = sync(store, client)
    assert (second["created"], second["updated"], second["unchanged"]) == (0, 0, 2)
    assert second["members"] == 3

    with store._conn() as conn:
        org = dict(conn.execute("SELECT * FROM orgs WHERE id = ?", (ORG,)).fetchone())
        members = [dict(r) for r in conn.execute(
            "SELECT visa_sub, role, email FROM org_members WHERE org_id = ? ORDER BY visa_sub", (ORG,))]
    assert org["slug"] == "kudapara"
    assert org["host"] == "https://hq.ourhost.example"
    assert org["plan"] == "dogfood"
    assert org["status"] == "active"
    assert org["owner_visa_sub"] == "sub-owner"
    assert org["owner_email"] == "kuda@ourco.example"
    assert members == [{"visa_sub": "sub-owner", "role": "owner", "email": "kuda@ourco.example"},
                       {"visa_sub": "sub-staff", "role": "staff", "email": "staff@ourco.example"}]


def test_orgs_sync_updates_a_changed_org_and_never_deletes(store, fake_mgmt, monkeypatch):
    from hermes_hq_connector.orgs import sync

    client = _client(fake_mgmt, monkeypatch)
    sync(store, client)
    fake_mgmt.orgs[0]["name"] = "Kudapara (renamed)"
    fake_mgmt.orgs = [o for o in fake_mgmt.orgs if o["id"] != ORG2]  # Doro disappears from Logto

    result = sync(store, client)
    assert (result["created"], result["updated"], result["unchanged"]) == (0, 1, 0)
    assert result["stale"] == [ORG2]
    with store._conn() as conn:
        assert conn.execute("SELECT name FROM orgs WHERE id = ?", (ORG,)).fetchone()[0] == "Kudapara (renamed)"
        assert conn.execute("SELECT COUNT(*) FROM orgs WHERE id = ?", (ORG2,)).fetchone()[0] == 1


def test_orgs_sync_uses_the_secret_from_the_environment_only(store, fake_mgmt, monkeypatch):
    from hermes_hq_connector.orgs import LogtoClient, LogtoError, LogtoSettings, sync

    monkeypatch.delenv("HQ_LOGTO_M2M_SECRET", raising=False)
    client = LogtoClient(LogtoSettings(endpoint=fake_mgmt.base_url, m2m_client_id=CLIENT_ID))
    with pytest.raises(LogtoError) as exc:
        sync(store, client)
    assert exc.value.code == "no_secret"
    assert fake_mgmt.tokens_issued == 0


def test_logto_settings_refuse_a_credential_in_config():
    from hermes_hq_connector.orgs import load_logto_settings
    settings = load_logto_settings({"endpoint": "https://visa.test", "m2m_client_id": "m2m_x",
                                    "client_secret": "oops"})
    assert any(f.code == "logto_secret_in_config" for f in settings.findings)


def test_orgs_sync_cli_without_config_says_what_to_set(store, hermes_home):
    from hermes_hq_connector import cli

    out = io.StringIO()
    args = argparse.Namespace(hq_command="orgs", orgs_command="sync", json=False)
    assert cli.handle(args, out=out, store=store) == 2
    assert "hq.logto.endpoint" in out.getvalue()


def test_orgs_sync_cli_end_to_end(store, hermes_home, fake_mgmt, monkeypatch):
    from hermes_hq_connector import cli

    (hermes_home / "config.yaml").write_text(
        "hq:\n  public_origin: https://hq.test\n"
        f"  logto:\n    endpoint: {fake_mgmt.base_url}\n    m2m_client_id: {CLIENT_ID}\n",
        encoding="utf-8")
    monkeypatch.setenv("HQ_LOGTO_M2M_SECRET", CLIENT_SECRET)
    out = io.StringIO()
    args = argparse.Namespace(hq_command="orgs", orgs_command="sync", json=True)
    rc = cli.handle(args, out=out, store=store)
    assert rc == 0, out.getvalue()
    payload = json.loads(out.getvalue())
    assert payload["created"] == 2
