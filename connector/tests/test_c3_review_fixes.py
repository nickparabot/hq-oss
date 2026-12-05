"""Regression tests for Security's C3 review (Anton, t_298ca508 at 3ee2b91): B-1 and N-C1 to N-C4.

* B-1: the Coolify reader never follows a redirect (the default handler would replay
  ``Authorization: Bearer`` to any Location: another path, another host, or https -> http).
* N-C1: ``/capabilities.self_check.findings`` sends only level + code to a device session; the
  config detail (gh path, repo strings, app keys) stays on the box (``hermes hq integrations``).
* N-C2: a deploy ask is bound to a full 40-hex commit (SR-11), at creation and at Approve.
* N-C3: an answer is refused once the integration is off, as ``open()`` already hides the ask.
* N-C4: the agent sees the bound SHA in ``hermes hq ask status|wait`` and in the Approve comment.
"""
from __future__ import annotations

import http.server as httpserver
import json
import threading

import pytest
from conftest import GOOD_CONFIG, write_config
from integ_helpers import HEAD, install_fake_gh, integrations_config, token_file
from test_cli import run
from test_routes import OP, ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector import integrations as I
from hermes_hq_connector.asks import AskError, AskLog, decision_comment
from hermes_hq_connector.config import root_config

COMMIT = "d" * 40


# ---- B-1: no redirects with the bearer token ----------------------------------------------------

class _Redirector(httpserver.BaseHTTPRequestHandler):
    requests: list = []
    code = 302
    location = "/api/v1/deploy?uuid=abc123def&force=true"

    def do_GET(self):  # noqa: N802
        type(self).requests.append((self.path, self.headers.get("Authorization")))
        if self.path.startswith("/api/v1/deploy"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"deployed": true}')
            return
        self.send_response(type(self).code)
        self.send_header("Location", self.location)
        self.end_headers()

    def log_message(self, format, *args):  # noqa: A002 - quiet
        pass


@pytest.fixture
def redirector():
    _Redirector.requests = []
    srv = httpserver.ThreadingHTTPServer(("127.0.0.1", 0), _Redirector)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield srv
    finally:
        srv.shutdown()
        srv.server_close()


@pytest.mark.parametrize("code", [301, 302, 303, 307, 308])
def test_http_get_never_follows_a_redirect(redirector, code, monkeypatch):
    monkeypatch.setattr(_Redirector, "code", code)
    base = f"http://127.0.0.1:{redirector.server_address[1]}"
    status, body = I._http_get(base + "/api/v1/applications/abc123def",
                               {"Authorization": "Bearer t0ken", "Accept": "application/json"}, 5)
    assert status == code and body == b""
    assert [p for p, _ in _Redirector.requests] == ["/api/v1/applications/abc123def"]


def test_deploy_reader_redirect_is_deploy_error_and_one_request(redirector, tmp_path):
    base = f"http://127.0.0.1:{redirector.server_address[1]}"
    s = I.IntegrationSettings(deploy_enabled=True, base_url=base,
                              token_file=str(token_file(tmp_path / "s", "bearer-DO-NOT-REPLAY")),
                              apps=(I.DeployApp("zim-platform", "abc123def", "production"),))
    with pytest.raises(I.IntegrationError) as e:
        I.DeployReader(s)._get("/api/v1/applications/abc123def")  # the real _http_get
    assert e.value.code == "deploy_error"
    assert _Redirector.requests == [("/api/v1/applications/abc123def", "Bearer bearer-DO-NOT-REPLAY")]


# ---- N-C1: findings carry no config values to a device ------------------------------------------

def test_capabilities_findings_device_vs_operator(http, hermes_home, tmp_path):  # noqa: F811
    from hqclient import DeviceClient
    secret_path = tmp_path / "very-private-dir" / "gh-missing"
    integrations_config(hermes_home, gh=secret_path, repos=("example-org/hq", "not-a-repo"),
                        extra="    deploy:\n      apps:\n        bad-app-key-XYZ: {uuid: 1}\n")
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    r = http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token()))
    assert r.status_code == 200, r.text
    findings = r.json()["self_check"]["findings"]
    codes = {f["code"] for f in findings}
    assert {"github_repo_invalid", "github_gh_missing", "deploy_app_invalid"} <= codes
    assert all(set(f) == {"level", "code"} for f in findings), findings
    for leak in (str(secret_path), "very-private-dir", "not-a-repo", "bad-app-key-XYZ"):
        assert leak not in r.text
    # The operator (dashboard session) still gets the detail it needs to fix the config.
    r = http.get("/api/plugins/hq/capabilities", headers=OP)
    assert r.status_code == 200 and str(secret_path) in r.text
    # And so does `hermes hq integrations` on the box.
    rc, out = run(["integrations"])
    assert rc == 0 and str(secret_path) in out


# ---- N-C2: deploy asks bind a full commit -------------------------------------------------------

@pytest.fixture
def on(hermes_home, tmp_path):
    integrations_config(hermes_home, gh=install_fake_gh(tmp_path / "ghbin"), token=token_file(tmp_path / "s"))
    return I.load_integrations(root_config())


def test_deploy_ask_requires_a_full_commit(on, store):
    log = AskLog(store, on)
    for bad in ("", "d" * 7, "d" * 39, "D" * 40, "g" * 40):
        with pytest.raises(AskError) as e:
            log.create_deploy(app="zim-platform", commit_sha=bad, recommended="approve", reason="x")
        assert e.value.code in ("commit_required", "bad_commit"), bad
    ask, _ = log.create_deploy(app="zim-platform", commit_sha=COMMIT, recommended="approve", reason="x")
    assert ask.commit_sha == COMMIT


def test_cli_deploy_ask_requires_commit(on, store):
    with pytest.raises(SystemExit):
        run(["ask", "deploy", "--app", "zim-platform", "--recommend", "hold", "--reason", "Friday"], store=store)
    rc, out = run(["ask", "deploy", "--app", "zim-platform", "--commit", "abc1234", "--recommend", "hold",
                   "--reason", "Friday"], store=store)
    assert rc == 1 and "bad_commit" in out


def test_unbound_legacy_deploy_ask_cannot_be_approved(on, store):
    """A deploy ask stored before N-C2 (no commit) can be held or sent back, never approved."""
    log = AskLog(store, on)
    ask, _ = log._create("deploy", source="agent", dedupe_key="agent:legacy", app="zim-platform",
                         environment="production", commit_sha="", title="", reason="x", recommended="approve",
                         ttl_s=3600)
    with pytest.raises(AskError) as e:
        log.answer(ask.id, answer="approve", text="", decision_id="dec_a", device_id="d", owner_label="K", sha="")
    assert e.value.code == "commit_required" and e.value.status == 409


# ---- N-C3: no answers once the integration is off -----------------------------------------------

def test_answer_refused_after_integration_turned_off(on, store, hermes_home):
    log = AskLog(store, on)
    deploy, _ = log.create_deploy(app="zim-platform", commit_sha=COMMIT, recommended="approve", reason="x")
    merge, _ = log.create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD, recommended="approve", reason="x")
    write_config(hermes_home, GOOD_CONFIG)  # both integrations off now
    off = AskLog(store, I.load_integrations(root_config()))
    for ask, code in ((deploy, "deploy_disabled"), (merge, "github_disabled")):
        with pytest.raises(AskError) as e:
            off.answer(ask.id, answer="hold", text="", decision_id="dec_" + code, device_id="d", owner_label="K")
        assert (e.value.code, e.value.status) == (code, 409)
        assert off.get(ask.id).answer_event() is None


# ---- N-C4: the agent sees the bound SHA ---------------------------------------------------------

def test_status_prints_the_bound_sha(on, store):
    rc, out = run(["ask", "merge", "--repo", "example-org/hq", "--pr", "12", "--sha", HEAD, "--recommend", "approve",
                   "--reason", "x", "--json"], store=store)
    ask_id = json.loads(out)["ask_id"]
    rc, out = run(["ask", "status", ask_id], store=store)
    assert rc == 0 and HEAD in out
    AskLog(store, on).answer(ask_id, answer="approve", text="", decision_id="dec_x", device_id="d",
                             owner_label="Kuda S26", sha=HEAD)
    rc, out = run(["ask", "wait", ask_id], store=store)
    assert rc == 0 and f"merge only this exact head {HEAD}" in out
    rc, out = run(["ask", "deploy", "--app", "zim-platform", "--commit", COMMIT, "--recommend", "approve",
                   "--reason", "x", "--json"], store=store)
    rc, out = run(["ask", "status", json.loads(out)["ask_id"]], store=store)
    assert rc == 0 and COMMIT in out


def test_approve_comment_names_the_exact_head(on, store):
    log = AskLog(store, on)
    merge, _ = log.create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD, recommended="approve", reason="x")
    merge, _ = log.answer(merge.id, answer="approve", text="", decision_id="dec_m", device_id="d", owner_label="K",
                          sha=HEAD)
    assert f"merge only this exact head {HEAD}" in decision_comment(merge, owner_label="K", at=0)
    deploy, _ = log.create_deploy(app="zim-platform", commit_sha=COMMIT, recommended="approve", reason="x")
    deploy, _ = log.answer(deploy.id, answer="approve", text="", decision_id="dec_d", device_id="d", owner_label="K",
                           sha=COMMIT)
    assert f"deploy only this exact head {COMMIT}" in decision_comment(deploy, owner_label="K", at=0)


def test_answer_route_refuses_after_integration_turned_off(http, hermes_home, tmp_path, provider):  # noqa: F811
    from hqclient import DeviceClient
    from test_routes_integrations import auth, record
    integrations_config(hermes_home, gh=install_fake_gh(tmp_path / "ghbin"), token=token_file(tmp_path / "s"))
    phone = DeviceClient(ORIGIN)
    _pair_over_http(http, phone)
    ask, _ = AskLog(provider.store, I.load_integrations(root_config())).create_deploy(
        app="zim-platform", commit_sha=COMMIT, recommended="approve", reason="x")
    did = record(http, phone, ask.id, "approve", kind="deploy").json()["decision_id"]
    write_config(hermes_home, GOOD_CONFIG)  # deploys turned off before the human answers
    r = http.post(f"/api/plugins/hq/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve", "seen_sha": COMMIT})
    assert r.status_code == 409 and r.json() == {"error": "deploy_disabled"}
    assert http.get(f"/api/plugins/hq/decisions/{did}", headers=auth(phone)).json()["delivery_result"] == "failed"
    assert AskLog(provider.store, I.load_integrations(root_config())).get(ask.id).answer_event() is None


def test_deploy_approve_route_needs_seen_sha(http, hermes_home, tmp_path, provider):  # noqa: F811
    from hqclient import DeviceClient
    from test_routes_integrations import auth, record
    integrations_config(hermes_home, gh=install_fake_gh(tmp_path / "ghbin"), token=token_file(tmp_path / "s"))
    phone = DeviceClient(ORIGIN)
    _pair_over_http(http, phone)
    ask, _ = AskLog(provider.store, I.load_integrations(root_config())).create_deploy(
        app="zim-platform", commit_sha=COMMIT, recommended="approve", reason="x")
    did = record(http, phone, ask.id, "approve", kind="deploy").json()["decision_id"]
    r = http.post(f"/api/plugins/hq/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve"})
    assert r.status_code == 422 and r.json() == {"error": "seen_sha_required"}
