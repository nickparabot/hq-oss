"""D9b linked folders (spec Part C v1.4): AC-P7, AC-P8 and the folder parts of AC-P2 / AC-P3a / AC-P10,
with HQ-RS-8, RC-C4, A-2, A-6, A-7 and HQ-RS-14. Test names carry the requirement id; the PR body's
"For Anton" table maps each requirement to these tests.

Same harness as ``test_projects.py`` (real auth middlewares, the connector router, a throwaway
HERMES_HOME). Git work trees are made by hand (a ``.git`` directory with ``HEAD`` and a reflog),
plus one real ``git init`` to prove the reflog reader matches git; the connector itself never runs
git.
"""
from __future__ import annotations

import ast
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from conftest import ORIGIN, audit_text, write_config

from hermes_hq_connector import folders as F
from hermes_hq_connector import projects as P
from hermes_hq_connector.config import config_findings, load_settings
from hermes_hq_connector.constants import PROJECTS_FEATURE
from test_projects import _device, app, env, http  # noqa: F401  (pytest fixtures)

CONNECTOR = Path(__file__).resolve().parent.parent / "hq" / "hq_connector"
SHA = "a" * 40


def repo(path: Path, *, commit_at: int = 1_790_000_000) -> Path:
    git = path / ".git"
    (git / "logs").mkdir(parents=True, exist_ok=True)
    (git / "HEAD").write_text("ref: refs/heads/main\n")
    (git / "logs" / "HEAD").write_text(
        f"{'0' * 40} {SHA} Linus <l@x> {commit_at - 100} +0000\tcommit (initial): one\n"
        f"{SHA} {SHA} Linus <l@x> {commit_at} +0200\tcommit: two\n"
        f"{SHA} {SHA} Linus <l@x> {commit_at + 500} +0000\tcheckout: moving from main to x\n")
    return path


def set_roots(home: Path, roots: list) -> None:
    lines = "".join(f"      - {r}\n" for r in roots)
    write_config(home, f"""\
hq:
  public_origin: {ORIGIN}
  projects:
    folder_roots:
{lines or "      []"}
voice:
  client_direct: false
dashboard:
  public_url: https://ai.test
""" if roots else f"""\
hq:
  public_origin: {ORIGIN}
voice:
  client_direct: false
dashboard:
  public_url: https://ai.test
""")


@pytest.fixture
def tree(tmp_path, env):
    """
    work/company/            root, not a repo
        hq/                  repo, level 1           -> listed
        hq/sub/              repo inside a repo      -> never listed (not scanned below a repo)
        group/zim/           repo, level 2           -> listed
        a/b/deep/            repo, level 3           -> refused (too deep)
        plain/               not a repo              -> refused
        .secret/repo/        under a dot-directory   -> refused
        escape -> outside/evil   symlink out of the root -> refused
    work/single/             root that is itself a repo -> listed as itself only
        docs/                a subdirectory of a root repo, made a repo too -> refused
    work/link -> work/company    a root that is itself a symlink -> skipped
    outside/evil/            a repo outside every root
    """
    w = tmp_path / "work"
    c = w / "company"
    repo(c / "hq", commit_at=1_790_000_300)
    repo(c / "hq" / "sub")
    repo(c / "group" / "zim", commit_at=1_790_000_900)
    repo(c / "a" / "b" / "deep")
    (c / "plain").mkdir(parents=True)
    repo(c / ".secret" / "repo")
    evil = repo(tmp_path / "outside" / "evil")
    os.symlink(evil, c / "escape")
    single = repo(w / "single", commit_at=1_780_000_000)
    repo(single / "docs")
    os.symlink(c, w / "link")
    set_roots(env.home, [str(c), str(single), str(w / "link")])
    env.w, env.c, env.single, env.evil = w, c, single, evil
    return env


def folders_of(env, client=None):
    r = env.call("GET", "projects/folders", client)
    assert r.status_code == 200, r.text
    return r.json()


def write(env, path, client=None):
    p = env.create(f"P{abs(hash(str(path))) % 10 ** 8}")
    return env.call("PATCH", f"projects/{p['id']}", client, json={"if_rev": 1, "folder_path": path})


# ---- A-2: empty by default ------------------------------------------------------------------------

def test_a2_folder_roots_empty_by_default(env, tmp_path):
    repo(tmp_path / "work" / "hq")
    assert F.configured_roots() == []
    assert folders_of(env) == {"roots": [], "folders": []}
    r = env.call("POST", "projects", json={"client_ref": "z" * 16, "name": "Z", "folder_path": str(tmp_path / "work" / "hq")})
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}
    assert '"reason":"folder_no_roots"' in audit_text(env.home)


def test_capability_advertises_folders(env):
    assert PROJECTS_FEATURE == {"version": 1, "folders": True}


# ---- AC-P7: the list ------------------------------------------------------------------------------

def test_acp7_lists_git_work_trees_at_most_2_levels_root_repo_as_itself(tree):
    body = folders_of(tree)
    assert body["roots"] == ["company", "single"]  # the symlinked root is skipped
    assert [(f["label"], f["path"]) for f in body["folders"]] == [
        ("zim", os.path.realpath(tree.c / "group" / "zim")),
        ("hq", os.path.realpath(tree.c / "hq")),
        ("single", os.path.realpath(tree.single)),
    ]  # newest commit first
    assert [f["last_commit_at"] for f in body["folders"]] == [1_790_000_900, 1_790_000_300, 1_780_000_000]
    assert set(body) == {"roots", "folders"} and all(set(f) == {"path", "label", "last_commit_at"} for f in body["folders"])


def test_acp7_reflog_reader_matches_real_git(tmp_path, env):
    if not shutil.which("git"):
        pytest.skip("git not installed")
    r = tmp_path / "work" / "real"
    r.mkdir(parents=True)
    gitenv = {**os.environ, "GIT_AUTHOR_DATE": "@1790001234 +0000", "GIT_COMMITTER_DATE": "@1790001234 +0000",
              "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    for cmd in (["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]):
        subprocess.run(["git", *cmd], cwd=r, check=True, env=gitenv)
    assert F.is_work_tree(str(r))
    # the reflog line carries the committer time of the commit
    assert F.last_commit_at(str(r)) == 1790001234
    set_roots(env.home, [str(tmp_path / "work")])
    assert [f["label"] for f in folders_of(env)["folders"]] == ["real"]


def test_acp7_a7_write_accepted_only_when_listed_stores_realpath(tree):
    for path in (tree.c / "hq", tree.c / "group" / "zim", tree.single):
        r = write(tree, str(path))
        assert r.status_code == 200, r.text
        assert r.json()["folder"] == {"path": os.path.realpath(path), "label": path.name, "missing": False, "allowed": True}
    # a path that does not resolve to itself is refused, even when it lands on a listed folder:
    # reaching hq via the symlinked root `link` would store another folder than the one submitted
    # (F1, t_edc83025: real != value -> folder_symlink, tested before the membership return)
    r = write(tree, str(tree.w / "link" / "hq"))
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}
    assert '"reason":"folder_symlink"' in audit_text(tree.home)


def test_acp7_a7_one_function_builds_the_list_and_checks_the_write():
    src = (CONNECTOR / "folders.py").read_text()
    fn = next(n for n in ast.walk(ast.parse(src)) if isinstance(n, ast.FunctionDef) and n.name == "check_write")
    calls = {c.func.id for c in ast.walk(fn) if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)}
    assert "scan" in calls  # the write gate is membership in scan()'s result
    routes = (CONNECTOR / "routes_projects.py").read_text()
    assert "_folders.scan().as_dict()" in routes and "check_folder_path" in routes
    assert "_folders.check_write(value)" in (CONNECTOR / "projects.py").read_text()


REFUSALS = {
    # HQ-RS-8 case: (path builder, audited reason)
    "dotdot_traversal": (lambda t: f"{t.c}/hq/../../../outside/evil", "folder_traversal"),
    "dotdot_inside": (lambda t: f"{t.c}/plain/../hq", "folder_traversal"),
    "symlink_out_of_root": (lambda t: str(t.c / "escape"), "folder_outside_roots"),
    "hermes_profile": (lambda t: str(t.home / "profiles" / "linus"), "folder_hermes_root"),
    "non_git": (lambda t: str(t.c / "plain"), "folder_not_git"),
    "dot_directory": (lambda t: str(t.c / ".secret" / "repo"), "folder_dot_directory"),
    "root_not_a_repo": (lambda t: str(t.c), "folder_root_not_git"),
    "subdir_of_root_repo": (lambda t: str(t.single / "docs"), "folder_inside_root_repo"),
    "repo_inside_repo": (lambda t: str(t.c / "hq" / "sub"), "folder_not_listed"),
    "repo_3_levels_down": (lambda t: str(t.c / "a" / "b" / "deep"), "folder_too_deep"),
    "outside_every_root": (lambda t: str(t.evil), "folder_outside_roots"),
    "relative": (lambda t: "work/company/hq", "folder_bad_path"),
    "nul": (lambda t: f"{t.c}/hq\x00x", "folder_bad_path"),
    "not_a_string": (lambda t: ["/x"], "folder_bad_path"),
    "too_long": (lambda t: "/" + "a" * 1100, "folder_bad_path"),
    "missing": (lambda t: str(t.c / "nope"), "folder_missing"),
}


@pytest.mark.parametrize("case", sorted(REFUSALS))
def test_acp7_hqrs8_refusals_422_audited_without_the_path(tree, case):
    build, reason = REFUSALS[case]
    if case == "hermes_profile":
        repo(tree.home / "profiles" / "linus")
    path = build(tree)
    for method, url, body in (("POST", "projects", {"client_ref": f"{case[:8]:x<16}", "name": f"N {case}", "folder_path": path}),):
        r = tree.call(method, url, json=body)
        assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}, (case, r.text)
    r = write(tree, path)
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}, (case, r.text)
    text = audit_text(tree.home)
    assert f'"reason":"{reason}"' in text, (case, text[-600:])
    shown = path if isinstance(path, str) else "/x"
    assert shown.replace("\x00", "") not in text and str(tree.w) not in text and str(tree.home / "profiles") not in text


def test_acp7_hermes_root_never_listed_even_under_a_root(tmp_path, env):
    """``~/.hermes`` case: a root that CONTAINS the Hermes home, with the home made a repo."""
    repo(env.home)
    repo(tmp_path / "ok")
    set_roots(env.home, [str(tmp_path)])
    assert [f["label"] for f in folders_of(env)["folders"]] == ["ok"]
    r = write(env, str(env.home))
    assert r.status_code == 422
    assert '"reason":"folder_hermes_root"' in audit_text(env.home)
    # a root that is the Hermes home itself, or under it, is skipped altogether
    set_roots(env.home, [str(env.home), str(env.home / "profiles")])
    assert folders_of(env) == {"roots": [], "folders": []}


def test_acp7_root_that_is_a_symlink_is_skipped_and_doctor_warns(tree):
    set_roots(tree.home, [str(tree.w / "link")])
    assert folders_of(tree) == {"roots": [], "folders": []}
    r = write(tree, str(tree.w / "link" / "hq"))
    assert r.status_code == 422
    findings = config_findings(load_settings(), profiles={})
    skipped = [f for f in findings if f.code == "projects_folder_root_skipped"]
    assert skipped and skipped[0].level == "warn" and "#1 (symlink)" in skipped[0].message
    assert str(tree.w) not in skipped[0].message  # named by position, never by path


def test_acp7_scan_never_follows_symlinks_below_a_root(tree):
    os.symlink(tree.c / "hq", tree.c / "hq-alias")  # inside the root, pointing inside the root
    paths = [f["path"] for f in folders_of(tree)["folders"]]
    assert len(paths) == len(set(paths)) == 3 and str(tree.c / "hq-alias") not in paths


def test_acp7_unlink_with_null_or_empty(tree):
    p = tree.create("U")
    r = tree.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "folder_path": str(tree.c / "hq")})
    assert r.status_code == 200 and r.json()["folder"]["allowed"]
    r = tree.call("PATCH", f"projects/{p['id']}", json={"if_rev": 2, "folder_path": None})
    assert r.status_code == 200 and r.json()["folder"] is None
    r = tree.call("PATCH", f"projects/{p['id']}", json={"if_rev": 3, "folder_path": str(tree.c / "hq")})
    r = tree.call("PATCH", f"projects/{p['id']}", json={"if_rev": 4, "folder_path": ""})
    assert r.status_code == 200 and r.json()["folder"] is None


def test_acp7_create_with_folder(tree):
    r = tree.call("POST", "projects", json={"client_ref": "c" * 16, "name": "C", "folder_path": str(tree.c / "hq")})
    assert r.status_code == 201
    assert r.json()["folder"] == {"path": os.path.realpath(tree.c / "hq"), "label": "hq", "missing": False, "allowed": True}


# ---- AC-P8: re-checked on every read (RC-C4) -------------------------------------------------------

def _linked(env, path: Path):
    r = env.call("POST", "projects", json={"client_ref": f"l{abs(hash(str(path))) % 10 ** 15:015d}", "name": f"L {path.name}",
                                           "folder_path": str(path)})
    assert r.status_code == 201, r.text
    return r.json()


def _folder(env, pid):
    return next(p for p in env.listing()["projects"] if p["id"] == pid)["folder"]


def stored(env, pid) -> str:
    with env.store._conn() as conn:
        return conn.execute("SELECT folder_path FROM projects WHERE id = ?", (pid,)).fetchone()[0]


def test_acp8_root_removed_from_folder_roots_after_linking(tree):
    p = _linked(tree, tree.c / "hq")
    set_roots(tree.home, [str(tree.single)])
    assert _folder(tree, p["id"]) == {"path": "", "label": "hq", "missing": False, "allowed": False}
    assert stored(tree, p["id"]) == os.path.realpath(tree.c / "hq")  # the link is kept
    set_roots(tree.home, [str(tree.c)])  # restoring the root brings it back
    assert _folder(tree, p["id"])["allowed"] is True


def test_acp8_linked_dir_swapped_for_a_symlink_leaving_the_root(tree):
    zim = tree.c / "group" / "zim"
    p = _linked(tree, zim)
    shutil.rmtree(zim)
    os.symlink(tree.evil, zim)
    assert _folder(tree, p["id"]) == {"path": "", "label": "zim", "missing": False, "allowed": False}
    # also on the bodies the writes return
    r = tree.call("PATCH", f"projects/{p['id']}", json={"if_rev": 1, "name": "Renamed"})
    assert r.status_code == 200 and r.json()["folder"]["path"] == "" and r.json()["folder"]["allowed"] is False


def test_acp8_symlink_swap_inside_the_root_is_also_refused(tree):
    """The stored value is a realpath: any component now resolving elsewhere fails closed."""
    zim = tree.c / "group" / "zim"
    p = _linked(tree, zim)
    shutil.rmtree(zim)
    os.symlink(tree.c / "hq", zim)
    assert _folder(tree, p["id"])["allowed"] is False


def test_acp8_folder_deleted_is_missing(tree):
    p = _linked(tree, tree.c / "hq")
    shutil.rmtree(tree.c / "hq")
    assert _folder(tree, p["id"]) == {"path": "", "label": "hq", "missing": True, "allowed": False}
    assert stored(tree, p["id"])


def test_acp8_folder_no_longer_a_repo_or_now_under_a_dot_dir(tree):
    p = _linked(tree, tree.c / "hq")
    shutil.rmtree(tree.c / "hq" / ".git")
    assert _folder(tree, p["id"]) == {"path": "", "label": "hq", "missing": False, "allowed": False}


def test_acp8_every_list_call_rescans(tree, monkeypatch):
    _linked(tree, tree.c / "hq")
    calls = []
    real = F.scan
    monkeypatch.setattr(F, "scan", lambda cfg=None: calls.append(1) or real(cfg))
    tree.listing()
    tree.listing()
    assert len(calls) == 2  # one fresh scan per GET projects, never cached


def test_acp8_no_scan_when_no_project_has_a_folder(env, monkeypatch):
    env.create("Plain")
    monkeypatch.setattr(F, "scan", lambda cfg=None: pytest.fail("scanned"))
    assert env.listing()["projects"][0]["folder"] is None


# ---- AC-P3a / HQ-RS-13: pinned devices -------------------------------------------------------------

def test_acp3a_pinned_device_folders_and_folder_writes_are_403(tree):
    pinned = _device(tree.store, profile="linus", name="Pinned")
    r = tree.call("GET", "projects/folders", pinned)
    assert r.status_code == 403 and r.json() == {"error": "device_scope"}
    p = tree.create("Mine")
    r = tree.call("PATCH", f"projects/{p['id']}", pinned, json={"if_rev": 1, "folder_path": str(tree.c / "hq")})
    assert r.status_code == 403 and r.json() == {"error": "device_scope"}
    assert '"reason":"pinned_device"' in audit_text(tree.home) and '"route":"folders"' in audit_text(tree.home)


def test_folders_route_needs_a_device_with_an_owner(tree):
    from test_projects import _set_owner
    _set_owner(tree.store, tree.phone.device_id, "")
    r = tree.call("GET", "projects/folders")
    assert r.status_code == 403 and r.json() == {"error": "device_scope"}
    r = tree.http.get("/api/plugins/hq/projects/folders")
    assert r.status_code == 401


def test_folders_route_shares_the_read_limit(tree):
    codes = [tree.call("GET", "projects/folders").status_code for _ in range(241)]
    assert codes[:240] == [200] * 240 and codes[240] == 429


# ---- HQ-RS-14 / A-6 --------------------------------------------------------------------------------

def test_hqrs14_shape_refused_before_any_filesystem_call(tree, monkeypatch):
    touched = []
    for name in ("realpath", "lexists", "isdir"):
        orig = getattr(os.path, name)
        monkeypatch.setattr(os.path, name, lambda *a, _o=orig, _n=name: touched.append(_n) or _o(*a))
    for bad in ("relative/x", "/a/../b", "/a/./b", "/x\x00", 5, "/" + "a" * 1100):
        with pytest.raises(P.ProjectError) as ei:
            P.check_folder_path(bad)
        assert ei.value.code == "folder_not_allowed"
    assert touched == []


def test_a6_audit_never_holds_a_submitted_path(tree):
    for path in (f"{tree.c}/hq/../../../etc", str(tree.evil), str(tree.c / "plain"), "/srv/very/private"):
        write(tree, path)
    text = audit_text(tree.home)
    for needle in (str(tree.c), str(tree.evil), "/srv/very/private", "/etc", "plain"):
        assert needle not in text, needle


# ---- F1..F3: Anton's after-the-fact read of D9b (card t_edc83025) ----------------------------------

def test_f1_a_symlink_to_another_listed_folder_is_refused_before_the_membership_return(tree):
    """F1: ``check_write`` returned on ``real in current.paths`` before the ``real != value`` test,
    so a listed work tree swapped for a symlink to another listed one was silently stored as the
    target — the link a human thinks they made is not the one that takes effect (it decides which
    tree's AGENTS.md lands in a new chat's prompt)."""
    hq, zim = tree.c / "hq", tree.c / "group" / "zim"
    assert os.path.realpath(zim) in F.scan().paths          # both are listed work trees
    shutil.rmtree(hq)
    os.symlink(zim, hq)                                     # ...and now one is a symlink to the other
    assert os.path.realpath(hq) == os.path.realpath(zim) in F.scan().paths  # membership alone still passes
    with pytest.raises(F.FolderRefused) as ei:
        F.check_write(str(hq))
    assert ei.value.reason == "folder_symlink"
    r = write(tree, str(hq))
    assert r.status_code == 422 and r.json() == {"error": "folder_not_allowed"}
    text = audit_text(tree.home)
    assert '"reason":"folder_symlink"' in text
    assert str(zim) not in text and str(hq) not in text     # A-6: the reason code, never the path
    # a path that resolves to itself is still accepted (the fix moves a test, it does not refuse links)
    assert F.check_write(str(zim)) == os.path.realpath(zim)
    assert F.check_write(str(zim) + "/") == os.path.realpath(zim)  # a trailing "/" is not a retarget


def test_f2_root_problem_refuses_home_ancestor_tmp_and_world_writable(tree, tmp_path):
    """F2: ``root_problem`` accepted roots that ``hq.media.extra_roots`` already refuses
    (``media.root_problem``), so the same shapes are skipped here with the same reason codes."""
    from hermes_hq_connector import media as M

    home = os.path.realpath(os.path.expanduser("~"))
    ww = tmp_path / "ww"
    ww.mkdir()
    os.chmod(ww, 0o777)
    cases = ((home, "home"), (os.path.dirname(home), "contains_home"), ("/tmp", "tmp"),
             ("/", "filesystem_root"), (str(ww), "world_writable"))
    for root, why in cases:
        assert F.root_problem(root) == why, (root, why)
        assert F.root_problem(root) == M.root_problem(os.path.realpath(root))  # parity, no drift
    # a dedicated directory under $HOME is the operator's pick and stays usable (agentbox's six roots)
    assert F.root_problem(str(tree.c)) == ""

    # doctor: one warn, named by position, never by path
    set_roots(tree.home, [str(tree.c), str(ww), home, "/tmp"])
    findings = config_findings(load_settings(), profiles={})
    skipped = [f for f in findings if f.code == "projects_folder_root_skipped"]
    assert skipped and skipped[0].level == "warn"
    assert "#2 (world_writable)" in skipped[0].message and "#3 (home)" in skipped[0].message
    assert "#4 (tmp)" in skipped[0].message and "#1 " not in skipped[0].message
    for needle in (str(tree.c), str(ww), home, "/tmp"):
        assert needle not in skipped[0].message, needle
    # ...and nothing under them can be linked (only the one usable root is left)
    assert folders_of(tree)["roots"] == ["company"]


def test_f3_audit_shows_a_folder_link_was_set_or_cleared(tree):
    """F3: a folder link decides which tree's AGENTS.md lands in a new chat's prompt, but the audit
    record could not show it: create recorded only created|replayed and update recorded nothing.
    A fixed vocabulary now rides on both routes; the path never does (A-6)."""
    def records(route, pid):
        out = []
        for line in audit_text(tree.home).splitlines():
            rec = json.loads(line)
            if rec.get("event") == "projects" and rec.get("route") == route and rec.get("project_id") == pid:
                out.append(rec)
        return out

    created = tree.call("POST", "projects",
                        json={"client_ref": "f1" + "0" * 14, "name": "Linked", "folder_path": str(tree.c / "hq")})
    assert created.status_code == 201
    pid = created.json()["id"]
    rec = records("create", pid)[-1]
    assert rec["result"] == "created" and rec["folder"] == "set"

    plain = tree.create("Unlinked")
    rec = records("create", plain["id"])[-1]
    assert rec["result"] == "created" and rec["folder"] == "none"

    r = tree.call("PATCH", f"projects/{pid}", json={"if_rev": 1, "name": "Renamed"})
    assert r.status_code == 200 and "folder" not in records("update", pid)[-1]
    r = tree.call("PATCH", f"projects/{pid}", json={"if_rev": 2, "folder_path": ""})
    assert r.status_code == 200 and records("update", pid)[-1]["folder"] == "cleared"
    r = tree.call("PATCH", f"projects/{pid}", json={"if_rev": 3, "folder_path": str(tree.c / "hq")})
    assert r.status_code == 200 and records("update", pid)[-1]["folder"] == "set"
    text = audit_text(tree.home)
    assert str(tree.c) not in text and "/hq" not in text
