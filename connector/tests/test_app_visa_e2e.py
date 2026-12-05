"""End-to-end (A-V2): the HQ app's own Visa TypeScript against a fake Logto issuer and a REAL dashboard.

``connector/tests/app-visa/run.mjs`` loads ``src/visa`` exactly as the app does (software P-256 keys,
in-memory secret store, injected browser tab) and drives it through a real ``hermes dashboard`` with
the plugin and ``hq.visa`` enabled:

    business picker (userinfo organization_data, roles from the ID token)
    org-MFA 403 -> "Set up two-step sign-in" (no key yet)
    owner -> /pair/visa -> pending for ops -> `hermes hq devices confirm` -> active owner
    viewer -> pending for the OWNER (ops refused) -> owner's approval key -> active viewer, read-only

The fake issuer (``fakelogto.FakeLogto``) serves ``/oidc/auth``, ``/oidc/token`` (authorization_code
+ PKCE, refresh_token with ``organization_id`` [+ ``resource``]) and ``/oidc/me``; its tokens are
minted by ``FakeVisa`` at the current time, so the REAL C-V1/C-V2 verifier accepts them. Nothing
here reaches Visa (the tenant cannot reach it over the network either).
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import LIVE_HERMES, ORIGIN, PLUGIN_DIR
from fakevisa import CLIENT, ISSUER, ORG, OWNER_SUB, STAFF_SUB, VIEWER_SUB, FakeVisa
from fakelogto import FakeLogto
from test_e2e_dashboard import AGENT_DIR, BOOT, HERMES_PY, PUBLIC_HOST, _env, dashboard, hermes  # noqa: F401

pytestmark = pytest.mark.e2e

REPO = Path(__file__).resolve().parents[2]
HARNESS = Path(__file__).resolve().parent / "app-visa"
REDIRECT_URI = "https://hq.e2e.test/app/auth/callback"

USERS = {
    # key in the harness config -> (Visa sub, HQ role, email, name, MFA enrolled?)
    "owner": (OWNER_SUB, "owner", "ayanda@example.test", "Ayanda", True),
    "viewer": (VIEWER_SUB, "viewer", "kuda@example.test", "Kuda", True),
    "nomfa": (STAFF_SUB, "staff", "tendai@example.test", "Tendai", False),
}


def _node() -> str:
    node = shutil.which("node")
    if not node:
        pytest.fail("node is required for the app-visa e2e test")
    major = int(subprocess.run([node, "-p", "process.versions.node.split('.')[0]"], capture_output=True,
                               text=True, check=True).stdout.strip())
    if major < 23:
        pytest.fail(f"node >= 23 (type stripping) is required, found {major}")
    if not (REPO / "node_modules").is_dir():
        pytest.fail("node_modules missing: run `npm ci` at the repo root")
    return node


@pytest.fixture(scope="module")
def visa():
    return FakeVisa(origin=ORIGIN)


@pytest.fixture(scope="module")
def logto(visa):
    fake = FakeLogto(visa)
    for sub, role, email, name, mfa in USERS.values():
        fake.users[sub] = {"role": role, "email": email, "name": name, "mfa": mfa}
    fake.start()
    try:
        yield fake
    finally:
        fake.stop()


@pytest.fixture(scope="module")
def e2e_home(tmp_path_factory, visa):
    home = tmp_path_factory.mktemp("e2e-visa-app") / "home"
    assert LIVE_HERMES not in home.resolve().parents and home.resolve() != LIVE_HERMES
    home.mkdir(parents=True)
    jwks = visa.write_jwks(home / "hq" / "visa-jwks.json")
    (home / "config.yaml").write_text(
        f"hq:\n  public_origin: {ORIGIN}\n  deployment: managed\n" + visa.config_block(jwks)
        + f"voice:\n  client_direct: false\ndashboard:\n  public_url: https://{PUBLIC_HOST}\n"
        + "plugins:\n  enabled: [hq]\n", encoding="utf-8")
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "hq", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return home


def test_app_visa_client_pairs_owner_and_viewer(logto, e2e_home, dashboard, tmp_path):  # noqa: F811
    node = _node()
    visa_base = logto.base_url
    cfg = {
        "base": dashboard["base"],
        "host": PUBLIC_HOST,
        "origin": ORIGIN,
        "orgId": ORG,
        "orgName": "Ayanda's Mobile Salon",
        "visa": {
            "base": visa_base,
            # The app's VisaConfig, with the endpoints pinned at the fake issuer (config.ts shape).
            "config": {
                "issuer": ISSUER,
                "clientId": CLIENT,
                "authorizationEndpoint": f"{visa_base}/oidc/auth",
                "tokenEndpoint": f"{visa_base}/oidc/token",
                "userinfoEndpoint": f"{visa_base}/oidc/me",
                "revocationEndpoint": f"{visa_base}/oidc/token/revocation",
                "redirectHost": "hq.e2e.test",
                "redirectPath": "/app/auth/callback",
                "redirectUri": REDIRECT_URI,
            },
        },
        "users": {key: {"sub": sub, "role": role} for key, (sub, role, *_rest) in USERS.items()},
        "cli": [str(HERMES_PY), str(BOOT)],
        "cwd": str(AGENT_DIR),
        "env": _env(e2e_home),
    }
    cfg_file = tmp_path / "app-visa.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    cfg_file.chmod(0o600)

    proc = subprocess.run(
        [node, "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
         "--import", str(HARNESS / "hook.mjs"), str(HARNESS / "run.mjs"), str(cfg_file)],
        cwd=str(REPO), capture_output=True, text=True, timeout=300)
    out = proc.stdout + proc.stderr
    sys.stdout.write(out)
    assert proc.returncode == 0 and "APP VISA E2E PASSED" in proc.stdout, out[-8000:]
    assert "FAIL " not in proc.stdout, out[-8000:]

    # The audit trail (SR-48) records both Visa registrations, the ops confirm and the owner approval.
    events = [json.loads(line) for line in (e2e_home / "hq" / "audit.log").read_text().splitlines()]
    kinds = [(e["event"], e.get("outcome"), e.get("role")) for e in events
             if e["event"] in ("visa_pair", "device_owner_confirm", "device_confirm")]
    assert ("visa_pair", "ok", "owner") in kinds
    assert ("visa_pair", "ok", "viewer") in kinds
    assert ("device_owner_confirm", "ok", "viewer") in kinds
    assert any(e[0] == "device_confirm" for e in kinds)
