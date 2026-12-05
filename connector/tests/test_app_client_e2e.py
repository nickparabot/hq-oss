"""End-to-end: the HQ app's own TypeScript pairing client against a real ``hermes dashboard``.

The app code (src/pairing, src/backends) runs in Node with software P-256 keys
(src/testing/soft-device-key.ts) through connector/tests/app-client/run.mjs. It proves the bytes
the app produces are the bytes the connector accepts, end to end:

QR pairing (phone A) and manual-code pairing (phone B) -> pending refused -> CLI confirm ->
activation poll -> capabilities and devices with fresh device tokens (fingerprints match) ->
ws-ticket -> /api/ws with the ticket subprotocol -> gateway.ready -> phone A revokes phone B from
the app (live socket 4403, next connect 401) -> CLI revokes phone A (4403, next connect 401).

Same throwaway-home dashboard as test_e2e_dashboard.py; nothing touches ~/.hermes.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import ORIGIN
from test_e2e_dashboard import AGENT_DIR, BOOT, HERMES_PY, PUBLIC_HOST, _env, dashboard, e2e_home, hermes  # noqa: F401

pytestmark = pytest.mark.e2e

REPO = Path(__file__).resolve().parents[2]
HARNESS = Path(__file__).resolve().parent / "app-client"


def _node() -> str:
    node = shutil.which("node")
    if not node:
        pytest.fail("node is required for the app-client e2e test")
    major = int(subprocess.run([node, "-p", "process.versions.node.split('.')[0]"], capture_output=True,
                               text=True, check=True).stdout.strip())
    if major < 23:
        pytest.fail(f"node >= 23 (type stripping) is required, found {major}")
    if not (REPO / "node_modules" / "ws").is_dir():
        pytest.fail("node_modules missing: run `npm ci` at the repo root")
    return node


def _qr_uri(home: Path) -> str:
    """Create a pairing in-process against the dashboard's home and return its QR URI (what the
    terminal QR encodes). The secret only goes to the harness's config file in the tmp dir."""
    from hermes_hq_connector.pairing import pairing_uri
    from hermes_hq_connector.store import Store
    old = os.environ.get("HERMES_HOME")
    os.environ["HERMES_HOME"] = str(home)
    try:
        new = Store().create_pairing(label="app e2e QR", profile="", created_by="cli", ttl_s=300,
                                     require_confirm=True)
    finally:
        if old is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = old
    return pairing_uri(ORIGIN, new)


def _seed_media(home: Path) -> dict:
    """M1: a session in the dashboard home's real state.db whose assistant delivered a PNG, a 9 MiB
    MP4 (Range only) and a file outside the roots (listed as unavailable)."""
    import base64
    import sqlite3
    import time

    from hermes_state import SessionDB
    images, videos = home / "cache" / "images", home / "cache" / "videos"
    images.mkdir(parents=True, exist_ok=True)
    videos.mkdir(parents=True, exist_ok=True)
    png = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + bytes(range(64))
    (images / "e2e.png").write_bytes(png)
    tail = "E2E-TAIL-0123456"
    with open(videos / "e2e.mp4", "wb") as fh:
        fh.write(b"\x00\x00\x00\x18ftypisom")
        fh.truncate(9 * 1024 * 1024 - len(tail))
        fh.seek(0, 2)
        fh.write(tail.encode())
    sid = "20261101_000000_e2e001"
    db = SessionDB(home / "state.db")
    db.create_session(sid, source="cli")
    db.close()
    conn = sqlite3.connect(home / "state.db")
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'assistant', ?, ?)",
                 (sid, f"Renders:\nMEDIA:{images / 'e2e.png'}\nMEDIA:{videos / 'e2e.mp4'}\nMEDIA:/etc/hosts.png",
                  time.time()))
    conn.commit()
    conn.close()
    return {"session_id": sid, "png_b64": base64.b64encode(png).decode(), "big_tail": tail, "home": str(home)}


def test_app_typescript_client_pairs_uses_and_is_revoked(e2e_home, dashboard, tmp_path):  # noqa: F811
    node = _node()
    uri = _qr_uri(e2e_home)
    assert uri.startswith("hq-pair:v1?b=https%3A%2F%2Fhq.test&id=")

    r = hermes(e2e_home, "hq", "pair", "--label", "app e2e code", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Z]{8}-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout

    cfg = {
        "base": dashboard["base"], "host": PUBLIC_HOST, "origin": ORIGIN, "uri": uri, "code": m.group(1),
        "cli": [str(HERMES_PY), str(BOOT)], "cwd": str(AGENT_DIR), "env": _env(e2e_home),
        "media": _seed_media(e2e_home),
    }
    cfg_file = tmp_path / "app-client.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    cfg_file.chmod(0o600)
    proc = subprocess.run([node, "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", str(HARNESS / "hook.mjs"),
                           str(HARNESS / "run.mjs"), str(cfg_file)],
                          cwd=str(REPO), capture_output=True, text=True, timeout=240)
    out = proc.stdout + proc.stderr
    sys.stdout.write(out)
    assert proc.returncode == 0 and "APP CLIENT E2E PASSED" in proc.stdout, out[-6000:]
    assert "FAIL " not in proc.stdout, out[-6000:]
