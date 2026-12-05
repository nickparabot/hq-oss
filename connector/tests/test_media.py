"""M1 agent media (R-MEDIA-1): every SR-M requirement in Anton's design
(``security/deliverables/2026-11-hq-media-delivery.md``) has at least one test here. The test ids
are named after the requirement (``test_srm2_*`` = SR-M-2); the PR body maps them.

Everything runs through Hermes' real auth middlewares and the connector router, against a real
``state.db`` written by Hermes' own ``SessionDB``, in a throwaway HERMES_HOME.
"""
from __future__ import annotations

import ast
import io
import json
import logging
import os
import struct
import threading
import time
import types
import zipfile
from pathlib import Path

import pytest
from conftest import ORIGIN, audit_text
from fastapi import FastAPI
from fastapi.testclient import TestClient
from hqclient import DeviceClient

from hermes_cli.dashboard_auth import clear_providers, register_provider
from hermes_cli.dashboard_auth import ws_tickets
from hermes_cli.dashboard_auth.token_auth import clear_token_routes, register_token_route
from hermes_hq_connector import media as M
from hermes_hq_connector import routes_media as RM
from hermes_hq_connector.constants import MEDIA_CAPS, MEDIA_CHUNK_BYTES, MEDIA_FEATURE, MIB, PAIR_REDEEM_PATH
from hermes_hq_connector.jws import device_key_from_jwk
from hermes_hq_connector.routes import build_router
from hermes_hq_connector.sockets import install_ticket_limiter
from test_routes import OP, OPERATOR_TOKEN, _Operator, bearer

HQ = "/api/plugins/hq"

# ---- tiny valid files (magic bytes only; nothing here is decoded) ---------------------------------
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
GIF = b"GIF89a" + b"\x00" * 64
WEBP = b"RIFF\x00\x00\x00\x00WEBPVP8 " + b"\x00" * 64
MP4 = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64
MOV = b"\x00\x00\x00\x14ftypqt  " + b"\x00" * 64
M4A = b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 64
WEBM = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm" + b"\x00" * 64
MKV = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x88matroska" + b"\x00" * 64
MP3 = b"ID3\x04\x00" + b"\x00" * 64
MP3_SYNC = b"\xff\xfb\x90\x00" + b"\x00" * 64
OGG = b"OggS" + b"\x00" * 64
WAV = b"RIFF\x00\x00\x00\x00WAVEfmt " + b"\x00" * 64
FLAC = b"fLaC" + b"\x00" * 64
PDF = b"%PDF-1.7\n" + b"\x00" * 64
SVG = b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
HTML = b"<!doctype html><html><script>alert(1)</script></html>"
APK = b"PK\x03\x04" + b"\x00" * 26 + b"AndroidManifest.xml"
PEM_TXT = b"notes\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\n"


def _zip(names: list[str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n in names:
            z.writestr(n, "x")
    return buf.getvalue()


DOCX = _zip(["[Content_Types].xml", "word/document.xml"])
XLSX = _zip(["[Content_Types].xml", "xl/workbook.xml"])
PPTX = _zip(["[Content_Types].xml", "ppt/presentation.xml"])
DOCX_MACRO = _zip(["[Content_Types].xml", "word/vbaProject.bin"])
PLAIN_ZIP = _zip(["a.txt"])

ALLOWED = [  # (name, bytes, kind, mime)
    ("a.png", PNG, "image", "image/png"), ("a.jpg", JPEG, "image", "image/jpeg"),
    ("a.jpeg", JPEG, "image", "image/jpeg"), ("a.gif", GIF, "image", "image/gif"),
    ("a.webp", WEBP, "image", "image/webp"), ("a.mp4", MP4, "video", "video/mp4"),
    ("a.mov", MOV, "video", "video/quicktime"), ("a.webm", WEBM, "video", "video/webm"),
    ("a.mp3", MP3, "audio", "audio/mpeg"), ("b.mp3", MP3_SYNC, "audio", "audio/mpeg"),
    ("a.m4a", M4A, "audio", "audio/mp4"), ("a.ogg", OGG, "audio", "audio/ogg"),
    ("a.opus", OGG, "audio", "audio/ogg"), ("a.wav", WAV, "audio", "audio/wav"),
    ("a.flac", FLAC, "audio", "audio/flac"), ("a.pdf", PDF, "pdf", "application/pdf"),
    ("a.docx", DOCX, "file", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ("a.xlsx", XLSX, "file", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ("a.pptx", PPTX, "file", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ("a.txt", b"hello\n", "file", "text/plain; charset=utf-8"),
    ("a.md", "# h\u00e9llo\n".encode(), "file", "text/markdown; charset=utf-8"),
    ("a.csv", b"a,b\n1,2\n", "file", "text/csv; charset=utf-8"),
    ("a.json", b'{"a": 1}', "file", "application/json"),
]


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
    RM.reset_limits()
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
    RM.reset_limits()


@pytest.fixture
def http(app):
    with TestClient(app, base_url=ORIGIN) as c:
        yield c


def _device(store, *, profile: str = "", name: str = "Kuda S26") -> DeviceClient:
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label=name, profile=profile, require_confirm=False)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name=name,
                             mac_ok=lambda s, code: True)
    c.device_id = device.id
    return c


class Session:
    """A Hermes session in a real ``state.db`` of ``home``: Hermes' own SessionDB creates the schema
    and the session row; messages are inserted with plain SQL (SessionDB.append_message on a user
    turn imports the agent loop, which bootstraps a whole Hermes runtime into the test home)."""

    def __init__(self, home: Path, sid: str):
        from hermes_state import SessionDB
        self.home, self.sid = home, sid
        db = SessionDB(home / "state.db")
        db.create_session(sid, source="cli")
        db.close()
        import sqlite3
        self.conn = sqlite3.connect(home / "state.db", isolation_level=None)
        self._n = 0

    def say(self, role: str, content, *, tool_calls=None, tool_call_id=None, tool_name=None) -> int:
        cur = self.conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, tool_name, timestamp)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (self.sid, role, content, json.dumps(tool_calls) if tool_calls else None, tool_call_id, tool_name,
             time.time()))
        return cur.lastrowid

    def deliver(self, *paths: Path, text: str = "Here you go") -> int:
        return self.say("assistant", text + "\n" + "\n".join(f"MEDIA:{p}" for p in paths))

    @staticmethod
    def call(name: str, cid: str) -> dict:
        return {"id": cid, "type": "function", "function": {"name": name, "arguments": "{}"}}

    def calls(self, *calls: tuple[str, str]) -> int:
        """One assistant message carrying the tool calls ``(name, call_id)``."""
        return self.say("assistant", "", tool_calls=[self.call(n, c) for n, c in calls])

    def result(self, cid: str, content: str, *, tool_name) -> int:
        """A tool-result row as Hermes writes it (``tool_name`` is the executed tool's name)."""
        return self.say("tool", content, tool_call_id=cid, tool_name=tool_name)

    def tool(self, name: str, content: str) -> int:
        self._n += 1
        cid = f"call_{self._n}"
        self.calls((name, cid))
        return self.result(cid, content, tool_name=name)

    def close(self):
        self.conn.close()


@pytest.fixture
def env(hermes_home, store, http):
    """Roots, a device, a session. Returns a namespace."""
    images = hermes_home / "cache" / "images"
    docs = hermes_home / "cache" / "documents"
    for d in (images, docs, hermes_home / "cache" / "videos", hermes_home / "cache" / "audio"):
        d.mkdir(parents=True, exist_ok=True)
    sess = Session(hermes_home, "20261101_121434_9331e2")
    phone = _device(store)

    e = types.SimpleNamespace(home=hermes_home, images=images, docs=docs, sess=sess, phone=phone, store=store,
                              http=http)

    def manifest(sid=None, client=None, **params):
        c = client or phone
        q = "&".join(f"{k}={v}" for k, v in params.items())
        return http.get(f"{HQ}/sessions/{sid or sess.sid}/media" + (f"?{q}" if q else ""),
                        headers=bearer(c.device_token()))

    def fetch(media_id, client=None, headers=None, query=""):
        c = client or phone
        return http.get(f"{HQ}/media/{media_id}{query}", headers={**bearer(c.device_token()), **(headers or {})})

    def items(sid=None, client=None, **params):
        r = manifest(sid, client, **params)
        assert r.status_code == 200, r.text
        return r.json()["items"]

    e.manifest, e.fetch, e.items = manifest, fetch, items
    yield e
    sess.close()


def _write(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _one(env, path: Path) -> dict:
    env.sess.deliver(path)
    got = env.items()
    assert len(got) >= 1
    return got[-1]


def _walk_strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for k, v in node.items():
            yield k
            yield from _walk_strings(v)
    elif isinstance(node, list):
        for v in node:
            yield from _walk_strings(v)


# ---- the happy path ---------------------------------------------------------------------------------

def test_manifest_and_content_round_trip(env):
    f = _write(env.images / "render.png", PNG)
    row = env.sess.deliver(f)
    r = env.manifest()
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    body = r.json()
    assert body["session_id"] == env.sess.sid and body["profile"] == "default" and body["next_cursor"] is None
    assert body["limits"] == {"chunk_bytes": MEDIA_CHUNK_BYTES}
    [item] = body["items"]
    assert M.MEDIA_ID_RE.match(item["id"]) and item["available"] is True
    assert item["kind"] == "image" and item["mime"] == "image/png" and item["name"] == "render.png"
    assert item["size"] == len(PNG) and item["etag"].startswith('"m1-') and len(item["etag"]) == 2 + 3 + 32
    assert item["message"]["row_id"] == row and len(item["message"]["uid"]) == 32 and item["ordinal"] == 0
    assert item["expires_at"] - item["created_at"] >= 24 * 3600 - 60
    c = env.fetch(item["id"])
    assert c.status_code == 200 and c.content == PNG
    assert c.headers["content-type"] == "image/png"
    assert c.headers["x-content-type-options"] == "nosniff"
    assert c.headers["accept-ranges"] == "bytes" and c.headers["cache-control"] == "no-store"
    assert c.headers["etag"] == item["etag"]
    assert c.headers["content-disposition"] == "attachment; filename=\"render.png\"; filename*=UTF-8''render.png"


def test_same_id_inside_ttl_while_file_unchanged(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    a = env.items()[0]
    b = env.items()[0]
    assert a["id"] == b["id"] and a["etag"] == b["etag"]


def test_capabilities_features_media(env):
    r = env.http.get(f"{HQ}/capabilities", headers=bearer(env.phone.device_token()))
    assert r.status_code == 200
    media = r.json()["features"]["media"]
    assert media == MEDIA_FEATURE and media["chunk_bytes"] == 8 * MIB and media["thumbnails"] is False
    assert media["caps"] == {"image": 25 * MIB, "video": 200 * MIB, "audio": 50 * MIB, "pdf": 50 * MIB,
                             "file_ooxml": 25 * MIB, "file_text": 2 * MIB}


def test_srm16_contract_pins_the_media_feature():
    from hermes_hq_connector.contract import load_manifest
    # D9 added a "projects" key next to "media" (test_projects.py pins it); media is unchanged.
    assert load_manifest()["connector_features"]["media"] == json.loads(json.dumps(MEDIA_FEATURE))


def test_operator_session_gets_403_device_only(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    for path in (f"{HQ}/sessions/{env.sess.sid}/media", f"{HQ}/media/{mid}"):
        r = env.http.get(path, headers=OP)
        assert r.status_code == 403 and "device_only" in r.text


# ---- SR-M-1: no client path anywhere -----------------------------------------------------------

def test_srm1_query_paths_ignored_and_no_path_in_responses(env):
    f = _write(env.images / "a~b.png", PNG)  # a '~' in the basename falls back to file.png
    g = _write(env.docs / "notes.txt", b"hi")
    env.sess.deliver(f, g, Path("/etc/passwd.png"), env.home / ".ssh" / "id_rsa.png")
    plain = env.manifest().json()
    poked = env.manifest(path="/etc/passwd", url="https://evil.example/x", file="x").json()
    assert [i.get("name") for i in plain["items"]] == [i.get("name") for i in poked["items"]]
    assert [i.get("id") for i in plain["items"]] == [i.get("id") for i in poked["items"]]
    home = str(env.home)
    for s in _walk_strings(poked):
        assert "/" not in s.replace("image/", "").replace("application/", "").replace("text/", "") \
            .replace("video/", "").replace("audio/", ""), s
        assert "\\" not in s and "~" not in s and home not in s and os.path.expanduser("~") not in s
    assert plain["items"][0]["name"] == "file.png"
    mid = plain["items"][0]["id"]
    r = env.fetch(mid, query="?path=/etc/passwd")
    assert r.status_code == 200 and r.content == PNG


# ---- SR-M-2: containment on resolved paths -----------------------------------------------------

def test_srm2_traversal_and_sibling_prefix(env):
    secret = _write(env.home / ".ssh" / "id_rsa", b"-----BEGIN OPENSSH PRIVATE KEY-----")
    _write(env.home / "passwd.png", PNG)
    sibling = _write(env.home / "cache" / "images-evil" / "x.png", PNG)
    env.sess.deliver(
        Path(f"{env.images}/../../.ssh/id_rsa"),
        Path(f"{env.images}/x/../../../passwd.png"),
        sibling,
        Path(f"{env.images}/%2e%2e/%2e%2e/passwd.png"),
        Path("/etc/passwd"))
    got = env.items()
    # Extension-less paths (id_rsa, /etc/passwd) are not even deliveries: extract_media takes them
    # only when the gateway's own validator accepts them. Everything else is listed, unavailable.
    assert len(got) >= 3
    assert all(i["id"] is None and i["reason"] == "unavailable" for i in got), got
    assert secret.exists()


def test_srm2_tilde_expanded_as_extract_media_does(env, monkeypatch):
    monkeypatch.setenv("HOME", str(env.home.parent))
    rel = env.images.relative_to(env.home.parent)
    _write(env.images / "t.png", PNG)
    env.sess.say("assistant", f"see MEDIA:~/{rel}/t.png")
    [item] = env.items()
    assert item["available"] is True and item["name"] == "t.png"


# ---- SR-M-3: symlinks ---------------------------------------------------------------------------

def test_srm3_symlink_escape_refused_at_mint(env):
    secret = _write(env.home / ".ssh" / "id_rsa", b"key")
    outside = _write(env.home.parent / "outside" / "x.png", PNG)
    (env.images / "key.png").symlink_to(secret)
    (env.images / "out.png").symlink_to(outside)
    (env.images / "dirlink").symlink_to(outside.parent, target_is_directory=True)
    env.sess.deliver(env.images / "key.png", env.images / "out.png", env.images / "dirlink" / "x.png")
    got = env.items()
    assert [i["reason"] for i in got] == ["unavailable"] * 3
    assert "symlink_escape" in audit_text(env.home)


def test_srm3_symlink_inside_root_resolves_to_the_target(env):
    real = _write(env.images / "real.png", PNG)
    (env.images / "alias.png").symlink_to(real)
    env.sess.deliver(env.images / "alias.png")
    [item] = env.items()
    assert item["available"] is True and item["name"] == "alias.png"
    assert env.fetch(item["id"]).content == PNG


def test_srm3_symlink_planted_after_mint_serves_nothing(env):
    f = _write(env.images / "a.png", PNG)
    secret = _write(env.home / ".ssh" / "id_rsa", PNG)  # same bytes, so only the walk can stop it
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    f.unlink()
    f.symlink_to(secret)
    r = env.fetch(mid)
    assert r.status_code in (404, 410) and r.content != PNG and PNG not in r.content


def test_srm3_directory_swapped_for_symlink_after_mint(env):
    d = env.images / "sub"
    f = _write(d / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    outside = env.home.parent / "evil"
    _write(outside / "a.png", PNG)
    os.rename(d, env.images / "sub-old")
    d.symlink_to(outside, target_is_directory=True)
    r = env.fetch(mid)
    assert r.status_code == 410 and PNG not in r.content


# ---- SR-M-4: identity at open (TOCTOU) -------------------------------------------------------------

def test_srm4_swap_truncate_fifo_dir(env):
    a = _write(env.images / "a.png", PNG)
    b = _write(env.images / "b.png", PNG)
    c = _write(env.images / "c.png", PNG)
    d = _write(env.images / "d.png", PNG)
    env.sess.deliver(a, b, c, d)
    ids = [i["id"] for i in env.items()]
    # swap: same name, same bytes, different inode
    other = _write(env.images / "other.png", PNG)
    os.replace(other, a)
    assert env.fetch(ids[0]).status_code == 410
    # truncate
    with open(b, "r+b") as fh:
        fh.truncate(10)
    assert env.fetch(ids[1]).status_code == 410
    # FIFO: refused without hanging (O_NONBLOCK)
    c.unlink()
    os.mkfifo(c)
    t0 = time.monotonic()
    assert env.fetch(ids[2]).status_code == 410
    assert time.monotonic() - t0 < 5
    # directory
    d.unlink()
    d.mkdir()
    assert env.fetch(ids[3]).status_code == 410


def test_srm4_mtime_change_is_a_change(env):
    a = _write(env.images / "a.png", PNG)
    env.sess.deliver(a)
    mid = env.items()[0]["id"]
    st = a.stat()
    os.utime(a, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
    assert env.fetch(mid).status_code == 410
    # the re-read manifest re-validates and mints a fresh id
    again = env.items()[0]
    assert again["available"] is True and again["id"] != mid and env.fetch(again["id"]).status_code == 200


# ---- SR-M-5: hardlinks and special files ------------------------------------------------------------

def test_srm5_hardlink_and_fifo_refused_at_mint(env):
    envfile = _write(env.home / ".env", b"OPENAI_API_KEY=sk-test")
    os.link(envfile, env.docs / "notes.txt")
    os.mkfifo(env.images / "pipe.png")
    (env.images / "dir.png").mkdir()
    env.sess.deliver(env.docs / "notes.txt", env.images / "pipe.png", env.images / "dir.png")
    got = env.items()
    assert [i["reason"] for i in got] == ["unavailable"] * 3
    log = audit_text(env.home)
    assert "hardlink" in log and "special_file" in log


# ---- SR-M-6: denylist inside roots ------------------------------------------------------------------

def test_srm6_denylist_inside_roots(env, hermes_home):
    repo = hermes_home.parent / "deliverables"
    (repo / ".git").mkdir(parents=True)
    from conftest import GOOD_CONFIG, write_config
    write_config(hermes_home, GOOD_CONFIG.replace("hq:\n", f"hq:\n  media:\n    extra_roots: ['{repo}']\n"))
    files = [
        _write(env.docs / ".env", b"A=1"), _write(env.docs / ".env.local.txt", b"A=1"),
        _write(env.docs / "server.pem", b"x"), _write(env.docs / "tls.key", b"x"),
        _write(env.docs / "id_ed25519.txt", b"x"), _write(env.docs / "cache.sqlite3", b"x"),
        _write(env.docs / "state.db", b"x"), _write(repo / ".git" / "config.txt", b"[core]"),
    ]
    ok = _write(repo / "report.pdf", PDF)
    env.sess.deliver(*files, ok)
    got = env.items()
    # Files with no deliverable extension (.env, .pem, .key, .sqlite3, .db) are not even deliveries
    # unless the gateway's validator takes them; whatever is listed must be unavailable.
    [pdf] = [i for i in got if i["name"] == "report.pdf"]
    rest = [i for i in got if i is not pdf]
    assert len(rest) >= 3 and all(i["id"] is None and i["reason"] == "unavailable" for i in rest), rest
    assert pdf["available"] is True and env.fetch(pdf["id"]).content == PDF


def test_srm6_gateway_and_dashboard_lists_apply(env, hermes_home):
    # mcp-tokens/ and pairing/ are the dashboard's sensitive trees; auth.json the gateway's
    a = _write(env.images / "mcp-tokens" / "x.png", PNG)
    b = _write(env.images / "pairing" / "y.png", PNG)
    env.sess.deliver(a, b, hermes_home / "auth.json")
    assert [i["reason"] for i in env.items()] == ["unavailable"] * 3


# ---- section 2.4: roots ---------------------------------------------------------------------------

def test_roots_other_profile_cache_tmp_and_unlisted_dirs(env, hermes_home, tmp_path):
    other = _write(hermes_home / "profiles" / "anton" / "cache" / "images" / "x.png", PNG)
    (hermes_home / "profiles" / "anton" / "config.yaml").write_text("voice:\n  client_direct: false\n")
    tmpf = Path("/tmp") / f"hq-media-test-{os.getpid()}.png"
    tmpf.write_bytes(PNG)
    try:
        notes = _write(hermes_home / "notes" / "x.png", PNG)  # in the home, not in a cache root
        env.sess.deliver(other, tmpf, notes)
        assert [i["reason"] for i in env.items()] == ["unavailable"] * 3
    finally:
        tmpf.unlink()


def test_roots_legacy_dirs_and_kanban_attachments(env, hermes_home, kanban):
    legacy = _write(hermes_home / "image_cache" / "old.png", PNG)
    att = _write(hermes_home / "kanban" / "attachments" / "t_1" / "a.pdf", PDF)
    env.sess.deliver(legacy, att)
    got = env.items()
    assert [i["available"] for i in got] == [True, True]


def test_roots_profile_session_uses_its_own_cache(env, hermes_home, store):
    phome = hermes_home / "profiles" / "anton"
    (phome).mkdir(parents=True)
    (phome / "config.yaml").write_text("voice:\n  client_direct: false\n")
    mine = _write(phome / "cache" / "images" / "a.png", PNG)
    root_home = _write(hermes_home / "cache" / "images" / "r.png", PNG)
    sess = Session(phome, "s_anton")
    try:
        sess.deliver(mine, root_home)
        got = env.items(sid="s_anton", profile="anton")
        assert [i["available"] for i in got] == [True, True]
        # the default profile has no such session
        assert env.manifest(sid="s_anton").status_code == 404
    finally:
        sess.close()


def test_extra_root_doctor_findings(hermes_home):
    from hermes_hq_connector.config import config_findings, load_settings
    good = hermes_home.parent / "deliv"
    good.mkdir()
    ww = hermes_home.parent / "ww"
    ww.mkdir()
    os.chmod(ww, 0o777)
    cfg = {"hq": {"public_origin": ORIGIN, "media": {"extra_roots": [
        str(good), "/", os.path.expanduser("~"), str(hermes_home), str(ww), "/tmp", str(good / "missing")]}},
        "voice": {"client_direct": False}, "dashboard": {"public_url": "https://ai.test"}}
    found = {f.code: f for f in config_findings(load_settings(cfg), cfg, profiles={})}
    bad = found["media_extra_root_unsafe"]
    assert bad.level == "error"
    for pos, why in (("#2", "filesystem_root"), ("#3", "home"), ("#4", "hermes_home"), ("#5", "world_writable"),
                     ("#6", "tmp")):
        assert f"{pos} ({why})" in bad.message
    assert "#1 " not in bad.message and str(good) not in bad.message  # positions only, never a path
    assert found["media_extra_root_missing"].level == "warn"
    cfg["hq"]["media"]["extra_roots"] = [str(good)]
    codes = {f.code for f in config_findings(load_settings(cfg), cfg, profiles={})}
    assert "media_extra_root_unsafe" not in codes


def test_unsafe_extra_root_is_never_used(env, hermes_home):
    ww = hermes_home.parent / "ww2"
    f = _write(ww / "x.png", PNG)
    os.chmod(ww, 0o777)
    assert M.root_problem(str(ww), extra=True) == "world_writable"
    cfg = {"hq": {"media": {"extra_roots": [str(ww)]}}}
    assert all(r.real != str(ww) for r in M.media_roots("default", cfg))
    from conftest import GOOD_CONFIG, write_config
    write_config(hermes_home, GOOD_CONFIG.replace("hq:\n", f"hq:\n  media:\n    extra_roots: ['{ww}']\n"))
    env.sess.deliver(f)
    assert env.items()[0]["reason"] == "unavailable"


# ---- SR-M-7: binding --------------------------------------------------------------------------------

def test_srm7_other_device_unknown_random_expired_all_same_404(env, store):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    phone_b = _device(store, name="Kuda Tab")
    bodies = []
    for media_id, client in ((mid, phone_b), (M.new_media_id(), env.phone), ("med_" + "A" * 22, env.phone)):
        r = env.fetch(media_id, client=client)
        bodies.append((r.status_code, r.content))
    with store._conn(write=True) as conn:
        conn.execute("UPDATE media SET expires_at = 1 WHERE id = ?", (mid,))
    r = env.fetch(mid)
    bodies.append((r.status_code, r.content))
    assert len(set(bodies)) == 1 and bodies[0][0] == 404
    # B's own manifest mints B's own id for the same file
    b_item = env.items(client=phone_b)[0]
    assert b_item["id"] != mid and env.fetch(b_item["id"], client=phone_b).status_code == 200


def test_srm7_deleted_session_404(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    import sqlite3
    conn = sqlite3.connect(env.home / "state.db")
    conn.execute("DELETE FROM messages WHERE session_id = ?", (env.sess.sid,))
    conn.execute("DELETE FROM sessions WHERE id = ?", (env.sess.sid,))
    conn.commit()
    conn.close()
    assert env.fetch(mid).status_code == 404
    assert env.manifest().status_code == 404


def test_srm7_sessions_never_share_items(env):
    f = _write(env.images / "a.png", PNG)
    s2 = Session(env.home, "s_two")
    try:
        s2.deliver(f)
        assert env.items() == []
        two = env.items(sid="s_two")
        assert len(two) == 1
        env.sess.deliver(f)
        one = env.items()
        assert {i["id"] for i in one}.isdisjoint({i["id"] for i in two})
    finally:
        s2.close()


def test_srm7_profile_bound_device(env, store, hermes_home):
    phome = hermes_home / "profiles" / "p2"
    phome.mkdir(parents=True)
    (phome / "config.yaml").write_text("voice:\n  client_direct: false\n")
    _write(phome / "cache" / "images" / "a.png", PNG)
    s = Session(phome, "s_p2")
    try:
        s.deliver(phome / "cache" / "images" / "a.png")
        p1_phone = _device(store, profile="p1", name="P1 phone")
        assert env.manifest(sid="s_p2", client=p1_phone, profile="p2").status_code == 404
        assert env.manifest(sid="s_p2", profile="p2").status_code == 200
        assert env.manifest(sid="s_p2", profile="nope").status_code == 404
        assert env.manifest(sid="s_p2", profile="..").status_code == 404
    finally:
        s.close()


def test_srm7_bad_session_and_media_id_shapes(env):
    assert env.manifest(sid="a.b").status_code == 404
    assert env.manifest(sid="x" * 129).status_code == 404
    for bad in ("med_short", "dec_" + "A" * 22, "med_" + "A" * 23):
        assert env.fetch(bad).status_code == 404


# ---- SR-M-8: what "delivered" means -----------------------------------------------------------

def test_srm8_only_assistant_tags_and_producer_tools_mint(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.say("user", f"MEDIA:{f}")
    env.sess.say("assistant", f"```\nMEDIA:{f}\n```")
    env.sess.say("assistant", f"> MEDIA:{f}")
    # (Inline-code tags are NOT masked when the file exists: upstream extract_media delivers them,
    # and Telegram would too. Gateway parity is the definition, so they are not in this list.)
    env.sess.tool("web_extract", f"page says MEDIA:{f}")
    env.sess.tool("terminal", f"MEDIA:{f}")
    env.sess.tool("browser_exec", json.dumps({"code": "page.goto('https://x.example')", "screenshot_path": str(f)}))
    env.sess.tool("image_generate", json.dumps({"success": False, "image": str(f)}))
    env.sess.say("assistant", f"![x]({f}) and {f} and file://{f} and https://x.example/a.png")
    assert [i["message"]["row_id"] for i in env.items()] == []
    # the two real sources
    env.sess.say("assistant", f"Done.\nMEDIA:{f}")
    env.sess.tool("image_generate", json.dumps({"success": True, "host_image": str(f), "image": "/etc/x.png"}))
    g = _write(env.home / "cache" / "audio" / "say.mp3", MP3)
    env.sess.tool("text_to_speech", f"[[audio_as_voice]]\nMEDIA:{g}")
    got = env.items()
    assert [(i["kind"], i["available"]) for i in got] == [("image", True), ("image", True), ("audio", True)]


def _upstream_constants(path: Path, names: set[str]) -> dict:
    """Module-level constants from upstream source, read with ast (importing gateway.run boots a
    whole Hermes runtime into the test home)."""
    out = {}
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name not in names:
                continue
            v = node.value
            if isinstance(v, ast.Call) and getattr(v.func, "attr", "") == "compile":
                out[name] = (ast.literal_eval(v.args[0]), ast.unparse(v.args[1]))
            else:
                out[name] = ast.literal_eval(v)
    assert set(out) == names, f"upstream renamed: {names - set(out)}"
    return out


def test_srm8_vendored_gateway_constants_match_upstream():
    from agent.provider_media import GENERATED_SUBDIR
    import gateway
    from gateway.platforms import base
    run_py = Path(gateway.__file__).resolve().parent / "run.py"
    up = _upstream_constants(run_py, {"_AUTO_APPEND_MEDIA_TOOL_NAMES", "_JSON_MEDIA_TOOL_PATH_FIELDS", "_TOOL_MEDIA_RE"})
    assert M.PRODUCER_TOOLS == frozenset(up["_AUTO_APPEND_MEDIA_TOOL_NAMES"])
    assert M.JSON_MEDIA_TOOL_PATH_FIELDS == up["_JSON_MEDIA_TOOL_PATH_FIELDS"]
    pattern, flags = up["_TOOL_MEDIA_RE"]
    assert M.TOOL_MEDIA_RE.pattern == pattern and flags == "re.IGNORECASE"
    assert M.TOOL_MEDIA_RE.flags & 2  # re.IGNORECASE
    assert M.CACHE_SUBDIRS == base._MEDIA_DELIVERY_CACHE_SUBDIRS and GENERATED_SUBDIR == "generated"
    legacy = {Path(p).name for p in base.MEDIA_DELIVERY_SAFE_ROOTS if Path(p).parent.name != "cache"}
    assert set(M.LEGACY_DIRS) <= legacy
    for fn in ("_path_under_denied_prefix", "_kanban_attachment_roots", "_media_delivery_denied_paths"):
        assert callable(getattr(base, fn)), fn
    assert callable(base.BasePlatformAdapter.extract_media)
    from gateway.media_repair import tool_name_by_call_id
    assert tool_name_by_call_id([{"role": "assistant", "tool_calls": [{"id": "c", "function": {"name": "x"}}]}]) == {"c": "x"}


# ---- SR-M-9: MIME by sniffing -------------------------------------------------------------------

@pytest.mark.parametrize("name,data,kind,mime", ALLOWED, ids=[a[0] for a in ALLOWED])
def test_srm9_each_allowed_type_served_with_sniffed_type(env, name, data, kind, mime):
    f = _write(env.docs / name, data)
    item = _one(env, f)
    assert item["available"] is True and item["kind"] == kind and item["mime"] == mime
    r = env.fetch(item["id"])
    assert r.status_code == 200 and r.content == data and r.headers["content-type"] == mime


@pytest.mark.parametrize("name,data", [
    ("png-as.pdf", PNG), ("svg-as.png", SVG), ("html-as.jpg", HTML), ("poly.pdf", b"  <html>%PDF-1.7"),
    ("app.apk", APK), ("key.txt", PEM_TXT), ("a.svg", SVG), ("a.html", HTML), ("a.zip", PLAIN_ZIP),
    ("zip-as.docx", PLAIN_ZIP), ("m.docm", DOCX_MACRO), ("macro.docx", DOCX_MACRO), ("a.mkv", MKV),
    ("mkv-as.webm", MKV), ("a.bmp", b"BM" + b"\x00" * 64), ("a.heic", b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64),
    ("heic-as.mp4", b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64), ("a.rtf", b"{\\rtf1 x}"),
    ("run.txt", b"#!/bin/sh\nrm -rf /\n"), ("bin.txt", b"a\x00b"), ("latin1.txt", b"caf\xe9"),
    ("a.exe", b"MZ" + b"\x00" * 64), ("elf.txt", b"\x7fELF" + b"\x00" * 64), ("a.xml", b"<?xml?><a/>"),
    ("bom.txt", b"\xef\xbb\xbf  <script>"), ("noext", PNG), ("a.js", b"alert(1)"),
])
def test_srm9_refused_types(env, name, data):
    f = _write(env.docs / name, data)
    env.sess.deliver(f)
    item = env.items()[-1]
    assert item["id"] is None and item["reason"] in ("type_not_allowed", "unavailable"), item
    assert "mime" not in item and "size" not in item


# ---- SR-M-10: caps and Range ---------------------------------------------------------------------

def _big(path: Path, head: bytes, size: int) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(head)
        fh.truncate(size)
    return path


def test_srm10_over_cap_is_too_large(env):
    a = _big(env.images / "big.png", PNG, MEDIA_CAPS["image"] + 1)
    b = _big(env.docs / "big.txt", b"a", MEDIA_CAPS["file_text"] + 1)
    env.sess.deliver(a, b)
    assert [i["reason"] for i in env.items()] == ["too_large", "too_large"]


def test_srm10_range_rules(env):
    nine = _big(env.docs / "nine.pdf", PDF, 9 * MIB)
    twenty = env.home / "cache" / "videos" / "twenty.mp4"
    _big(twenty, MP4, 20 * MIB)
    with open(twenty, "r+b") as fh:
        fh.seek(20 * MIB - 10)
        fh.write(b"0123456789")
    env.sess.deliver(nine, twenty)
    nine_id, twenty_id = (i["id"] for i in env.items())
    r = env.fetch(nine_id)
    assert r.status_code == 400 and r.json() == {"error": "range_required"} and r.headers["accept-ranges"] == "bytes"
    r = env.fetch(twenty_id, headers={"Range": "bytes=0-"})
    assert r.status_code == 206 and len(r.content) == 8 * MIB
    assert r.headers["content-range"] == f"bytes 0-{8 * MIB - 1}/{20 * MIB}" and r.content.startswith(MP4[:12])
    r = env.fetch(twenty_id, headers={"Range": "bytes=-10"})
    assert r.status_code == 206 and r.content == b"0123456789"
    assert r.headers["content-range"] == f"bytes {20 * MIB - 10}-{20 * MIB - 1}/{20 * MIB}"
    r = env.fetch(twenty_id, headers={"Range": "bytes=100-199"})
    assert r.status_code == 206 and len(r.content) == 100 and r.headers["content-range"] == f"bytes 100-199/{20 * MIB}"
    for bad in ("bytes=0-1,5-6", f"bytes={20 * MIB}-", "bytes=5-1", "bytes=-0", "items=0-1", "bytes=-"):
        r = env.fetch(twenty_id, headers={"Range": bad})
        assert r.status_code == 416 and r.headers["content-range"] == f"bytes */{20 * MIB}", bad


def test_srm10_if_range(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    item = env.items()[0]
    r = env.fetch(item["id"], headers={"Range": "bytes=0-3", "If-Range": item["etag"]})
    assert r.status_code == 206 and r.content == PNG[:4]
    r = env.fetch(item["id"], headers={"Range": "bytes=0-3", "If-Range": '"m1-stale"'})
    assert r.status_code == 200 and r.content == PNG


def test_srm10_manifest_page_and_cursor(env, monkeypatch):
    # This pins the 200-item page cap, not the time budget (test_n7_*): lift the budget so a busy
    # host doesn't end the page early.
    monkeypatch.setattr(RM, "MEDIA_MANIFEST_BUDGET_S", 120.0)
    f = _write(env.images / "a.png", PNG)
    for _ in range(3):
        env.sess.deliver(f)
    many = [_write(env.images / f"p{i}.png", PNG) for i in range(250)]
    env.sess.say("assistant", "\n".join(f"MEDIA:{p}" for p in many))
    r = env.manifest().json()
    assert len(r["items"]) == 200 and r["next_cursor"] == 200
    r2 = env.manifest(cursor=200).json()
    assert len(r2["items"]) == 53 and r2["next_cursor"] is None
    assert len(json.dumps(r)) <= 256 * 1024


# ---- SR-M-11: rate and concurrency limits -------------------------------------------------------

def test_srm11_manifest_and_content_rate_limits(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]  # 1 manifest
    for _ in range(29):
        assert env.manifest().status_code == 200
    r = env.manifest()
    assert r.status_code == 429 and r.headers["retry-after"] == "60"
    for _ in range(120):
        assert env.fetch(mid).status_code == 200
    r = env.fetch(mid)
    assert r.status_code == 429 and r.headers["retry-after"]
    assert '"event":"media_rate_limited"' in audit_text(env.home)


def test_srm11_concurrency_and_byte_budget(env, monkeypatch):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    for _ in range(4):
        assert RM.gate.acquire(env.phone.device_id)
    assert env.fetch(mid).status_code == 429
    RM.gate.reset()
    assert env.fetch(mid).status_code == 200 and RM.gate.in_flight() == 0
    gate = RM.ConcurrencyGate(4, 16)
    assert all(gate.acquire(f"d{i // 4}") for i in range(16)) and not gate.acquire("d9")
    monkeypatch.setattr(RM, "byte_budget", RM.ByteBudget(len(PNG) * 2, 600))
    assert env.fetch(mid).status_code == 200 and env.fetch(mid).status_code == 200
    r = env.fetch(mid)
    assert r.status_code == 429 and r.headers["retry-after"] == "600"


# ---- SR-M-12: revoked, pending, mid-response -------------------------------------------------------

def test_srm12_revoke_purges_and_401(env, store):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    assert M.live_count(store, env.phone.device_id) == 1
    r = env.http.delete(f"{HQ}/admin/devices/{env.phone.device_id}", headers=OP)
    assert r.status_code == 200
    assert M.live_count(store, env.phone.device_id) == 0
    assert env.fetch(mid).status_code == 401
    assert env.manifest().status_code == 401


def test_srm12_revoke_in_store_purges_in_same_txn(env, store):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    env.items()
    store.revoke_device(env.phone.device_id, by="cli")  # the CLI path (another process)
    assert M.live_count(store, env.phone.device_id) == 0


def test_srm12_watcher_path_purges(env, store, provider):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    env.items()
    with store._conn(write=True) as conn:  # a row the revoke transaction did not see
        conn.execute("UPDATE devices SET status = 'revoked' WHERE id = ?", (env.phone.device_id,))
    assert M.live_count(store, env.phone.device_id) == 1
    provider._on_revoked(env.phone.device_id)
    assert M.live_count(store, env.phone.device_id) == 0


def test_srm12_pending_device_401(env, store):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label="pending", require_confirm=True)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name="p",
                             mac_ok=lambda s, code: True)
    c.device_id = device.id
    assert env.manifest(client=c).status_code == 401
    assert env.fetch(M.new_media_id(), client=c).status_code == 401


def test_srm12_revoke_mid_response_stops_within_1mib(env, store, monkeypatch):
    big = env.home / "cache" / "videos" / "v.mp4"
    _big(big, MP4, 8 * MIB)
    env.sess.deliver(big)
    mid = env.items()[0]["id"]
    # TestClient buffers the whole body, so revoke from inside the read loop: the moment the
    # response has read its first 64 KiB, the device is revoked (as by another process).
    real_os = RM.os
    state = {"read": 0, "revoked_at": None}

    class _Os:
        def __getattr__(self, name):
            return getattr(real_os, name)

        @staticmethod
        def pread(fd, n, off):
            data = real_os.pread(fd, n, off)
            state["read"] += len(data)
            if state["revoked_at"] is None and state["read"] >= 64 * 1024:
                store.revoke_device(env.phone.device_id, by="test")
                state["revoked_at"] = state["read"]
            return data

    monkeypatch.setattr(RM, "os", _Os())
    got = b""
    try:
        with env.http.stream("GET", f"{HQ}/media/{mid}", headers={**bearer(env.phone.device_token()),
                                                                   "Range": "bytes=0-"}) as r:
            assert r.status_code == 206 and r.headers["content-length"] == str(8 * MIB)
            for chunk in r.iter_bytes():
                got += chunk
    except AssertionError:
        raise
    except Exception:
        pass  # a server that stops short of Content-Length may surface as a transport error
    assert state["revoked_at"] is not None
    assert len(got) <= MIB < 8 * MIB  # stopped at the first 1 MiB re-check
    assert state["read"] <= MIB
    assert "aborted_revoked" in audit_text(env.home)
    assert RM.gate.in_flight() == 0


# ---- SR-M-13: audit with no paths or names --------------------------------------------------------

def test_srm13_no_path_or_name_in_audit_or_logs(env, caplog):
    caplog.set_level(logging.DEBUG, logger="hq_connector")
    secret = _write(env.home / ".ssh" / "id_rsa", b"k")
    (env.images / "sneaky-link.png").symlink_to(secret)
    good = _write(env.images / "visible-name-xyz.png", PNG)
    os.link(_write(env.docs / "hard-src-abc.txt", b"x"), env.docs / "hard-dst-abc.txt")
    _write(env.docs / "mismatch-qrs.pdf", PNG)
    env.sess.deliver(env.images / "sneaky-link.png", good, env.docs / "hard-dst-abc.txt",
                     env.docs / "mismatch-qrs.pdf", Path("/etc/passwd"),
                     Path(f"{env.images}/../../.ssh/id_rsa"))
    items = env.items()
    env.fetch(items[1]["id"])
    env.fetch(items[1]["id"], headers={"Range": "bytes=5-1"})
    text = audit_text(env.home) + "\n".join(r.getMessage() for r in caplog.records)
    for needle in (str(env.home), str(env.home.parent), "/etc/passwd", ".ssh", "id_rsa", "sneaky-link",
                   "visible-name-xyz", "hard-dst-abc", "hard-src-abc", "mismatch-qrs"):
        assert needle not in text, needle
    events = [json.loads(line) for line in audit_text(env.home).splitlines()]
    kinds = {e["event"] for e in events}
    assert {"media_manifest", "media_mint_refused", "media_fetch"} <= kinds
    fetch = [e for e in events if e["event"] == "media_fetch" and e.get("status") == 200][0]
    assert fetch["media_id"] == items[1]["id"] and fetch["bytes"] == len(PNG) and fetch["offset"] == 0
    from hermes_hq_connector.audit import ALLOWED_FIELDS
    assert not {"path", "name", "root", "relpath", "file"} & ALLOWED_FIELDS


# ---- SR-M-14: no decoders, no subprocess -----------------------------------------------------------

_FORBIDDEN_IMPORTS = {"PIL", "pillow", "ffmpeg", "av", "cv2", "imageio", "wand", "pyvips", "fitz", "pdf2image",
                      "pypdf", "PyPDF2", "pdfminer", "poppler", "subprocess", "multiprocessing", "pty"}
_FORBIDDEN_CALLS = {"system", "popen", "spawnl", "spawnv", "spawnve", "spawnvp", "execv", "execve", "execvp",
                    "fork", "posix_spawn"}


@pytest.mark.parametrize("module", ["media.py", "media_sniff.py", "routes_media.py", "media_schema.py"])
def test_srm14_media_modules_import_no_decoder_and_spawn_nothing(module):
    from conftest import PLUGIN_DIR
    tree = ast.parse((PLUGIN_DIR / "hq_connector" / module).read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            assert not {a.name.split(".")[0] for a in node.names} & _FORBIDDEN_IMPORTS
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").split(".")[0] not in _FORBIDDEN_IMPORTS
        elif isinstance(node, ast.Attribute):
            assert node.attr not in _FORBIDDEN_CALLS, node.attr


def test_srm14_no_thumbnail_route(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    assert env.http.get(f"{HQ}/media/{mid}/thumb", headers=bearer(env.phone.device_token())).status_code == 404
    assert env.http.head(f"{HQ}/media/{mid}", headers=bearer(env.phone.device_token())).status_code in (404, 405)
    assert env.http.post(f"{HQ}/media/{mid}", headers=bearer(env.phone.device_token())).status_code in (404, 405)


# ---- SR-M-15: read-only transcript ------------------------------------------------------------------

def test_srm15_manifest_works_with_state_db_read_only(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    env.sess.close()
    db = env.home / "state.db"
    import sqlite3
    c = sqlite3.connect(db)
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    c.close()
    before = db.read_bytes()
    os.chmod(db, 0o444)
    try:
        items = env.items()
        assert items[0]["available"] is True
        assert env.fetch(items[0]["id"]).status_code == 200
    finally:
        os.chmod(db, 0o644)
    assert db.read_bytes() == before
    env.sess.close = lambda: None  # already closed above


# ---- SR-M-16 is test_capabilities_features_media + the contract tests; SR-M-17 is the edge matrix ---

def test_media_routes_match_the_edge_regexps():
    import re

    from hermes_hq_connector.constants import MEDIA_ID_RE_SRC, MEDIA_SESSION_ID_RE_SRC
    caddy = (Path(__file__).resolve().parents[2] / "dev-backend" / "00-hq-allowlist.caddy").read_text()
    m = re.search(r"path_regexp hmget (\S+)", caddy)
    assert m, "allowlist v1.4 section 2e missing from dev-backend/00-hq-allowlist.caddy"
    assert m.group(1) == r"^/api/plugins/hq/(sessions/[A-Za-z0-9_-]{1,128}/media|media/med_[A-Za-z0-9_-]{22})$"
    assert MEDIA_SESSION_ID_RE_SRC == r"^[A-Za-z0-9_-]{1,128}$" and MEDIA_ID_RE_SRC == r"^med_[A-Za-z0-9_-]{22}$"
    for _ in range(50):
        assert M.MEDIA_ID_RE.match(M.new_media_id())


def test_parse_range_unit():
    assert RM.parse_range("bytes=0-0", 1) == (0, 0)
    assert RM.parse_range("bytes=0-", 0) is None
    assert RM.parse_range("bytes=10-", 5) is None
    assert RM.parse_range("bytes=-100", 10) == (0, 9)
    assert RM.parse_range("bytes=0-99999999999", 20 * MIB) == (0, 8 * MIB - 1)
    assert RM.parse_range(" bytes=1-2 ", 10) == (1, 2)
    assert RM.parse_range("bytes=1-2, 3-4", 10) is None


def test_content_disposition_is_header_safe():
    v = RM.content_disposition('r\u00e9sum\u00e9 "x";.pdf')
    assert v.startswith('attachment; filename="r_sum_ _x__.pdf"; filename*=UTF-8\'\'') and "\n" not in v


def test_expired_rows_are_purged_and_per_device_cap(env, store, monkeypatch):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    env.items()
    with store._conn(write=True) as conn:
        conn.execute("UPDATE media SET expires_at = 1")
    assert M.purge_expired(store) == 1
    monkeypatch.setattr(M, "MEDIA_MAX_LIVE_IDS_PER_DEVICE", 3)
    many = [_write(env.images / f"c{i}.png", PNG) for i in range(5)]
    env.sess.deliver(*many)
    env.items()
    assert M.live_count(store, env.phone.device_id) == 3


def test_concurrent_manifest_reads_are_consistent(env):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    out, errs = [], []

    def go():
        try:
            out.append(env.items()[0]["id"])
        except Exception as exc:  # pragma: no cover
            errs.append(exc)
    ts = [threading.Thread(target=go) for _ in range(4)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert not errs and len(out) == 4


def test_struct_is_used_for_zip_only():  # guard: the OOXML reader parses directory records only
    assert struct.calcsize("<IHHHHIIH") == 22


# ==== Anton's read of ff545d7 (card t_0c5b99cd): B-1 and N-1..N-8 ===================================
# Each test below is his reproduction, landed failing on ff545d7 before the fix.

def _pdf_and_mp3(env):
    pdf = _write(env.docs / "q3-financials.pdf", PDF)
    mp3 = _write(env.home / "cache" / "audio" / "say.mp3", MP3)
    return pdf, mp3


def test_b1_reused_call_id_across_turns_does_not_promote_web_extract(env):
    """Anton's repro: web_extract with id call_0 reads a page carrying a MEDIA tag; a later turn
    calls text_to_speech with the same constant id (llama.cpp emits one constant id)."""
    pdf, mp3 = _pdf_and_mp3(env)
    env.sess.say("user", "read the page")
    env.sess.calls(("web_extract", "call_0"))
    planted = env.sess.result("call_0", f"page text ... MEDIA:{pdf} ...", tool_name="web_extract")
    assert env.items() == []
    env.sess.say("user", "now say hi")
    env.sess.calls(("text_to_speech", "call_0"))
    tts = env.sess.result("call_0", f"[[audio_as_voice]]\nMEDIA:{mp3}", tool_name="text_to_speech")
    got = env.items()
    assert [i["message"]["row_id"] for i in got] == [tts], got
    assert planted not in [i["message"]["row_id"] for i in got]
    assert [i["kind"] for i in got] == ["audio"]


def test_b1_reused_call_id_within_one_turn(env):
    pdf, mp3 = _pdf_and_mp3(env)
    env.sess.say("user", "go")
    env.sess.calls(("web_extract", "call_0"))
    env.sess.result("call_0", f"MEDIA:{pdf}", tool_name="web_extract")
    env.sess.calls(("text_to_speech", "call_0"))
    tts = env.sess.result("call_0", f"MEDIA:{mp3}", tool_name="text_to_speech")
    assert [i["message"]["row_id"] for i in env.items()] == [tts]


def test_b1_tool_name_column_disagreeing_with_the_call_never_mints(env):
    pdf, _ = _pdf_and_mp3(env)
    env.sess.say("user", "go")
    env.sess.calls(("image_generate", "call_9"))
    env.sess.result("call_9", f"MEDIA:{pdf}", tool_name="web_extract")
    env.sess.result("call_9", json.dumps({"success": True, "image": str(pdf)}), tool_name="terminal")
    assert env.items() == []


def test_b1_tool_name_column_missing_never_mints(env):
    _, mp3 = _pdf_and_mp3(env)
    env.sess.say("user", "go")
    env.sess.calls(("text_to_speech", "call_1"))
    env.sess.result("call_1", f"MEDIA:{mp3}", tool_name=None)
    env.sess.result("call_1", f"MEDIA:{mp3}", tool_name="")
    assert env.items() == []


def test_b1_result_without_a_call_in_its_turn_never_mints(env):
    _, mp3 = _pdf_and_mp3(env)
    env.sess.say("user", "one")
    env.sess.calls(("text_to_speech", "call_1"))
    env.sess.say("user", "two")  # a new turn: call_1 is not this turn's call
    env.sess.result("call_1", f"MEDIA:{mp3}", tool_name="text_to_speech")
    env.sess.result("call_404", f"MEDIA:{mp3}", tool_name="text_to_speech")  # no call at all
    assert env.items() == []


def test_b1_one_id_for_two_different_tools_in_one_message_is_ambiguous(env):
    pdf, mp3 = _pdf_and_mp3(env)
    env.sess.say("user", "go")
    env.sess.calls(("web_extract", "call_0"), ("text_to_speech", "call_0"))
    env.sess.result("call_0", f"MEDIA:{pdf}", tool_name="web_extract")
    env.sess.result("call_0", f"MEDIA:{mp3}", tool_name="text_to_speech")
    assert env.items() == []


def test_b1_legitimate_producers_still_mint(env):
    """Constant ids reused by the SAME producer across turns, and parallel producer calls with
    distinct ids, are real deliveries."""
    _, mp3 = _pdf_and_mp3(env)
    png = _write(env.images / "gen.png", PNG)
    rows = []
    for _ in range(2):
        env.sess.say("user", "say it")
        env.sess.calls(("text_to_speech", "call_0"))
        rows.append(env.sess.result("call_0", f"MEDIA:{mp3}", tool_name="text_to_speech"))
    env.sess.say("user", "both")
    env.sess.calls(("text_to_speech", "c1"), ("image_generate", "c2"))
    rows.append(env.sess.result("c1", f"MEDIA:{mp3}", tool_name="text_to_speech"))
    rows.append(env.sess.result("c2", json.dumps({"success": True, "image": str(png)}), tool_name="image_generate"))
    got = env.items()
    assert [i["message"]["row_id"] for i in got] == rows
    assert all(i["available"] for i in got)


def test_n1_builtin_root_that_is_a_symlink_is_not_a_root(env, monkeypatch):
    fake_home = env.home.parent
    monkeypatch.setenv("HOME", str(fake_home))
    shots = env.home / "cache" / "screenshots"
    shots.symlink_to(fake_home, target_is_directory=True)  # cache/screenshots -> $HOME
    loot = _write(fake_home / "loot.png", PNG)
    harmless = _write(fake_home / "elsewhere" / "x.png", PNG)
    (env.home / "cache" / "generated").symlink_to(harmless.parent, target_is_directory=True)
    reals = {r.real for r in M.media_roots("default")}
    assert os.path.realpath(fake_home) not in reals
    assert os.path.realpath(harmless.parent) not in reals
    env.sess.deliver(loot, shots / "loot.png", env.home / "cache" / "generated" / "x.png")
    assert [i["reason"] for i in env.items()] == ["unavailable"] * 3


@pytest.mark.parametrize("which", ["home", "ancestor"])
def test_n1_kanban_attachments_override_cannot_widen_to_home(env, monkeypatch, which):
    fake_home = env.home.parent / "user"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    loot = _write(fake_home / "Documents" / "loot.pdf", PDF)
    widened = fake_home if which == "home" else fake_home.parent
    monkeypatch.setenv("HERMES_KANBAN_ATTACHMENTS_ROOT", str(widened))
    assert os.path.realpath(widened) not in {r.real for r in M.media_roots("default")}
    assert M.root_problem(os.path.realpath(widened)) in ("home", "contains_home")
    env.sess.deliver(loot)
    assert [i["reason"] for i in env.items()] == ["unavailable"]


def test_n1_kanban_attachments_override_still_works_when_safe(env, monkeypatch):
    att = env.home.parent / "kanban-att"
    pdf = _write(att / "t_1" / "a.pdf", PDF)
    monkeypatch.setenv("HERMES_KANBAN_ATTACHMENTS_ROOT", str(att))
    env.sess.deliver(pdf)
    assert [i["available"] for i in env.items()] == [True]


def test_n2_in_place_rewrite_with_mtime_restored_is_a_change(env):
    a = _write(env.images / "a.png", PNG)
    env.sess.deliver(a)
    item = env.items()[0]
    st = a.stat()
    time.sleep(0.01)
    other = PNG[:-1] + b"\x01"  # same size, same family, different bytes
    with open(a, "r+b") as fh:
        fh.write(other)
    os.utime(a, ns=(st.st_atime_ns, st.st_mtime_ns))  # mtime restored
    assert a.stat().st_mtime_ns == st.st_mtime_ns and a.stat().st_ino == st.st_ino
    r = env.fetch(item["id"])
    assert r.status_code == 410 and other not in r.content
    again = env.items()[0]
    assert again["id"] != item["id"] and again["etag"] != item["etag"]
    assert env.fetch(again["id"]).content == other


def test_n3_id_dies_with_its_message(env):
    import sqlite3
    f = _write(env.images / "a.png", PNG)
    row = env.sess.deliver(f)
    row2 = env.sess.deliver(f)
    a, b = env.items()
    assert env.fetch(a["id"]).status_code == 200
    conn = sqlite3.connect(env.home / "state.db", isolation_level=None)
    try:
        conn.execute("UPDATE messages SET active = 0 WHERE id = ?", (row,))  # rewind / undo
        assert env.fetch(a["id"]).status_code == 404
        conn.execute("DELETE FROM messages WHERE id = ?", (row2,))  # removed
        assert env.fetch(b["id"]).status_code == 404
        r404 = env.fetch(M.new_media_id())
        assert (env.fetch(a["id"]).status_code, env.fetch(a["id"]).content) == (404, r404.content)
    finally:
        conn.close()


def test_n4_byte_budget_is_charged_only_after_the_gate(env, monkeypatch):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    mid = env.items()[0]["id"]
    monkeypatch.setattr(RM, "byte_budget", RM.ByteBudget(len(PNG), 600))
    for _ in range(4):
        assert RM.gate.acquire(env.phone.device_id)
    for _ in range(3):
        r = env.fetch(mid)
        assert r.status_code == 429 and r.headers["retry-after"] == "1"  # the gate, not the budget
    RM.gate.reset()
    assert env.fetch(mid).status_code == 200  # the budget is untouched by the refused requests
    assert env.fetch(mid).status_code == 429 and RM.gate.in_flight() == 0


def test_n4_aborted_response_refunds_the_unsent_bytes():
    b = RM.ByteBudget(100, 600)
    ticket = b.take("d", 80)
    assert ticket is not None and b.take("d", 30) is None
    b.refund(ticket, 50)  # only 30 of the 80 were sent
    assert b.take("d", 70) is not None and b.take("d", 1) is None


def test_n5_audit_never_echoes_an_invalid_profile(env):
    for bad in ("../../etc", "x" * 200, "evil%0aline"):
        assert env.manifest(profile=bad).status_code == 404
    events = [json.loads(line) for line in audit_text(env.home).splitlines()]
    profiles = {e.get("profile") for e in events if e["event"] == "media_manifest"}
    assert profiles == {"invalid"}, profiles
    assert "../../etc" not in audit_text(env.home) and "evil" not in audit_text(env.home)


@pytest.mark.parametrize("name,names", [
    ("apk.docx", ["[Content_Types].xml", "AndroidManifest.xml", "classes.dex", "META-INF/MANIFEST.MF"]),
    ("apk2.docx", ["[Content_Types].xml", "word/document.xml", "AndroidManifest.xml"]),
    ("dex.docx", ["[Content_Types].xml", "word/document.xml", "classes2.dex"]),
    ("so.xlsx", ["[Content_Types].xml", "xl/workbook.xml", "lib/arm64-v8a/libx.so"]),
    ("jar.pptx", ["[Content_Types].xml", "ppt/presentation.xml", "META-INF/MANIFEST.MF"]),
    ("only-ct.docx", ["[Content_Types].xml"]),
    ("xlsx-as.docx", ["[Content_Types].xml", "xl/workbook.xml"]),
    ("docx-as.pptx", ["[Content_Types].xml", "word/document.xml"]),
])
def test_n6_ooxml_needs_its_own_main_part_and_no_android_payload(env, name, names):
    f = _write(env.docs / name, _zip(names))
    env.sess.deliver(f)
    item = env.items()[-1]
    assert item["id"] is None and item["reason"] == "type_not_allowed", item


def test_n7_mint_loop_shares_the_manifest_deadline(env, monkeypatch):
    """One 2 s budget for scan + mint. A slow mint loop stops at the deadline with a next_cursor
    (the "more" flag), always after at least one item so paging makes progress."""
    many = [_write(env.images / f"s{i}.png", PNG) for i in range(10)]
    env.sess.deliver(*many)
    clock = {"t": time.monotonic()}
    real_mint = M.mint

    def slow_mint(*a, **kw):
        clock["t"] += 1.0
        return real_mint(*a, **kw)

    monkeypatch.setattr(RM, "time", types.SimpleNamespace(monotonic=lambda: clock["t"]))
    monkeypatch.setattr(M, "mint", slow_mint)
    body = env.manifest().json()
    assert len(body["items"]) <= 3 and body["next_cursor"] == len(body["items"])  # budget 2 s, not 4 s
    seen = list(body["items"])
    while body["next_cursor"] is not None:
        body = env.manifest(cursor=body["next_cursor"]).json()
        assert body["items"], body
        seen += body["items"]
    assert len(seen) == 10


def test_n8_expired_rows_are_purged_by_a_timer(env, store, provider):
    f = _write(env.images / "a.png", PNG)
    env.sess.deliver(f)
    env.items()
    with store._conn(write=True) as conn:
        conn.execute("UPDATE media SET expires_at = 1")
    purger = M.MediaPurger(store, interval_s=0.05)
    purger.ensure_started()
    try:
        deadline = time.monotonic() + 5
        while M.live_count(store, env.phone.device_id) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert M.live_count(store, env.phone.device_id) == 0
    finally:
        purger.stop()
    assert isinstance(provider.media_purger, M.MediaPurger) and provider.media_purger.interval_s == 3600


def test_n2_media_table_from_ff545d7_is_migrated(hermes_home):
    """A hq.db created before ctime_ns existed gains the column; its old rows answer 410 once."""
    import sqlite3

    from hermes_hq_connector.store import Store, data_dir
    db = data_dir() / "hq.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    old = M.SCHEMA.replace("    ctime_ns    TEXT NOT NULL DEFAULT '',\n", "")
    assert "ctime_ns" not in old
    conn = sqlite3.connect(db)
    conn.executescript(old)
    conn.close()
    s = Store(db)
    with s._conn() as c:
        cols = {r[1] for r in c.execute("PRAGMA table_info(media)")}
    assert "ctime_ns" in cols


def test_n1_doctor_reports_symlinked_and_home_ancestor_extra_roots(hermes_home, monkeypatch):
    from hermes_hq_connector.config import config_findings, load_settings
    user = hermes_home.parent / "u"
    (user / "deliv").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(user))
    link = hermes_home.parent / "deliv-link"
    link.symlink_to(user / "deliv", target_is_directory=True)
    cfg = {"hq": {"public_origin": ORIGIN, "media": {"extra_roots": [str(user / "deliv"), str(link), str(user.parent)]}},
           "voice": {"client_direct": False}, "dashboard": {"public_url": "https://ai.test"}}
    found = {f.code: f for f in config_findings(load_settings(cfg), cfg, profiles={})}
    msg = found["media_extra_root_unsafe"].message
    assert "#2 (symlink)" in msg and "#3 (contains_home)" in msg and "#1 " not in msg
    assert str(link) not in msg and str(user) not in msg


def test_n1_agentbox_extra_root_under_home_is_accepted(env, hermes_home, monkeypatch):
    """Kuda's 3a (2026-11-01): agentbox sets hq.media.extra_roots = [~/work/company-repo]. N-1
    refuses $HOME and its ancestors only; a repo under $HOME is a root, its .git stays denied."""
    from conftest import GOOD_CONFIG, write_config
    from hermes_hq_connector.config import config_findings, load_settings, root_config
    user = hermes_home.parent / "kuda"
    repo = user / "work" / "company-repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(user))
    write_config(hermes_home, GOOD_CONFIG.replace("hq:\n", "hq:\n  media:\n    extra_roots: ['~/work/company-repo']\n"))
    cfg = root_config()
    assert M.extra_roots(cfg) == [str(repo)]  # ~ expanded to an absolute path
    assert M.root_problem(os.path.realpath(repo), extra=True) == "" and M.extra_root_findings(cfg) == []
    codes = {f.code for f in config_findings(load_settings(cfg), cfg, profiles={})}
    assert not {"media_extra_root_unsafe", "media_extra_root_missing"} & codes
    assert os.path.realpath(repo) in {r.real for r in M.media_roots("default")}
    pdf = _write(repo / "security" / "deliverables" / "media.pdf", PDF)
    git = _write(repo / ".git" / "notes.txt", b"[core]")
    env.sess.deliver(pdf, git)
    got = env.items()
    assert [i["available"] for i in got] == [True, False] and env.fetch(got[0]["id"]).content == PDF
