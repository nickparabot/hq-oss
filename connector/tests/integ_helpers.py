"""C3 shared test helpers: a fake ``gh`` executable and integration config."""
from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

from conftest import GOOD_CONFIG, write_config

HEAD = "a" * 40
NEW_HEAD = "b" * 40

PR_VIEW = {
    "number": 12, "title": "R1: push relay service", "url": "https://github.com/example-org/hq/pull/12",
    "state": "OPEN", "isDraft": False, "author": {"login": "example-org"}, "headRefOid": HEAD,
    "headRefName": "feat/r1-push-relay", "baseRefName": "main", "reviewDecision": "REVIEW_REQUIRED",
    "additions": 120, "deletions": 4, "changedFiles": 3, "mergeable": "MERGEABLE",
    "statusCheckRollup": [
        {"__typename": "StatusContext", "context": "signoff", "state": "SUCCESS"},
        {"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "FAILURE"},
        {"__typename": "CheckRun", "name": "e2e", "status": "IN_PROGRESS", "conclusion": ""},
    ],
    "files": [{"path": "relay/server.py", "additions": 100, "deletions": 2},
              {"path": "README.md", "additions": 20, "deletions": 2}],
    "updatedAt": "2026-10-30T06:00:00Z",
}

FAKE_GH = r'''#!PYTHON
import json, os, sys
log = os.environ.get("FAKE_GH_LOG") or os.path.join(os.path.dirname(__file__), "gh-argv.log")
with open(log, "a") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\n")
state = json.load(open(os.path.join(os.path.dirname(__file__), "gh-state.json")))
args = sys.argv[1:]
if args[:2] == ["pr", "view"]:
    if state.get("fail"):
        sys.exit(1)
    view = dict(state["view"])
    view["headRefOid"] = state.get("head", view["headRefOid"])
    print(json.dumps(view))
elif args[:2] == ["pr", "diff"]:
    for i in range(state.get("diff_lines", 250)):
        print(f"+line {i}")
elif args[:2] == ["pr", "list"]:
    print(json.dumps([{k: state["view"][k] for k in ("number", "title", "url", "isDraft", "author", "headRefOid",
                                                       "reviewDecision", "updatedAt")}]))
else:
    sys.exit(64)
'''


def install_fake_gh(tmp: Path, **state) -> Path:
    tmp.mkdir(parents=True, exist_ok=True)
    gh = tmp / "gh"
    gh.write_text(FAKE_GH.replace("PYTHON", sys.executable), encoding="utf-8")
    gh.chmod(gh.stat().st_mode | stat.S_IXUSR)
    set_gh_state(tmp, **state)
    return gh


def set_gh_state(tmp: Path, **state) -> None:
    data = {"view": PR_VIEW, "head": HEAD, **state}
    (tmp / "gh-state.json").write_text(json.dumps(data), encoding="utf-8")


def gh_calls(tmp: Path) -> list[list[str]]:
    p = tmp / "gh-argv.log"
    return [json.loads(line) for line in p.read_text().splitlines()] if p.exists() else []


def token_file(tmp: Path, secret: str = "coolify-read-token-DO-NOT-LEAK") -> Path:
    tmp.mkdir(parents=True, exist_ok=True)
    p = tmp / "coolify-token"
    p.write_text(secret + "\n", encoding="utf-8")
    os.chmod(p, 0o600)
    return p


def integrations_config(home: Path, *, gh: Path | None = None, token: Path | None = None,
                        repos=("example-org/hq",), extra: str = "") -> None:
    text = GOOD_CONFIG.replace("hq:\n", "hq:\n  integrations:\n" + (
        f"    github:\n      enabled: true\n      gh_path: {gh}\n      repos: [{', '.join(repos)}]\n" if gh else "") + (
        "    deploy:\n      enabled: true\n      provider: coolify\n      base_url: https://coolify.test\n"
        f"      token_file: {token}\n      apps:\n        zim-platform: {{uuid: abc123def, environment: production}}\n"
        if token else "") + extra, 1)
    write_config(home, text)
