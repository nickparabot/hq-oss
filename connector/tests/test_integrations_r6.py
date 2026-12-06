"""AC-29 / R6: neither the app nor the connector's HQ-facing API contains a call to GitHub merge
endpoints or deploy endpoints. Merge and deploy asks are delivered only as decisions.

Three independent checks:

1. **Static**: no source file of the app (``app/``, ``src/``) or the connector (``connector/hq``)
   contains a GitHub merge call (``gh pr merge``, REST ``/pulls/<n>/merge`` or ``/merges``, GraphQL
   ``mergePullRequest`` / auto-merge), any direct ``api.github.com`` or ``gh api`` call, or a
   Coolify deploy/lifecycle endpoint.
2. **API surface**: every route the connector mounts, with its methods, is on an explicit list.
   A new write route fails here until someone reviews it against R6.
3. **Runtime**: the whole ask flow (inbox, ask detail, approve, PR list, deploy status) runs
   against a real ``gh`` subprocess (fake binary) and a recording Coolify transport, and every
   external call it made is a read-only shape.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest
from test_routes import ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

REPO = Path(__file__).resolve().parents[2]

FORBIDDEN = {
    "gh pr merge (argv)": re.compile(r"""["']pr["']\s*,\s*["']merge["']"""),
    "gh pr merge (shell)": re.compile(r"\bgh\s+pr\s+merge\b"),
    "gh api": re.compile(r"""\bgh\s+api\b|["']gh["']\s*,\s*["']api["']|gh_argv\([^)]*["']api["']"""),
    "GitHub REST merge": re.compile(r"/pulls/[^\s\"'`]*?/merge\b|/repos/[^\s\"'`]*?/merges\b"),
    "GitHub GraphQL merge": re.compile(r"mergePullRequest|enablePullRequestAutoMerge|mergeBranch|enqueuePullRequest"),
    "direct GitHub API": re.compile(r"api\.github\.com"),
    "Coolify deploy": re.compile(r"/api/v1/deploy\b|/api/v1/(applications|services|databases)/[^\s\"'`]*/(start|restart|stop|deploy)\b"),
}


def _sources() -> list[Path]:
    files = []
    for base, exts in ((REPO / "app", (".ts", ".tsx")), (REPO / "src", (".ts", ".tsx", ".js")),
                       (REPO / "modules", (".ts", ".tsx", ".kt", ".swift")), (REPO / "connector" / "hq", (".py",))):
        for p in base.rglob("*"):
            if p.suffix in exts and p.is_file() and "node_modules" not in p.parts and "_vendor" not in p.parts:
                files.append(p)
    return files


def test_static_no_merge_or_deploy_calls_in_app_or_connector():
    files = _sources()
    assert len(files) > 50 and any(p.name == "integrations.py" for p in files) and any(p.suffix == ".tsx" for p in files)
    hits = []
    for p in files:
        text = p.read_text(encoding="utf-8", errors="replace")
        for name, rx in FORBIDDEN.items():
            for m in rx.finditer(text):
                hits.append(f"{p.relative_to(REPO)}: {name}: {m.group(0)!r}")
    assert hits == [], "R6: merge/deploy calls found:\n" + "\n".join(hits)


@pytest.mark.parametrize("snippet", [
    'subprocess.run(["gh", "pr", "merge", "12"])', "gh pr merge 12 --squash", 'gh_argv("gh", ["api", "x"])',
    "fetch(`https://api.github.com/repos/o/r/pulls/12/merge`, {method: 'PUT'})",
    "mutation { mergePullRequest(input: {}) }", "GET /api/v1/deploy?uuid=abc",
    "/api/v1/applications/abc123/restart",
])
def test_the_static_patterns_catch_known_merge_and_deploy_calls(snippet):
    assert any(rx.search(snippet) for rx in FORBIDDEN.values()), snippet


# The connector's HQ-facing API, in full. Writes are pairing, push registration, decisions and
# ask ANSWERS (a decision for the agent). Admin routes are operator-only and never on the HQ edge.
EXPECTED_ROUTES = {
    ("POST", "/pair/redeem"), ("GET", "/capabilities"), ("GET", "/devices"), ("DELETE", "/devices/{device_id}"),
    ("GET", "/inbox"), ("GET", "/events/{event_id}"), ("GET", "/push/registration"), ("POST", "/push/registration"),
    ("DELETE", "/push/registration"), ("POST", "/decisions"), ("POST", "/decisions/{decision_id}/delivery"),
    ("GET", "/decisions"), ("GET", "/decisions/{decision_id}"),
    ("GET", "/integrations"), ("GET", "/integrations/github/prs"), ("GET", "/integrations/github/prs/{owner}/{name}/{number}"),
    ("GET", "/integrations/deploy/apps"), ("GET", "/integrations/deploy/apps/{app}"),
    ("GET", "/asks"), ("GET", "/asks/{ask_id}"), ("POST", "/asks/{ask_id}/answer"),
    # 1a (blocking questions, plugin-only, spec PR #243/#268): reviewed against R6 — the answer route
    # is a decision, not a deploy or merge ask, and nothing here calls gh or Coolify. The answer is
    # signed (1-sec, later) and stored as an unsigned answer until then.
    ("GET", "/questions"), ("GET", "/questions/metrics"), ("GET", "/questions/{question_id}"),
    ("POST", "/questions/{question_id}/answer"),
    # Offers (spec 2026-11-12-hq-offer-card-spec, AC-OF-26): reviewed against R6 — the answer route
    # performs exactly one Kanban board write (start_card | create_card) through kanban_db, and no
    # other action exists to propose. Nothing here can merge, deploy, publish, spend or egress.
    ("GET", "/offers"), ("GET", "/offers/metrics"), ("GET", "/offers/{offer_id}"),
    ("POST", "/offers/{offer_id}/answer"),
    ("GET", "/briefs"), ("GET", "/briefs/{brief_id}"),  # A8: read-only briefs feed
    # M1 (R-MEDIA-1, allowlist v1.4 section 2e): agent media by opaque id, GET only, device only
    ("GET", "/sessions/{session_id}/media"), ("GET", "/media/{media_id}"),
    # D9 (spec Part C, C.7; edge rows AC-P11, Anton): HQ Projects, device only, owner-scoped
    ("GET", "/projects"), ("POST", "/projects"), ("PATCH", "/projects/{project_id}"),
    ("DELETE", "/projects/{project_id}"), ("POST", "/projects/membership"), ("GET", "/projects/{project_id}/chats"),
    # D11 C-V2: Visa pairing (token routes) and owner approval of a new device (device bearer).
    ("POST", "/pair/visa/challenge"), ("POST", "/pair/visa"), ("POST", "/devices/{device_id}/confirm-by-owner"),
    # D9b (spec Part C, C.7 / C.13; edge row allowlist v1.7, Anton SA-9): the folder picker's only
    # source, GET and read-only. The path a write may link is gated by the same scan (HQ-RS-8, A-7);
    # nothing here writes, merges or deploys.
    ("GET", "/projects/folders"),
    ("POST", "/admin/pairings"), ("GET", "/admin/pairings/{pairing_id}"), ("POST", "/admin/devices/{device_id}/confirm"),
    ("PATCH", "/admin/devices/{device_id}"), ("DELETE", "/admin/devices/{device_id}"),
}


def test_connector_api_surface_is_exactly_the_reviewed_list():
    from hermes_hq_connector.routes import build_router
    router = build_router(lambda: None)
    got = {(m, r.path) for r in router.routes for m in getattr(r, "methods", set()) if m != "HEAD"}
    assert got == EXPECTED_ROUTES, f"new: {sorted(got - EXPECTED_ROUTES)}; gone: {sorted(EXPECTED_ROUTES - got)}"
    for method, path in got:
        assert "merge" not in path and "deploy" not in path.replace("/integrations/deploy/apps", ""), (method, path)
        if path.startswith("/integrations"):
            assert method == "GET", (method, path)


def test_runtime_every_external_call_in_the_ask_flow_is_read_only(http, hermes_home, tmp_path, monkeypatch,  # noqa: F811
                                                                   provider):
    from urllib.parse import urlsplit

    from hqclient import DeviceClient
    from integ_helpers import HEAD, gh_calls, install_fake_gh, integrations_config, token_file
    from test_integrations import FakeCoolify

    from hermes_hq_connector import integrations as I
    from hermes_hq_connector.asks import AskLog
    from hermes_hq_connector.config import root_config

    gh_dir = tmp_path / "ghbin"
    integrations_config(hermes_home, gh=install_fake_gh(gh_dir), token=token_file(tmp_path / "s"))
    fake = FakeCoolify()
    monkeypatch.setattr(I, "_http_get", fake)
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)

    def h():
        return bearer(c.device_token())

    log = AskLog(provider.store, I.load_integrations(root_config()))
    merge, _ = log.create_merge(repo="example-org/hq", pr_number=12, recommended="approve", reason="x")
    deploy, _ = log.create_deploy(app="zim-platform", commit_sha="d" * 40, recommended="approve", reason="y")
    for path in ("/inbox", f"/asks/{merge.id}", f"/asks/{deploy.id}", "/integrations/github/prs",
                 "/integrations/deploy/apps"):
        assert http.get(f"/api/plugins/hq{path}", headers=h()).status_code == 200, path
    for ask, kind, extra in ((merge, "merge", {"seen_sha": HEAD}), (deploy, "deploy", {"seen_sha": "d" * 40})):
        d = http.post("/api/plugins/hq/decisions", headers=h(), json={
            "client_ref": f"r6-{kind}-0000", "item_kind": kind, "item_ref": f"ask:{ask.id}",
            "question_snapshot": "?", "options_snapshot": [], "chosen": "approve"}).json()
        r = http.post(f"/api/plugins/hq/asks/{ask.id}/answer", headers=h(),
                      json={"decision_id": d["decision_id"], "answer": "approve", **extra})
        assert r.status_code == 200, r.text
    calls = gh_calls(gh_dir)
    assert calls and {tuple(a[:2]) for a in calls} <= set(I.GH_ALLOWED), calls
    assert ("pr", "view") in {tuple(a[:2]) for a in calls}
    paths = [urlsplit(u).path for u, _ in fake.calls]
    assert paths and all(any(p.match(path) for p in I.COOLIFY_PATHS) for path in paths), paths


# ---- AC-OF-26: the offer path cannot skip a gate ------------------------------------------------

def test_the_offer_path_has_no_gate_skipping_call_and_a_closed_action_enum():
    """An offer's answers are accept/decline/snooze, and Accept performs one Kanban board write.

    Two independent facts, both structural rather than a policy sentence:
    the action vocabulary is an enum of two, and the offer modules reach no merge/deploy/publish/
    spend/egress API — only ``kanban_db``.
    """
    from hermes_hq_connector.offers import ACTIONS, DECLINE_REASONS

    assert ACTIONS == ("start_card", "create_card")
    assert DECLINE_REASONS == ("not_now", "wrong_approach", "already_done", "never")

    offers_py = (REPO / "connector" / "hq" / "hq_connector" / "offers.py").read_text(encoding="utf-8")
    for name, rx in FORBIDDEN.items():
        assert not rx.search(offers_py), f"offers.py must not contain {name}"
    # No outbound client of any kind on the offer path: the only side effect is kanban_db.
    for forbidden in ("requests.", "urllib", "http.client", "subprocess", "httpx", "aiohttp"):
        assert forbidden not in offers_py, f"offers.py must not import {forbidden}"

    board_py = (REPO / "connector" / "hq" / "hq_connector" / "board.py").read_text(encoding="utf-8")
    start = board_py.split("def start_card", 1)[1].split("def create_card", 1)[0]
    create = board_py.split("def create_card", 1)[1]
    for snippet in (start, create):
        assert "kanban_db" in snippet
        assert "DELETE FROM" not in snippet and "UPDATE tasks SET" not in snippet  # API, not raw SQL
        assert "assign_task" not in snippet  # an offer never changes an assignee


def test_offer_copy_never_reads_as_an_approval():
    """AC-OF-22: the strings a human reads. Accept, never Approve; no hold, no review step."""
    from hermes_hq_connector.offers import ACCEPT_FOOTER

    assert ACCEPT_FOOTER == "Accepting starts the work. It approves nothing."
    sources = [REPO / "connector" / "hq" / "hq_connector" / "offers.py",
               REPO / "connector" / "hq" / "hq_connector" / "routes_offers.py",
               REPO / "connector" / "hq" / "hq_connector" / "tools_offers.py",
               REPO / "connector" / "hq" / "hq_connector" / "cli_offers.py"]
    for path in sources:
        text = path.read_text(encoding="utf-8")
        # A quoted string in these modules is copy a human may read. None may offer a gate verb.
        for word in ("Approve", "Hold", "Review", "approve", "hold"):
            assert f'"{word}"' not in text and f"'{word}'" not in text, (
                f"{path.name} renders {word!r}: an offer is not an approval (O-13)")
