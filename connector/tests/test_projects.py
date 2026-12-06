"""D9 HQ Projects (spec ``2026-11-hq-v2-chats-spec.md`` Part C v1.4): AC-P1 to AC-P6, AC-P9, AC-P10,
AC-P24 with HQ-RS-7, HQ-RS-11, HQ-RS-13 and HQ-RS-14. Test names carry the AC or HQ-RS id; the PR
body's "For Anton" table maps each requirement to these tests.

Everything runs through Hermes' real auth middlewares and the connector router, against real
``state.db`` files created by Hermes' own ``SessionDB`` in a throwaway HERMES_HOME with three
profiles (``default`` = the root, ``linus`` and ``meredith``).
"""
from __future__ import annotations

import argparse
import ast
import io
import sqlite3
import time
import types
from pathlib import Path

import pytest
from conftest import ORIGIN, audit_text
from fastapi import FastAPI
from fastapi.testclient import TestClient
from hqclient import DeviceClient

from hermes_cli.dashboard_auth import clear_providers, register_provider, ws_tickets
from hermes_cli.dashboard_auth.token_auth import clear_token_routes, register_token_route
from hermes_hq_connector import media as M
from hermes_hq_connector import projects as P
from hermes_hq_connector import routes_projects as RP
from hermes_hq_connector.constants import HQ_OWNER_OPERATOR, PAIR_REDEEM_PATH, PROJECTS_FEATURE
from hermes_hq_connector.jws import device_key_from_jwk
from hermes_hq_connector.routes import build_router
from hermes_hq_connector.sockets import install_ticket_limiter
from test_routes import OP, _Operator, bearer

HQ = "/api/plugins/hq"
CONNECTOR = Path(__file__).resolve().parent.parent / "hq" / "hq_connector"


# ---- fixtures -------------------------------------------------------------------------------------

@pytest.fixture
def app(provider):
    from hermes_cli.dashboard_auth.middleware import gated_auth_middleware
    from hermes_cli.dashboard_auth.routes import router as core_auth_router
    from hermes_cli.dashboard_auth.token_auth import token_auth_middleware

    clear_providers()
    clear_token_routes()
    ws_tickets._reset_for_tests()
    for p in (_Operator(), provider):
        register_provider(p)
    register_token_route(PAIR_REDEEM_PATH)
    install_ticket_limiter()
    app = FastAPI()
    app.state.auth_required = True
    app.include_router(core_auth_router)
    app.include_router(build_router(lambda: provider), prefix=HQ)
    app.middleware("http")(gated_auth_middleware)
    app.middleware("http")(token_auth_middleware)
    yield app
    clear_providers()
    clear_token_routes()
    ws_tickets._reset_for_tests()


@pytest.fixture
def http(app):
    with TestClient(app, base_url=ORIGIN) as c:
        yield c


def _device(store, *, profile: str = "", name: str = "Kuda S26", confirm: bool = False) -> DeviceClient:
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label=name, profile=profile, require_confirm=confirm)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name=name,
                             mac_ok=lambda s, code: True)
    c.device_id = device.id
    return c


class Profiles:
    """``state.db`` per profile, written by Hermes' SessionDB (schema + rows), tweaked with SQL."""

    def __init__(self, home: Path):
        self.home = home
        for name in ("linus", "meredith"):
            (home / "profiles" / name).mkdir(parents=True, exist_ok=True)
        self._t = time.time() - 3600

    def path(self, profile: str) -> Path:
        return self.home / "state.db" if profile == "default" else self.home / "profiles" / profile / "state.db"

    def sql(self, profile: str, q: str, args=()):
        conn = sqlite3.connect(self.path(profile), isolation_level=None)
        try:
            return conn.execute(q, args).fetchall()
        finally:
            conn.close()

    def chat(self, profile: str, sid: str, *, title: str = "", source: str = "hq", hidden: int = 0,
             archived: int = 0, active_at: float | None = None, parent: str | None = None, text: str = "") -> str:
        from hermes_state import SessionDB
        db = SessionDB(self.path(profile))
        db.create_session(sid, source=source)
        db.close()
        self._t += 1
        at = self._t if active_at is None else active_at
        self.sql(profile, "UPDATE sessions SET title = ?, hidden = ?, archived = ?, started_at = ?, last_activity_at = ?,"
                          " parent_session_id = ? WHERE id = ?",
                 (title or None, hidden, archived, at, at, parent, sid))
        if text:
            self.sql(profile, "INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', ?, ?)",
                     (sid, text, at))
        return sid

    def compress(self, profile: str, root: str, tip: str, *, title: str = "") -> str:
        """``root`` ends by compression and continues as ``tip`` (a new id, same lineage)."""
        self.sql(profile, "UPDATE sessions SET end_reason = 'compression', ended_at = ? WHERE id = ?", (self._t, root))
        return self.chat(profile, tip, title=title, parent=root)


@pytest.fixture
def env(hermes_home, store, http):
    prof = Profiles(hermes_home)
    phone = _device(store)
    e = types.SimpleNamespace(home=hermes_home, store=store, http=http, prof=prof, phone=phone)

    def call(method: str, path: str, client=None, **kw):
        c = client or phone
        return http.request(method, f"{HQ}/{path}", headers={**bearer(c.device_token()), **kw.pop("headers", {})},
                            **kw)

    refs = iter(range(10 ** 6))

    def create(name: str = "HQ", client=None, **fields):
        body = {"client_ref": f"ref-{next(refs):012d}-xxxx", "name": name, **fields}
        r = call("POST", "projects", client, json=body)
        assert r.status_code == 201, r.text
        return r.json()

    def move(profile: str, member_id: str, project_id, client=None):
        return call("POST", "projects/membership", client,
                    json={"kind": "session", "profile": profile, "member_id": member_id, "project_id": project_id})

    def listing(client=None, **params):
        r = call("GET", "projects", client, params=params)
        assert r.status_code == 200, r.text
        return r.json()

    def chats(project_id: str, client=None, **params):
        return call("GET", f"projects/{project_id}/chats", client, params=params)

    e.call, e.create, e.move, e.listing, e.chats = call, create, move, listing, chats
    return e


def _owner(store, device_id: str) -> str:
    with store._conn() as conn:
        return conn.execute("SELECT owner_id FROM devices WHERE id = ?", (device_id,)).fetchone()[0]


def _set_owner(store, device_id: str, owner: str) -> None:
    with store._conn(write=True) as conn:
        conn.execute("UPDATE devices SET owner_id = ? WHERE id = ?", (owner, device_id))


# ---- AC-P1 schema and migration ------------------------------------------------------------------------

def test_acp1_schema_columns_and_no_content_column(store):
    store.install_id()
    with store._conn() as conn:
        cols = {t: [r[1] for r in conn.execute(f"PRAGMA table_info({t})")]
                for t in ("devices", "projects", "project_members", "project_client_refs")}
        pk = [r[1] for r in sorted(conn.execute("PRAGMA table_info(project_members)"), key=lambda r: r[5]) if r[5]]
    assert "owner_id" in cols["devices"]
    assert cols["projects"] == ["id", "owner_id", "name", "name_key", "emoji", "color", "folder_path", "archived",
                                "rev", "created_at", "updated_at", "created_by_device"]
    assert cols["project_members"] == ["owner_id", "kind", "profile", "member_id", "project_id", "added_at",
                                       "added_by_device"]
    assert cols["project_client_refs"] == ["owner_id", "device_id", "client_ref", "project_id", "created_at"]
    assert pk == ["owner_id", "kind", "profile", "member_id"]
    every = {c for t in ("projects", "project_members", "project_client_refs") for c in cols[t]}
    assert not every & {"title", "preview", "prompt", "message", "content", "text"}


def test_acp1_migration_stamps_operator_owner_on_active_devices_only(hermes_home):
    from hermes_hq_connector.store import Store
    db = hermes_home / "hq" / "hq.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db)
    conn.executescript("""
        CREATE TABLE devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, reported_name TEXT NOT NULL DEFAULT '',
          profile TEXT NOT NULL DEFAULT '', jwk_x TEXT NOT NULL, jwk_y TEXT NOT NULL, thumbprint TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL, pairing_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, confirmed_at INTEGER,
          last_seen INTEGER, revoked_at INTEGER, revoked_by TEXT NOT NULL DEFAULT '',
          revoke_reason TEXT NOT NULL DEFAULT '');
        INSERT INTO devices (id, label, jwk_x, jwk_y, thumbprint, status, created_at)
          VALUES ('d_a', 'a', 'x', 'y', 't1', 'active', 1), ('d_p', 'p', 'x', 'y', 't2', 'pending', 1),
                 ('d_r', 'r', 'x', 'y', 't3', 'revoked', 1);
    """)
    conn.commit()
    conn.close()
    s = Store()
    assert {d.id: d.owner_id for d in s.list_devices(include_revoked=True)} == {
        "d_a": HQ_OWNER_OPERATOR, "d_p": "", "d_r": ""}


# ---- AC-P3 / HQ-RS-7 owner model ----------------------------------------------------------------------

def test_acp3a_direct_active_redeem_sets_owner_and_device_can_use_projects(env):
    # require_confirmation: false -> active straight from redeem (R-1)
    assert env.store.get_device(env.phone.device_id).status == "active"
    assert _owner(env.store, env.phone.device_id) == HQ_OWNER_OPERATOR
    p = env.create("HQ")
    assert [x["id"] for x in env.listing()["projects"]] == [p["id"]]


def test_acp3a_require_confirmation_false_config_activates_with_owner(hermes_home, store):
    """``hq.require_confirmation: false`` (self-hosted): the admin route passes the setting to
    create_pairing, redeem inserts the device as active, and the same INSERT carries the owner."""
    from conftest import write_config
    write_config(hermes_home, f"hq:\n  public_origin: {ORIGIN}\n  require_confirmation: false\n"
                              "voice:\n  client_direct: false\ndashboard:\n  public_url: https://ai.test\n")
    from hermes_hq_connector.config import load_settings
    settings = load_settings()
    assert settings.require_confirmation is False
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label="Self-hosted", require_confirm=settings.require_confirmation)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name="S",
                             mac_ok=lambda s, code: True)
    assert device.status == "active" and device.owner_id == HQ_OWNER_OPERATOR


def test_acp3_activation_paths_and_invariant(store):
    a = _device(store, name="direct")  # (a) require_confirm False
    b = _device(store, name="confirmed", confirm=True)  # (b) pending, then approve
    c = _device(store, name="denied", confirm=True)  # (c) deny
    d = _device(store, name="expired", confirm=True)  # (c) expiry: approve after the window is a deny
    assert _owner(store, b.device_id) == "" and store.get_device(b.device_id).status == "pending"
    store.confirm_device(b.device_id, approve=True, by="op")
    store.confirm_device(c.device_id, approve=False, by="op")
    store.confirm_device(d.device_id, approve=True, by="op", now=int(time.time()) + 10_000)
    got = {x.id: (x.status, x.owner_id) for x in store.list_devices(include_revoked=True)}
    assert got[a.device_id] == ("active", HQ_OWNER_OPERATOR)
    assert got[b.device_id] == ("active", HQ_OWNER_OPERATOR)
    assert got[c.device_id] == ("revoked", "")
    assert got[d.device_id] == ("revoked", "")
    with store._conn() as conn:  # the invariant (AC-P3)
        assert conn.execute("SELECT COUNT(*) FROM devices WHERE status = 'active' AND owner_id = ''").fetchone()[0] == 0


def test_acp3_every_activation_statement_sets_owner_from_one_helper():
    """R-1: each statement that writes status = 'active' also writes owner_id, from the helper."""
    src = (CONNECTOR / "store.py").read_text()
    tree = ast.parse(src)
    writes = [n for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)
              and "SET status = 'active'" in n.value]
    # confirm_device approve (D9), confirm_by_owner approve (D11 C-V2) and activate_due_recovery
    # (AC-104): all three set the owner in the same statement, from the one helper.
    assert len(writes) == 3, [w.value for w in writes]
    for write in writes:
        assert "owner_id = ?" in write.value, write.value
    inserts = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)
               and n.value.startswith("INSERT INTO devices")]
    # redeem: status is a parameter there, owner_id travels with it; C-V2 pair_visa: status is a
    # parameter too (PO-1 auto-adopts the first owner active, every other phone pending).
    assert len(inserts) == 2
    assert all("owner_id" in sql for sql in inserts), inserts
    # redeem insert + both approval statements + the C-V2 Visa insert (PO-1 first-owner auto-adopt)
    # + activate_due_recovery (AC-104 owner recovery).
    assert src.count("_owner_for_activation(conn,") == 5
    assert "owner_id = _owner_for_activation(conn, row) if status == \"active\" else \"\"" in src
    for fn in ("create_pairing", "redeem", "confirm_device"):
        node = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == fn)
        assert "owner" not in {a.arg for a in node.args.args + node.args.kwonlyargs}


def test_acp3_no_route_body_or_header_can_set_owner(env):
    p = env.call("POST", "projects", json={"client_ref": "r" * 16, "name": "Mine", "owner_id": "owner:evil"},
                 headers={"X-HQ-Owner": "owner:evil", "X-Owner-Id": "owner:evil"})
    assert p.status_code == 201
    with env.store._conn() as conn:
        assert conn.execute("SELECT owner_id FROM projects").fetchall()[0][0] == HQ_OWNER_OPERATOR
    assert _owner(env.store, env.phone.device_id) == HQ_OWNER_OPERATOR
    evil = _device(env.store, name="evil")
    _set_owner(env.store, evil.device_id, "owner:evil")
    assert env.listing(evil)["projects"] == []


def test_hqrs7_two_devices_same_owner_share_projects_and_members(env):
    env.prof.chat("linus", "s_l1", title="D8")
    second = _device(env.store, name="Second phone")
    p = env.create("HQ")
    assert env.move("linus", "s_l1", p["id"], client=second).status_code == 200
    a, b = env.listing(), env.listing(second)
    assert a == b and a["members"] == [{"kind": "session", "profile": "linus", "member_id": "s_l1",
                                        "project_id": p["id"]}]


def test_hqrs7_other_owner_gets_404_on_every_route_and_lists_nothing(env):
    env.prof.chat("linus", "s_l1")
    p = env.create("HQ")
    env.move("linus", "s_l1", p["id"])
    other = _device(env.store, name="Other owner")
    _set_owner(env.store, other.device_id, "owner:someone-else")
    assert env.listing(other) == {"projects": [], "members": [], "limits": P.LIMITS}
    pid = p["id"]
    rs = [env.call("PATCH", f"projects/{pid}", other, json={"if_rev": 1, "name": "x"}),
          env.call("DELETE", f"projects/{pid}", other),
          env.move("linus", "s_l1", pid, client=other),
          env.chats(pid, other)]
    assert [(r.status_code, r.json()) for r in rs] == [(404, {"error": "unknown_project"})] * 4
    assert env.listing()["projects"][0]["name"] == "HQ"  # untouched


def test_hqrs7_empty_owner_gets_403_device_scope_everywhere_audited(env):
    p = env.create("HQ")
    _set_owner(env.store, env.phone.device_id, "")
    pid = p["id"]
    rs = [env.call("GET", "projects"), env.call("POST", "projects", json={"client_ref": "x" * 16, "name": "A"}),
          env.call("PATCH", f"projects/{pid}", json={"if_rev": 1}), env.call("DELETE", f"projects/{pid}"),
          env.move("default", "s1", pid), env.chats(pid)]
    assert [(r.status_code, r.json()) for r in rs] == [(403, {"error": "device_scope"})] * 6
    assert audit_text(env.home).count('"reason":"empty_owner"') == 6


def test_hqrs7_operator_session_has_no_owner(env):
    r = env.http.get(f"{HQ}/projects", headers=OP)
    assert r.status_code == 403 and r.json() == {"error": "device_scope"}
    assert '"reason":"not_device"' in audit_text(env.home)


def test_capabilities_and_contract_pin_projects_feature(env):
    r = env.call("GET", "capabilities")
    assert r.json()["features"]["projects"] == PROJECTS_FEATURE == {"version": 1, "folders": True}  # D9b
    from hermes_hq_connector.contract import load_manifest
    assert load_manifest()["connector_features"]["projects"] == PROJECTS_FEATURE


# ---- AC-P2 routes, shapes, idempotency (RC-C3), error codes -----------------------------------------------

def test_acp2_create_shape_and_list_shape(env):
    p = env.create("  HQ\u200b  app ", emoji="\U0001F4F1", color="teal")
    assert P.PROJECT_ID_RE.match(p["id"])
    assert {k: p[k] for k in ("name", "emoji", "color", "folder", "archived", "rev", "member_count")} == {
        "name": "HQ app", "emoji": "\U0001F4F1", "color": "teal", "folder": None, "archived": False, "rev": 1,
        "member_count": 0}
    body = env.listing()
    assert set(body) == {"projects", "members", "limits"}
    assert body["limits"] == {"active": 30, "total": 100, "members": 2000}
    assert set(body["projects"][0]) == {"id", "name", "emoji", "color", "folder", "archived", "rev", "created_at",
                                        "updated_at", "member_count"}


def test_acp2_client_ref_idempotent_for_same_device_same_owner_only(env):
    body = {"client_ref": "retry-ref-0000000001", "name": "HQ"}
    r1 = env.call("POST", "projects", json=body)
    r2 = env.call("POST", "projects", json=body)
    assert r1.status_code == 201 and r2.status_code == 200 and r1.json()["id"] == r2.json()["id"]
    with env.store._conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM projects").fetchone()[0] == 1
    # same owner, another device: a new request (the name check refuses it), never the project
    sibling = _device(env.store, name="Sibling")
    r3 = env.call("POST", "projects", sibling, json=body)
    assert r3.status_code == 409 and r3.json() == {"error": "name_taken"}
    r3b = env.call("POST", "projects", sibling, json={**body, "name": "Other"})
    assert r3b.status_code == 201 and r3b.json()["id"] != r1.json()["id"]
    # another owner, same ref: its own new project
    other = _device(env.store, name="Other owner")
    _set_owner(env.store, other.device_id, "owner:other")
    r4 = env.call("POST", "projects", other, json=body)
    assert r4.status_code == 201 and r4.json()["id"] != r1.json()["id"]
    assert [x["id"] for x in env.listing(other)["projects"]] == [r4.json()["id"]]


def test_acp2_client_ref_expires_after_24h(env):
    body = {"client_ref": "retry-ref-0000000002", "name": "HQ"}
    first = env.call("POST", "projects", json=body).json()
    with env.store._conn(write=True) as conn:  # the retry reference is now 25 h old
        conn.execute("UPDATE project_client_refs SET created_at = created_at - ?", (25 * 3600,))
    r = env.call("POST", "projects", json=body)
    assert r.status_code == 409 and r.json() == {"error": "name_taken"}  # treated as new, not a replay
    assert first["id"]


@pytest.mark.parametrize("name", ["", "   ", "\u200b\u200e", "x" * 41, 7, None])
def test_acp2_bad_name(env, name):
    r = env.call("POST", "projects", json={"client_ref": "r" * 16, "name": name})
    assert r.status_code == 422 and r.json() == {"error": "bad_name"}


def test_acp2_name_taken_case_and_invisible_insensitive(env):
    env.create("HQ")
    for dup in ("hq", " HQ ", "H\u200bQ", "H\u202eQ", "HQ\n"):
        r = env.call("POST", "projects", json={"client_ref": "d" * 16 + str(len(dup)), "name": dup})
        assert r.status_code == 409 and r.json() == {"error": "name_taken"}, dup


@pytest.mark.parametrize("emoji,ok", [
    ("\U0001F4F1", True), ("\U0001F6D2", True), ("\u2764\ufe0f", True), ("\U0001F44D\U0001F3FD", True),
    ("\U0001F468\u200d\U0001F4BB", True), ("\U0001F1FF\U0001F1FC", True), ("1\ufe0f\u20e3", True),
    ("\U0001F3F4\U000E0067\U000E0062\U000E0073\U000E0063\U000E0074\U000E007F", True),
    ("a", False), ("HQ", False), ("\U0001F4F1\U0001F6D2", False), ("\U0001F4F1 ", False), ("\n", False),
    ("\U0001F1FF", False), ("\u200d", False), (5, False)])
def test_acp2_emoji_is_one_grapheme(env, emoji, ok):
    r = env.call("POST", "projects", json={"client_ref": "e" * 16, "name": "E", "emoji": emoji})
    assert (r.status_code == 201) is ok, (emoji, r.text)
    if not ok:
        assert r.json() == {"error": "bad_emoji"}


def test_acp2_color_from_palette_only(env):
    for bad in ("#ff0000", "red", "Teal", 3):
        r = env.call("POST", "projects", json={"client_ref": "c" * 16, "name": "C", "color": bad})
        assert r.status_code == 422 and r.json() == {"error": "bad_color"}
    for i, good in enumerate(("slate", "blue", "teal", "green", "amber", "orange", "rose", "violet")):
        assert env.call("POST", "projects", json={"client_ref": f"c{i}" * 8, "name": good, "color": good}).status_code == 201


def test_acp2_folder_path_refused_with_no_folder_roots(env):  # D9b: A-2 default (was _in_d9)
    r = env.call("POST", "projects", json={"client_ref": "f" * 16, "name": "F", "folder_path": "/home/user/work/hq"})
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}
    p = env.create("G")
    r = env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "folder_path": "/etc"})
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}
    assert env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "folder_path": None}).status_code == 200
    assert "/home/user/work/hq" not in audit_text(env.home) and "/etc" not in audit_text(env.home)


def test_acp2_patch_edit_archive_restore_and_stale_rev(env):
    p = env.create("HQ")
    r = env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "name": "HQ app", "emoji": "\U0001F4F1",
                                                       "color": "blue"})
    assert r.status_code == 200 and r.json()["rev"] == 2 and r.json()["name"] == "HQ app"
    stale = env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "name": "Late"})
    assert stale.status_code == 409 and stale.json() == {"error": "stale_rev"}
    arch = env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 2, "archived": True})
    assert arch.json()["archived"] is True and arch.json()["rev"] == 3
    assert env.listing()["projects"] == []
    assert [x["id"] for x in env.listing(include_archived="1")["projects"]] == [p["id"]]
    back = env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 3, "archived": False})
    assert back.json()["archived"] is False
    for bad in ({"if_rev": "3"}, {}, {"if_rev": True}, {"if_rev": 4, "archived": "yes"}):
        assert env.call("PATCH", f"projects/{p['id']}", json=bad).status_code == 422


def test_acp2_patch_rename_to_taken_name(env):
    env.create("HQ")
    q = env.create("Zim")
    r = env.call("PATCH", f"projects/{q['id']}", json={"if_rev": 1, "name": "hq"})
    assert r.status_code == 409 and r.json() == {"error": "name_taken"}


def test_acp2_limit_projects_30_active_100_total(env):
    for i in range(30):
        env.create(f"P{i}")
    r = env.call("POST", "projects", json={"client_ref": "z" * 16, "name": "P30"})
    assert r.status_code == 409 and r.json() == {"error": "limit_projects"}
    first = env.listing()["projects"][0]
    env.call("PATCH", f"projects/{first['id']}", json={"if_rev": 1, "archived": True})
    p31 = env.create("P30")
    r = env.call("PATCH", f"projects/{first['id']}", json={"if_rev": 2, "archived": False})
    assert r.status_code == 409 and r.json() == {"error": "limit_projects"}  # restore needs a free slot
    assert p31


def test_acp2_limit_total(env, monkeypatch):
    monkeypatch.setattr(P, "PROJECTS_MAX_TOTAL", 2)
    a = env.create("A")
    env.call("PATCH", f"projects/{a['id']}", json={"if_rev": 1, "archived": True})
    env.create("B")
    r = env.call("POST", "projects", json={"client_ref": "t" * 16, "name": "C"})
    assert r.status_code == 409 and r.json() == {"error": "limit_projects"}


def test_acp2_limit_members(env, monkeypatch):
    monkeypatch.setattr(P, "PROJECT_MEMBERS_MAX", 2)
    for sid in ("s1", "s2", "s3"):
        env.prof.chat("default", sid)
    p = env.create("HQ")
    q = env.create("Zim")
    assert env.move("default", "s1", p["id"]).status_code == 200
    assert env.move("default", "s2", p["id"]).status_code == 200
    r = env.move("default", "s3", p["id"])
    assert r.status_code == 409 and r.json() == {"error": "limit_members"}
    assert env.move("default", "s2", q["id"]).status_code == 200  # a move is not a new member


def test_acp2_membership_into_archived_project_refused(env):
    env.prof.chat("default", "s1")
    p = env.create("HQ")
    env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "archived": True})
    r = env.move("default", "s1", p["id"])
    assert r.status_code == 404 and r.json() == {"error": "unknown_project"}


def test_acp2_body_limits(env):
    r = env.call("POST", "projects", content=b"{" + b" " * 5000 + b"}", headers={"Content-Type": "application/json"})
    assert r.status_code == 413
    r = env.call("POST", "projects", content=b"[1]", headers={"Content-Type": "application/json"})
    assert r.status_code == 400 and r.json() == {"error": "bad_json"}
    r = env.call("POST", "projects", json={"client_ref": "short", "name": "x"})
    assert r.status_code == 422 and r.json() == {"error": "bad_client_ref"}


# ---- AC-P4 one project per chat ---------------------------------------------------------------------------

def test_acp4_move_returns_previous_and_one_row(env):
    env.prof.chat("linus", "s1")
    a, b = env.create("A"), env.create("B")
    r1 = env.move("linus", "s1", a["id"])
    assert r1.json() == {"member": {"kind": "session", "profile": "linus", "member_id": "s1", "project_id": a["id"]},
                         "previous_project_id": None}
    r2 = env.move("linus", "s1", b["id"])
    assert r2.json()["previous_project_id"] == a["id"] and r2.json()["member"]["project_id"] == b["id"]
    r3 = env.move("linus", "s1", b["id"])  # idempotent
    assert r3.json()["previous_project_id"] == b["id"]
    r4 = env.move("linus", "s1", None)
    assert r4.json() == {"member": None, "previous_project_id": b["id"]}
    assert env.move("linus", "s1", None).json() == {"member": None, "previous_project_id": None}


def test_acp4_primary_key_makes_a_second_row_impossible(env):
    a, b = env.create("A"), env.create("B")
    with env.store._conn(write=True) as conn:
        conn.execute("INSERT INTO project_members VALUES (?, 'session', 'linus', 's1', ?, 1, 'd')",
                     (HQ_OWNER_OPERATOR, a["id"]))
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO project_members VALUES (?, 'session', 'linus', 's1', ?, 2, 'd')",
                         (HQ_OWNER_OPERATOR, b["id"]))
    with env.store._conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM project_members").fetchone()[0] == 1


# ---- AC-P5 delete removes the grouping only ---------------------------------------------------------------

def test_acp5_delete_removes_grouping_only(env):
    env.prof.chat("linus", "s1", title="One")
    env.prof.chat("meredith", "s2", title="Two", archived=0)
    p = env.create("HQ")
    env.move("linus", "s1", p["id"])
    env.move("meredith", "s2", p["id"])
    before = {pr: env.prof.sql(pr, "SELECT id, archived, hidden, title FROM sessions") for pr in ("linus", "meredith")}
    r = env.call("DELETE", f"projects/{p['id']}")
    assert r.status_code == 200 and r.json() == {"deleted": p["id"], "members_removed": 2}
    after = {pr: env.prof.sql(pr, "SELECT id, archived, hidden, title FROM sessions") for pr in ("linus", "meredith")}
    assert before == after
    with env.store._conn() as conn:
        assert [conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                for t in ("projects", "project_members", "project_client_refs")] == [0, 0, 0]
    assert env.call("DELETE", f"projects/{p['id']}").status_code == 404


def test_acp5_projects_modules_call_no_gateway_and_no_session_method():
    for name in ("projects.py", "routes_projects.py"):
        tree = ast.parse((CONNECTOR / name).read_text())
        mods = {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
        mods |= {n.module or "" for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)}
        assert not {m for m in mods if m.startswith(("tui_gateway", "gateway", "hermes_cli.web"))}, name
        strings = {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)}
        assert not {s for s in strings if s.startswith("session.")}, name
        assert not {s for s in strings if "UPDATE sessions" in s or "DELETE FROM sessions" in s}, name


# ---- AC-P6 / HQ-RS-11 movable sessions only --------------------------------------------------------------

def test_acp6_not_movable(env):
    p = env.create("HQ")
    env.prof.chat("linus", "bot", title="Bot Chat", hidden=1, source="hq")
    env.prof.chat("linus", "room", source="bot_room")
    env.prof.chat("linus", "kan", source="kanban")
    env.prof.chat("linus", "hid", hidden=1)
    cases = [("nobody", "s1"), ("linus", "missing"), ("linus", "bot"), ("linus", "room"), ("linus", "kan"),
             ("linus", "hid")]
    for profile, sid in cases:
        r = env.move(profile, sid, p["id"])
        assert (r.status_code, r.json()) == (422, {"error": "not_movable"}), (profile, sid)
    r = env.call("POST", "projects/membership",
                 json={"kind": "room", "profile": "linus", "member_id": "s1", "project_id": p["id"]})
    assert r.status_code == 422


def test_hqrs11_chats_never_return_hidden_or_system_rows_stored_by_hand(env):
    p = env.create("HQ")
    env.prof.chat("linus", "ok", title="Visible")
    for sid, kw in (("kan", {"source": "kanban"}), ("tool", {"source": "tool"}), ("one", {"source": "oneshot"}),
                    ("hid", {"hidden": 1}), ("room", {"source": "bot_room"}),
                    ("bot", {"title": "Bot Chat", "hidden": 1})):
        env.prof.chat("linus", sid, **kw)
    env.move("linus", "ok", p["id"])
    with env.store._conn(write=True) as conn:
        for sid in ("kan", "tool", "one", "hid", "room", "bot", "gone"):
            conn.execute("INSERT INTO project_members VALUES (?, 'session', 'linus', ?, ?, 1, 'd')",
                         (HQ_OWNER_OPERATOR, sid, p["id"]))
    r = env.chats(p["id"], include_archived="1")
    assert [c["id"] for c in r.json()["chats"]] == ["ok"]


# ---- AC-P9 chats ----------------------------------------------------------------------------------------

def test_acp9_chats_shape_order_paging_and_archived(env):
    p = env.create("HQ")
    env.prof.chat("linus", "old", title="Old", active_at=1000.0, text="first prompt")
    env.prof.chat("meredith", "mid", title="Mid", active_at=2000.0)
    env.prof.chat("default", "new", title="New", active_at=3000.0)
    env.prof.chat("linus", "arch", title="Archived", active_at=4000.0)
    for prof, sid in (("linus", "old"), ("meredith", "mid"), ("default", "new"), ("linus", "arch")):
        assert env.move(prof, sid, p["id"]).status_code == 200
    env.prof.sql("linus", "UPDATE sessions SET archived = 1 WHERE id = 'arch'")
    body = env.chats(p["id"]).json()
    assert [c["id"] for c in body["chats"]] == ["new", "mid", "old"] and body["next"] is None
    row = body["chats"][2]
    assert set(row) == {"id", "title", "preview", "started_at", "message_count", "source", "_lineage_root_id",
                        "profile", "last_active", "archived"}
    assert row["profile"] == "linus" and row["title"] == "Old" and row["preview"] == "first prompt"
    assert row["archived"] is False and row["last_active"] == 1000.0
    withar = env.chats(p["id"], include_archived="1").json()["chats"]
    assert [c["id"] for c in withar][0] == "arch" and withar[0]["archived"] is True
    page1 = env.chats(p["id"], limit="2").json()
    assert [c["id"] for c in page1["chats"]] == ["new", "mid"] and isinstance(page1["next"], str)
    assert len(page1["next"]) <= 256
    page2 = env.chats(p["id"], limit="2", before=page1["next"]).json()
    assert [c["id"] for c in page2["chats"]] == ["old"] and page2["next"] is None


def test_acp9_titles_read_at_request_time_and_hq_db_unchanged(env):
    p = env.create("HQ")
    env.prof.chat("linus", "s1", title="Before")
    env.move("linus", "s1", p["id"])
    assert env.chats(p["id"]).json()["chats"][0]["title"] == "Before"

    def dump():
        with env.store._conn() as conn:
            return [conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall() for t in
                    ("projects", "project_members", "project_client_refs", "meta")]
    snap = [[tuple(r) for r in t] for t in dump()]
    env.prof.sql("linus", "UPDATE sessions SET title = 'After' WHERE id = 's1'")
    assert env.chats(p["id"]).json()["chats"][0]["title"] == "After"
    assert [[tuple(r) for r in t] for t in dump()] == snap


@pytest.mark.parametrize("limit", ["0", "201", "abc", "-1", "1.5", "1e2"])
def test_acp9_bad_limit(env, limit):
    p = env.create("HQ")
    r = env.chats(p["id"], limit=limit)
    assert r.status_code == 400 and r.json() == {"error": "bad_limit"}


def test_acp9_limit_200_accepted(env):
    p = env.create("HQ")
    assert env.chats(p["id"], limit="200").status_code == 200


# ---- AC-P22 lineage (server half) ---------------------------------------------------------------------

def test_acp22_compressed_chat_stays_in_project(env):
    p = env.create("HQ")
    env.prof.chat("linus", "root1", title="D8 work")
    env.move("linus", "root1", p["id"])
    env.prof.compress("linus", "root1", "tip1")
    rows = env.chats(p["id"]).json()["chats"]
    assert [(c["id"], c["_lineage_root_id"], c["title"]) for c in rows] == [("tip1", "root1", "D8 work")]
    # filing by the tip id stores the root (lineage resolved in that profile's own state.db)
    q = env.create("Zim")
    r = env.move("linus", "tip1", q["id"])
    assert r.json()["member"]["member_id"] == "root1" and r.json()["previous_project_id"] == p["id"]


# ---- AC-P3a / HQ-RS-13 pinned devices ------------------------------------------------------------------

def test_hqrs13_pinned_device(env):
    env.prof.chat("linus", "l1", title="Linus chat")
    env.prof.chat("meredith", "m1", title="Meredith chat")
    p = env.create("HQ")
    env.move("linus", "l1", p["id"])
    env.move("meredith", "m1", p["id"])
    pinned = _device(env.store, profile="linus", name="Linus-only")
    body = env.listing(pinned)
    assert body["members"] == [{"kind": "session", "profile": "linus", "member_id": "l1", "project_id": p["id"]}]
    assert body["projects"][0]["member_count"] == 1
    assert env.listing()["projects"][0]["member_count"] == 2
    assert [c["id"] for c in env.chats(p["id"], pinned).json()["chats"]] == ["l1"]
    for sid in ("m1", "does-not-exist"):  # the same answer whether or not it exists
        r = env.move("meredith", sid, p["id"], client=pinned)
        assert (r.status_code, r.json()) == (404, {"error": "unknown_project"})
    for bad in ("../default", "default", 7, None):
        r = env.call("POST", "projects/membership", pinned,
                     json={"kind": "session", "profile": bad, "member_id": "l1", "project_id": p["id"]})
        assert (r.status_code, r.json()) == (404, {"error": "unknown_project"})
    assert env.move("linus", "l1", None, client=pinned).status_code == 200  # its own profile: allowed
    for r in (env.call("POST", "projects", pinned, json={"client_ref": "p" * 16, "name": "X"}),
              env.call("PATCH", f"projects/{p['id']}", pinned, json={"if_rev": 1, "name": "Y"}),
              env.call("PATCH", f"projects/{p['id']}", pinned, json={"if_rev": 1, "archived": True}),
              env.call("DELETE", f"projects/{p['id']}", pinned)):
        assert (r.status_code, r.json()) == (403, {"error": "device_scope"})


def test_hqrs13_pinned_cursor_pages_own_profile_only(env):
    p = env.create("HQ")
    for i in range(3):
        env.prof.chat("linus", f"l{i}")
        env.prof.chat("meredith", f"m{i}")
        env.move("linus", f"l{i}", p["id"])
        env.move("meredith", f"m{i}", p["id"])
    pinned = _device(env.store, profile="linus", name="Linus-only")
    seen, before = [], None
    while True:
        params = {"limit": "1", **({"before": before} if before else {})}
        body = env.chats(p["id"], pinned, **params).json()
        seen += [c["id"] for c in body["chats"]]
        before = body["next"]
        if not before:
            break
    assert sorted(seen) == ["l0", "l1", "l2"]


# ---- AC-P24 / HQ-RS-14 input validation before any file or database ----------------------------------------

@pytest.fixture
def spy(monkeypatch):
    """Fails the test if anything opens a state.db or resolves a profile directory."""
    calls: list[str] = []

    def boom(name):
        def f(*a, **k):
            calls.append(name)
            raise AssertionError(f"{name} called")
        return f
    monkeypatch.setattr(M, "_ro_connect", boom("_ro_connect"))
    monkeypatch.setattr(M, "state_db", boom("state_db"))
    monkeypatch.setattr(M, "profile_home", boom("profile_home"))
    return calls


@pytest.mark.parametrize("profile", ["../default", "default/../x", "x" * 65, "Linus", "", "a/b", 7, None, ["x"], "linus\n", "default\n"])
def test_hqrs14_invalid_profile_refused_before_any_file_never_echoed(env, spy, profile):
    p = env.create("HQ")
    r = env.call("POST", "projects/membership",
                 json={"kind": "session", "profile": profile, "member_id": "s1", "project_id": p["id"]})
    assert (r.status_code, r.json()) == (422, {"error": "not_movable"})
    assert spy == []
    if isinstance(profile, str) and profile:
        assert profile not in r.text and profile not in audit_text(env.home)


def test_hqrs14_symlinked_profile_dir_is_not_a_profile(env):
    target = env.home / "elsewhere"
    target.mkdir()
    (env.home / "profiles" / "sneaky").symlink_to(target, target_is_directory=True)
    env.prof.chat("linus", "s1")
    import shutil
    shutil.copy(env.prof.path("linus"), target / "state.db")
    p = env.create("HQ")
    r = env.move("sneaky", "s1", p["id"])
    assert (r.status_code, r.json()) == (422, {"error": "not_movable"})


@pytest.mark.parametrize("member_id", ["a'b", "50%", "a/b", "../x", "", "x" * 129, 5, None, "s1\n"])
def test_hqrs14_invalid_member_id_refused_before_any_file(env, spy, member_id):
    p = env.create("HQ")
    r = env.call("POST", "projects/membership",
                 json={"kind": "session", "profile": "linus", "member_id": member_id, "project_id": p["id"]})
    assert (r.status_code, r.json()) == (422, {"error": "not_movable"})
    assert spy == []


@pytest.mark.parametrize("pid", ["prj_short", "prj_" + "a" * 23, "prj_" + "a" * 21 + "!", "PRJ_" + "a" * 22, 5, "prj_" + "a" * 22 + "\n"])
def test_hqrs14_invalid_project_id(env, spy, pid):
    r = env.call("POST", "projects/membership",
                 json={"kind": "session", "profile": "linus", "member_id": "s1", "project_id": pid})
    assert (r.status_code, r.json()) == (404, {"error": "unknown_project"})
    if isinstance(pid, str):
        pp = pid.replace("\n", "%0A")  # a raw newline can't go in a URL; the server decodes %0A back to "\n"
        for method, path, kw in (("PATCH", f"projects/{pp}", {"json": {"if_rev": 1}}),
                                 ("DELETE", f"projects/{pp}", {}), ("GET", f"projects/{pp}/chats", {})):
            r = env.call(method, path, **kw)
            assert (r.status_code, r.json()) == (404, {"error": "unknown_project"}), (method, pid)
        assert pid not in audit_text(env.home)
    assert spy == []


def test_hqrs14_cursor_tampered_made_up_and_cross_device(env, spy):
    p = env.create("HQ")
    key = P._cursor_key(env.store)
    good = P.mint_cursor(key, device_id=env.phone.device_id, project_id=p["id"], last_active=1.0, sort_hash="ab")
    payload, mac = good.split(".")
    other = _device(env.store, name="Other")
    q = env.create("Zim")
    bad = [payload[:-1] + ("A" if payload[-1] != "A" else "B") + "." + mac,  # tampered payload
           payload + "." + mac[:-1] + ("A" if mac[-1] != "A" else "B"),  # tampered mac
           "eyJ2IjoxfQ.AAAAAAAAAAAAAAAAAAAAAA", "not-a-cursor", "a.b.c", "x" * 300, "%00.%00"]
    for cur in bad:
        r = env.chats(p["id"], before=cur)
        assert (r.status_code, r.json()) == (400, {"error": "bad_cursor"}), cur
    assert env.chats(p["id"], other, before=good).status_code == 400  # bound to the device
    assert env.chats(q["id"], before=good).status_code == 400  # bound to the project
    assert spy == []
    forged_key = P.mint_cursor(b"k" * 32, device_id=env.phone.device_id, project_id=p["id"], last_active=1.0,
                               sort_hash="ab")
    assert env.chats(p["id"], before=forged_key).status_code == 400


def test_hqrs14_state_db_reads_use_ro_connect_and_bound_constants_only():
    """Static: every execute() on a connection from ``_ro_connect`` passes a module-level
    ``_SQL_*`` constant, never a formatted string, and every state.db open is ``_ro_connect``."""
    src = (CONNECTOR / "projects.py").read_text()
    tree = ast.parse(src)
    assert "sqlite3.connect" not in src
    consts = {t.id for n in tree.body if isinstance(n, ast.Assign) for t in n.targets
              if isinstance(t, ast.Name) and t.id.startswith("_SQL_")}
    consts |= {t.id for n in ast.walk(tree) if isinstance(n, ast.Try) for b in n.body if isinstance(b, ast.Assign)
               for t in b.targets if isinstance(t, ast.Name) and t.id.startswith("_SQL_")}
    assert consts >= {"_SQL_SESSION", "_SQL_CHILD", "_SQL_PREVIEW"}
    state_fns = ["resolve_movable", "_chat_rows", "_lineage_root", "_lineage_chain"]
    for fn in state_fns:
        node = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == fn)
        calls = [c for c in ast.walk(node) if isinstance(c, ast.Call) and isinstance(c.func, ast.Attribute)
                 and c.func.attr == "execute"]
        assert calls, fn
        for c in calls:
            assert isinstance(c.args[0], ast.Name) and c.args[0].id in consts, (fn, ast.dump(c.args[0]))
            assert len(c.args) == 2 and isinstance(c.args[1], ast.Tuple), fn
        opens = [c for c in ast.walk(node) if isinstance(c, ast.Call) and isinstance(c.func, ast.Attribute)
                 and c.func.attr in ("connect", "_ro_connect")]
        assert all(c.func.attr == "_ro_connect" for c in opens), fn
    for name in ("_SQL_SESSION", "_SQL_CHILD", "_SQL_PREVIEW"):
        assert getattr(P, name).count("?") == 1


# ---- AC-P10 audit and rate limits ----------------------------------------------------------------------

def test_acp10_audit_has_no_names_paths_or_client_profiles(env):
    env.prof.chat("linus", "s1")
    p = env.create("Secret Plan Alpha", emoji="\U0001F4F1")
    env.move("linus", "s1", p["id"])
    env.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "name": "Secret Plan Beta"})
    env.call("POST", "projects", json={"client_ref": "q" * 16, "name": "Secret Plan Beta"})  # 409
    env.call("POST", "projects", json={"client_ref": "w" * 16, "name": "W", "folder_path": "/srv/private/repo"})
    env.call("POST", "projects/membership", json={"kind": "session", "profile": "evil-prof", "member_id": "s1",
                                                  "project_id": p["id"]})
    env.call("POST", "projects/membership", json={"kind": "session", "profile": "../../etc", "member_id": "s1",
                                                  "project_id": p["id"]})
    env.call("DELETE", f"projects/{p['id']}")
    text = audit_text(env.home)
    for needle in ("Secret Plan", "/srv/private", "evil-prof", "../../etc", "\U0001F4F1", '"profile"', "linus"):
        assert needle not in text, needle
    lines = [ln for ln in text.splitlines() if '"event":"projects"' in ln]
    assert len(lines) >= 7
    assert all('"device_id"' in ln and '"route"' in ln and '"outcome"' in ln for ln in lines)
    assert f'"project_id":"{p["id"]}"' in text


def test_acp10_write_limit_60_per_10_min(env):
    env.prof.chat("default", "s1")
    p = env.create("HQ")  # 1 write
    codes = [env.move("default", "s1", p["id"]).status_code for _ in range(60)]
    assert codes[:59] == [200] * 59 and codes[59] == 429
    assert env.listing()["projects"]  # reads are a different budget


def test_acp10_reads_share_the_existing_240_limiter(env):
    from hermes_hq_connector.routes_briefs import read_limiter
    for _ in range(240):
        assert read_limiter.allow(env.phone.device_id)
    r = env.call("GET", "projects")
    assert r.status_code == 429 and r.json() == {"error": "rate_limited"}


# ---- operator CLI: hermes hq projects purge (C.7, Kuda 6a) ---------------------------------------------------

def test_cli_projects_purge(env):
    from hermes_hq_connector import cli
    env.prof.chat("linus", "s1")
    p = env.create("HQ")
    env.move("linus", "s1", p["id"])
    parser = argparse.ArgumentParser()
    cli.setup_parser(parser)
    out = io.StringIO()
    assert cli.handle(parser.parse_args(["projects", "purge"]), out=out, store=env.store) == 2  # needs --yes
    assert "--yes" in out.getvalue()
    out = io.StringIO()
    assert cli.handle(parser.parse_args(["projects", "purge", "--yes"]), out=out, store=env.store) == 0
    assert "1 project" in out.getvalue() and "1 membership" in out.getvalue()
    assert env.listing()["projects"] == []
    assert env.prof.sql("linus", "SELECT id FROM sessions") == [("s1",)]
    assert '"event":"projects_purge"' in audit_text(env.home)
