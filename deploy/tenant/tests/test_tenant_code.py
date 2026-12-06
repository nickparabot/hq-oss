"""Unit tests: managed boot config, team seeding, routine trigger, and the OpenRouter key flow.
Everything runs against tmp dirs with fakes for every network call."""
from __future__ import annotations

import importlib.util
import json
import sys
from datetime import date
from pathlib import Path

import pytest
import yaml

T = Path(__file__).resolve().parents[1]
REPO = T.parents[1]


def load(name: str, path: Path):
    spec = importlib.util.spec_from_loader(name, loader=None, origin=str(path))
    from importlib.machinery import SourceFileLoader
    loader = SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    loader.exec_module(mod)
    return mod


sys.path.insert(0, str(T / "image"))
sys.path.insert(0, str(T / "bin"))
ht = load("hq_tenant", T / "image" / "hq_tenant.py")
sr = load("salon_routine", T / "image" / "salon_routine.py")
GOOD = {"HQ_TENANT_HOST": "hq-test.ourco.example", "HQ_TENANT_TZ": "Africa/Harare", "HQ_TENANT_MODEL_MODE": "stub"}


@pytest.fixture(autouse=True)
def _managed_dir(tmp_path, monkeypatch):
    """Never touch the host's /etc/hermes from a test."""
    d = tmp_path / "etc-hermes"
    monkeypatch.setattr(ht, "MANAGED_DIR", d)
    return d


# ------------------------------------------------------------- refusals

@pytest.mark.parametrize("env,dotenv,msg", [
    ({**GOOD, "HQ_TENANT_HOST": ""}, {}, "HQ_TENANT_HOST"),
    ({**GOOD, "HQ_TENANT_HOST": "https://x.com"}, {}, "HQ_TENANT_HOST"),
    ({**GOOD, "GATEWAY_ALLOW_ALL_USERS": "true"}, {}, "allow all"),
    (GOOD, {"TELEGRAM_ALLOW_ALL_USERS": "1"}, "allow all"),
    ({**GOOD, "HERMES_DASHBOARD_BASIC_AUTH_USERNAME": "x"}, {}, "basic auth"),
    (GOOD, {"HERMES_DASHBOARD_BASIC_AUTH_PASSWORD": "x"}, "basic auth"),
    (GOOD, {"TELEGRAM_BOT_TOKEN": "x"}, "allowlist"),
    ({**GOOD, "HQ_TENANT_MODEL_MODE": "openrouter", "HQ_TENANT_MODEL": "x/y"}, {}, "OPENROUTER_API_KEY"),
    ({**GOOD, "HQ_TENANT_MODEL_MODE": "openrouter"}, {}, "HQ_TENANT_MODEL"),
    ({**GOOD, "HQ_TENANT_MODEL_MODE": "local"}, {}, "MODEL_MODE"),
])
def test_refuses_unsafe_env(env, dotenv, msg):
    with pytest.raises(ht.Refuse, match=msg):
        ht.check_env(env, dotenv)


def test_allowlisted_platform_and_falsy_allow_all_are_fine():
    ht.check_env({**GOOD, "GATEWAY_ALLOW_ALL_USERS": "false"},
                 {"TELEGRAM_BOT_TOKEN": "x", "TELEGRAM_ALLOWED_USERS": "123"})


def test_boot_refuses_and_returns_1(tmp_path, capsys):
    assert ht.boot({**GOOD, "GATEWAY_ALLOW_ALL_USERS": "yes"}, base=tmp_path) == 1
    assert "REFUSING" in capsys.readouterr().err


# ------------------------------------------------------------- managed config

def test_boot_writes_managed_config_everywhere_and_keeps_other_keys(tmp_path, monkeypatch):
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    (tmp_path / "config.yaml").write_text(yaml.safe_dump({
        "voice": {"client_direct": True, "tts": "edge"}, "plugins": {"enabled": ["x"], "disabled": ["hq"]},
        "custom": {"keep": 1}}))
    (tmp_path / "profiles" / "books").mkdir(parents=True)
    assert ht.boot(GOOD, base=tmp_path) == 0
    for home in (tmp_path, tmp_path / "profiles" / "books"):
        c = yaml.safe_load((home / "config.yaml").read_text())
        assert c["hq"] == {"public_origin": "https://hq-test.ourco.example", "deployment": "managed",
                           "require_confirmation": True}
        assert c["dashboard"]["public_url"] == "https://hq-test.ourco.example"
        assert c["voice"]["client_direct"] is False
        assert "hq" in c["plugins"]["enabled"] and "hq" not in c["plugins"].get("disabled", [])
        assert c["timezone"] == "Africa/Harare"
        assert c["agent"]["disabled_toolsets"] == ["browser", "computer_use", "memory", "skills"]
        assert c["memory"] == {"memory_enabled": False, "user_profile_enabled": False}
        assert c["model"]["provider"] == "custom" and c["model"]["base_url"].startswith("http://stub-llm")
        assert (home / "plugins" / "hq" / "plugin.yaml").exists()
        assert not list((home / "plugins" / "hq").rglob("__pycache__"))
    root = yaml.safe_load((tmp_path / "config.yaml").read_text())
    assert root["custom"] == {"keep": 1} and root["voice"]["tts"] == "edge" and "x" in root["plugins"]["enabled"]
    assert root["kanban"]["max_in_progress"] == 1


def test_openrouter_mode_never_keeps_a_key_in_config(tmp_path, monkeypatch):
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    (tmp_path / "config.yaml").write_text(yaml.safe_dump({"model": {"api_key": "sk-old", "base_url": "http://x"}}))
    env = {**GOOD, "HQ_TENANT_MODEL_MODE": "openrouter", "HQ_TENANT_MODEL": "google/gemini-2.5-flash",
           "OPENROUTER_API_KEY": "sk-test"}
    assert ht.boot(env, base=tmp_path) == 0
    text = (tmp_path / "config.yaml").read_text()
    assert "sk-" not in text
    assert yaml.safe_load(text)["model"] == {"provider": "openrouter", "default": "google/gemini-2.5-flash"}


def test_boot_mirrors_the_key_into_the_managed_scope_only(tmp_path, monkeypatch, _managed_dir, capsys):
    """Profile workers get a scrubbed environ + their .env + the managed scope (Hermes v0.22.5), so the
    key must reach /etc/hermes/.env; never the volume, never stdout; removed again in stub mode."""
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    (tmp_path / "profiles" / "frontdesk").mkdir(parents=True)
    (tmp_path / "profiles" / "frontdesk" / ".env").write_text("OTHER=1\n")
    env = {**GOOD, "HQ_TENANT_MODEL_MODE": "openrouter", "HQ_TENANT_MODEL": "google/gemini-3.6-flash",
           "OPENROUTER_API_KEY": "sk-or-test-123", "OTHER_SECRET": "nope"}
    assert ht.boot(env, base=tmp_path) == 0
    f = _managed_dir / ".env"
    assert f.read_text() == "OPENROUTER_API_KEY=sk-or-test-123\n"
    assert oct(f.stat().st_mode & 0o777) == "0o640"
    assert not list(_managed_dir.glob("*.hq-tmp"))
    out = capsys.readouterr().out
    assert "sk-or" not in out and "managed-env=['OPENROUTER_API_KEY']" in out
    assert not [p for p in tmp_path.rglob("*") if p.is_file() and _managed_dir not in p.parents
                and "sk-or-test" in p.read_text(errors="ignore")], "the key must not land on the volume"
    assert ht.boot(GOOD, base=tmp_path) == 0
    assert not f.exists()


# ------------------------------------------------------------- seeding

def test_seed_team_v11_strips_scoring_notes_and_addresses(tmp_path, monkeypatch):
    import csv
    monkeypatch.setenv("HQ_TENANT_HOST", "hq-test.ourco.example")
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    res = ht.seed_team(T / "teams" / "salon-v1.1", "Ayanda's Mobile Salon", "Ayanda", date(2026, 11, 9),
                       base=tmp_path, create_profiles=False)
    salon = tmp_path / "salon"
    assert sorted(res["profiles"]) == ["books", "frontdesk", "manager", "marketing"]
    assert not list(tmp_path.rglob("answer_key")) and not (salon / "seed" / "generate_seed.py").exists()
    inbox = (salon / "seed" / "inbox.json").read_text()
    assert "test_expectation" not in inbox
    assert "2026-11-0" not in inbox or "2026-11-1" in inbox  # moved one week with --start
    # Legal R-1: no free-text notes column, in seed or live state
    for f in (salon / "seed" / "customers.csv", salon / "state" / "customers.csv"):
        header = next(csv.reader(f.open()))
        assert "notes" not in header and "zone" in header
    # Legal R-2 / README 8.2: addresses only under state/private, never in seed/
    assert not (salon / "seed" / "addresses.csv").exists()
    priv = salon / "state" / "private" / "addresses.csv"
    assert priv.exists() and oct(priv.stat().st_mode & 0o777) == "0o600"
    assert not any("Demo Lane" in p.read_text() for p in (salon / "seed").glob("*.csv"))
    assert (salon / "state" / "kit.csv").exists() and (salon / "state" / "ledger" / "transactions.csv").exists()
    # README: sections 0-7 only (section 11 quotes the Books answer key)
    readme = (salon / "README.md").read_text()
    assert "## 5. " in readme and "## 11." not in readme and "307.00" not in readme
    soul = (tmp_path / "profiles" / "manager" / "SOUL.md").read_text()
    assert "Ayanda's Mobile Salon" in soul and "{{" not in soul and "R-9" in soul and "T-HEALTH" in soul
    # 14 bundle routines (safety check-in on in the demo) + the retention script
    names = [j["name"] for j in res["jobs"]]
    assert len(names) == 15 and "manager-safety-checkin" in names and names[-1] == "retention"
    assert len(list((tmp_path / "scripts").glob("salon__*.py"))) == 15
    assert {j["name"] for j in res["jobs"] if j["kind"] == "script"} == {"frontdesk-address-cleanup", "retention"}
    c = yaml.safe_load((tmp_path / "profiles" / "books" / "config.yaml").read_text())
    assert c["hq"]["deployment"] == "managed" and "hq" in c["plugins"]["enabled"]
    assert c["memory"]["memory_enabled"] is False and {"memory", "skills", "browser"} <= set(c["agent"]["disabled_toolsets"])
    # re-seed keeps live state
    (salon / "state" / "bookings.csv").write_text("LIVE")
    ht.seed_team(T / "teams" / "salon-v1.1", "Ayanda's Mobile Salon", "Ayanda", date(2026, 11, 16),
                 base=tmp_path, create_profiles=False)
    assert (salon / "state" / "bookings.csv").read_text() == "LIVE"
    # --reset-state replaces it
    ht.seed_team(T / "teams" / "salon-v1.1", "Ayanda's Mobile Salon", "Ayanda", date(2026, 11, 16),
                 base=tmp_path, create_profiles=False, reset_state=True)
    assert (salon / "state" / "bookings.csv").read_text().startswith("id,")


def test_seed_team_removes_stale_team_profiles_only(tmp_path, monkeypatch):
    monkeypatch.setenv("HQ_TENANT_HOST", "hq-test.ourco.example")
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    for slug, marked in (("stock", True), ("mine", False)):
        (tmp_path / "profiles" / slug).mkdir(parents=True)
        if marked:
            (tmp_path / "profiles" / slug / ht.PROFILE_MARKER).write_text("x")
    res = ht.seed_team(T / "teams" / "salon-v1.1", "S", "O", date(2026, 11, 2), base=tmp_path, create_profiles=False)
    assert res["removed"] == ["stock"]
    assert not (tmp_path / "profiles" / "stock").exists() and (tmp_path / "profiles" / "mine").exists()


def test_seed_team_skips_safety_checkin_when_share_is_off(tmp_path, monkeypatch):
    import shutil
    monkeypatch.setenv("HQ_TENANT_HOST", "hq-test.ourco.example")
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    b = tmp_path / "b"
    shutil.copytree(T / "teams" / "salon-v1.1", b)
    sj = json.loads((b / "seed" / "salon.json").read_text())
    sj["safety"]["share_day_plan"]["value"] = False
    (b / "seed" / "salon.json").write_text(json.dumps(sj))
    res = ht.seed_team(b, "S", "O", date(2026, 11, 2), base=tmp_path / "home", create_profiles=False)
    assert "manager-safety-checkin" not in [j["name"] for j in res["jobs"]]


def test_seed_team_starter_v1_household_bundle(tmp_path, monkeypatch):
    """starter-v1 is a household, not a salon: its own root, seed file, cron namespace and live-file
    map, both name placeholders gone, no salon data terms, and 14 jobs under `team:`."""
    import csv
    monkeypatch.setenv("HQ_TENANT_HOST", "hq-test.ourco.example")
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    res = ht.seed_team(T / "teams" / "starter-v1", "Demo Household", "Kuda", date(2026, 11, 9),
                       base=tmp_path, create_profiles=False)
    home = tmp_path / "household"
    assert res["root"] == str(home) and res["cron_prefix"] == "team" and res["seed_file"] == "team.json"
    assert res["data_rules"] is False
    assert not (tmp_path / "salon").exists()
    assert sorted(res["profiles"]) == ["accounting", "chief", "shopper"]
    for slug in res["profiles"]:
        soul = (tmp_path / "profiles" / slug / "SOUL.md").read_text()
        assert "{{" not in soul, f"{slug} SOUL kept a placeholder"
        assert "Demo Household" in soul and "Kuda" in soul
        assert "Ayanda" not in soul and "T-HEALTH" not in soul, "the salon pilot terms must not be appended"
    # the live files come from _meta.json state_copies, not from the salon's hardcoded list
    for rel in ("state/members.csv", "state/pantry.csv", "state/price_book.csv", "state/shopping_list.csv",
                "state/ledger/transactions.csv", "state/ledger/bills.csv", "state/ledger/budget.csv"):
        assert (home / rel).is_file(), rel
    assert not (home / "state" / "bookings.csv").exists() and not (home / "state" / "kit.csv").exists()
    # addresses only under state/private (0700/0600), never in seed/
    assert not (home / "seed" / "addresses.csv").exists()
    priv = home / "state" / "private" / "addresses.csv"
    assert priv.is_file() and oct(priv.stat().st_mode & 0o777) == "0o600"
    assert oct((home / "state" / "private").stat().st_mode & 0o777) == "0o700"
    # seed/ is read-only, carries no answer key, no generator, no scoring notes
    assert oct((home / "seed").stat().st_mode & 0o777) == "0o555"
    assert not (home / "seed" / "generate_seed.py").exists() and not list(tmp_path.rglob("answer_key"))
    assert "test_expectation" not in (home / "seed" / "inbox.json").read_text()
    for f in ("inbox.json", "team.json", "templates.json", "photos.json", "_meta.json"):
        json.loads((home / "seed" / f).read_text())
    inbox = json.loads((home / "seed" / "inbox.json").read_text())
    assert inbox["messages"][0]["at"].startswith("2026-11-09"), "inbox must move to the seed Monday"
    # 13 bundle routines + the retention script, all in the `team:` namespace
    names = [j["name"] for j in res["jobs"]]
    assert len(names) == 14 and names[-1] == "retention" and len(set(names)) == 14
    assert {j["owner"] for j in res["jobs"] if j["owner"] != "-"} == {"chief", "shopper", "accounting"}
    assert {j["name"] for j in res["jobs"] if j["kind"] == "script"} == {"accounting-reconcile", "retention"}
    scripts = sorted(p.name for p in (tmp_path / "scripts").glob("team__*.py"))
    assert len(scripts) == 14 and "team__chief-morning-brief.py" in scripts
    # the installed README is sections 0-7, with both placeholders filled
    readme = (home / "README.md").read_text()
    assert "## 7. " in readme and "## 11." not in readme and "2026-11-05-starter-team" not in readme
    assert "{{" not in readme
    # re-seed keeps live state; --reset-state replaces it
    (home / "state" / "ledger" / "bills.csv").write_text("LIVE")
    ht.seed_team(T / "teams" / "starter-v1", "Demo Household", "Kuda", date(2026, 11, 16),
                 base=tmp_path, create_profiles=False)
    assert (home / "state" / "ledger" / "bills.csv").read_text() == "LIVE"
    ht.seed_team(T / "teams" / "starter-v1", "Demo Household", "Kuda", date(2026, 11, 16),
                 base=tmp_path, create_profiles=False, reset_state=True)
    assert (home / "state" / "ledger" / "bills.csv").read_text().startswith("bill_id,")
    rows = list(csv.DictReader((home / "state" / "ledger" / "transactions.csv").open()))
    assert len(rows) == 12


def test_bundle_state_copies_defaults_to_salon_and_stays_under_state():
    assert ht.bundle_state_copies({}) == ht.STATE_COPIES
    mine = ht.bundle_state_copies({"state_copies": {"bills.csv": "state/ledger/bills.csv"}})
    assert mine == {"bills.csv": "state/ledger/bills.csv"}, "a bundle map replaces the salon's, not merges"
    for bad in ("../outside.csv", "/etc/passwd", "seed/bills.csv", ""):
        with pytest.raises(SystemExit):
            ht.bundle_state_copies({"state_copies": {"bills.csv": bad}})
    with pytest.raises(SystemExit):
        ht.bundle_state_copies({"state_copies": {}})


def test_substitute_refuses_a_leftover_placeholder():
    assert ht.substitute("a {{TEAM_NAME}} b {{SALON_NAME}} c {{OWNER_NAME}}", "T", "O", what="x") == "a T b T c O"
    with pytest.raises(SystemExit, match=r"\{\{WHO\}\}"):
        ht.substitute("hi {{WHO}}", "T", "O", what="README")
    with pytest.raises(SystemExit, match="README"):
        ht.substitute("hi {{ TEAM_NAME }}", "T", "O", what="README")


def test_seed_team_refuses_a_bundle_whose_soul_keeps_a_placeholder(tmp_path, monkeypatch):
    import shutil
    monkeypatch.setenv("HQ_TENANT_HOST", "hq-test.ourco.example")
    monkeypatch.setattr(ht, "CONNECTOR_SRC", REPO / "connector" / "hq")
    b = tmp_path / "b"
    shutil.copytree(T / "teams" / "starter-v1", b)
    (b / "profiles" / "chief" / "SOUL.md").write_text("You serve {{UNKNOWN_PLACEHOLDER}}.\n")
    with pytest.raises(SystemExit, match="UNKNOWN_PLACEHOLDER"):
        ht.seed_team(b, "Demo Household", "Kuda", date(2026, 11, 9), base=tmp_path, create_profiles=False)


def test_install_routines_uses_the_bundle_prefix(monkeypatch):
    calls = []

    def fake_run(args, **kw):
        calls.append(args)
        out = "team:keep-me team:old-job  salon:left-alone" if args[1:3] == ["cron", "list"] else ""
        return type("P", (), {"stdout": out})()
    monkeypatch.setattr(ht, "run", fake_run)
    res = ht.install_routines([{"name": "keep-me", "cron": "* * * * *", "kind": "agent"},
                               {"name": "accounting-reconcile", "cron": "30 19 * * 0", "kind": "script"}],
                              paused=True, prefix="team")
    assert res == {"created": ["accounting-reconcile"], "removed": ["old-job"]}
    # only the bundle's own namespace is read and removed: a `salon:` job on the same tenant stays
    assert [c[3] for c in calls if c[1:3] == ["cron", "remove"]] == ["team:old-job"]
    names = {c[5] for c in calls if c[1:3] == ["cron", "create"]}
    assert names == {"team:accounting-reconcile"}


def test_install_routines_pauses_model_jobs_only_and_removes_stale(monkeypatch):
    calls = []

    def fake_run(args, **kw):
        calls.append(args)
        out = "salon:old-job  salon:keep-me" if args[1:3] == ["cron", "list"] else ""
        return type("P", (), {"stdout": out})()
    monkeypatch.setattr(ht, "run", fake_run)
    res = ht.install_routines([{"name": "keep-me", "cron": "* * * * *", "kind": "agent"},
                               {"name": "a-model", "cron": "0 7 * * *", "kind": "agent"},
                               {"name": "retention", "cron": "30 2 * * *", "kind": "script"}], paused=True)
    assert res == {"created": ["a-model", "retention"], "removed": ["old-job"]}
    creates = {c[5]: c for c in calls if c[1:3] == ["cron", "create"]}
    assert "--paused" in creates["salon:a-model"] and "--paused" not in creates["salon:retention"]


def test_seed_team_refuses_bundle_with_answer_key(tmp_path):
    b = tmp_path / "b"
    (b / "profiles").mkdir(parents=True)
    (b / "routines.yaml").write_text("routines: []\n")
    (b / "answer_key").mkdir()
    with pytest.raises(SystemExit, match="answer_key"):
        ht.seed_team(b, "S", "O", date(2026, 11, 2), base=tmp_path / "home", create_profiles=False)


def test_tenant_seed_tar_never_ships_answer_key(tmp_path):
    import io
    import tarfile
    ts = load("tenant_seed", T / "bin" / "tenant-seed")
    b = tmp_path / "b"
    for d in ("profiles/x", "seed", "answer_key"):
        (b / d).mkdir(parents=True)
    (b / "routines.yaml").write_text("routines: []\n")
    (b / "answer_key" / "k.json").write_text("{}")
    (b / "seed" / "a.csv").write_text("x")
    names = tarfile.open(fileobj=io.BytesIO(ts.bundle_tar(b))).getnames()
    assert "bundle/seed/a.csv" in names and not any("answer_key" in n for n in names)


# ------------------------------------------------------------- routine trigger

def test_routine_name_and_inbox_monitor(tmp_path):
    assert sr.routine_name("/x/salon__frontdesk-inbox-sweep.py") == "frontdesk-inbox-sweep"
    with pytest.raises(SystemExit):
        sr.routine_name("/x/other.py")
    (tmp_path / "seed").mkdir()
    (tmp_path / "inbox").mkdir()
    (tmp_path / "seed" / "inbox.json").write_text(json.dumps({"messages": [
        {"id": "IN01", "to": "frontdesk"}, {"id": "IN02", "to": "marketing"}]}))
    (tmp_path / "inbox" / "x.json").write_text(json.dumps({"id": "IN09", "to": "frontdesk"}))
    assert sr.unprocessed_inbox("frontdesk", tmp_path) == ["IN01", "IN09"]
    (tmp_path / "state" / "frontdesk").mkdir(parents=True)
    (tmp_path / "state" / "frontdesk" / "processed.txt").write_text("IN01\nIN09\n")
    assert sr.unprocessed_inbox("frontdesk", tmp_path) == []


# ------------------------------------------------------------- OpenRouter key never leaks

def test_openrouter_create_keeps_only_the_hash(tmp_path, monkeypatch, capsys):
    import _tenantlib as L
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    L.save({"slug": "hq-test-salon", "app_uuid": "app1"})
    ork = load("openrouter_key", T / "bin" / "openrouter-key")
    secret = "sk-or-v1-" + "f" * 64
    sent = {}
    monkeypatch.setattr(L, "orapi", lambda m, p="", b=None: {"key": secret, "data": {"hash": "h" * 64, "name": b["name"]}}
                        if m == "POST" else {})
    monkeypatch.setattr(L, "set_envs", lambda app, envs, shown_once=frozenset(): sent.update(envs=envs, once=shown_once))
    assert ork.main(["create", "hq-test-salon", "--limit", "10", "--reset", "monthly"]) == 0
    assert sent["envs"] == {"OPENROUTER_API_KEY": secret} and "OPENROUTER_API_KEY" in sent["once"]
    out = capsys.readouterr()
    reg = (tmp_path / "hq-test-salon.json").read_text()
    assert secret not in out.out + out.err + reg
    assert json.loads(reg)["openrouter_key_hash"] == "h" * 64
    assert (tmp_path / "hq-test-salon.json").stat().st_mode & 0o077 == 0


def test_openrouter_create_deletes_key_if_coolify_fails(tmp_path, monkeypatch):
    import _tenantlib as L
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    L.save({"slug": "hq-test-salon", "app_uuid": "app1"})
    ork = load("openrouter_key2", T / "bin" / "openrouter-key")
    calls = []

    def fake(m, p="", b=None):
        calls.append((m, p))
        return {"key": "sk-or-x", "data": {"hash": "abc"}} if m == "POST" else {}

    def boom(*a, **k):
        raise L.OpError("Coolify down")

    monkeypatch.setattr(L, "orapi", fake)
    monkeypatch.setattr(L, "set_envs", boom)
    with pytest.raises(SystemExit):
        ork.main(["create", "hq-test-salon"])
    assert ("DELETE", "/abc") in calls
    assert "openrouter_key_hash" not in json.loads((tmp_path / "hq-test-salon.json").read_text())


def test_redact_hides_values():
    import _tenantlib as L
    r = L.redact({"key": "OPENROUTER_API_KEY", "value": "sk", "real_value": "sk", "nested": [{"token": "t"}], "uuid": "u"})
    assert r["value"] == r["real_value"] == r["nested"][0]["token"] == "<redacted>" and r["uuid"] == "u"


def test_tenant_rm_refuses_without_confirm_and_fresh_backup(tmp_path, monkeypatch):
    import _tenantlib as L
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    L.save({"slug": "hq-test-salon", "app_uuid": "app1", "backups": []})
    rm = load("tenant_rm", T / "bin" / "tenant-rm")
    with pytest.raises(SystemExit, match="confirm"):
        rm.main(["hq-test-salon", "--confirm", "other", "--backup-id", "x"])
    with pytest.raises(SystemExit, match="backup"):
        rm.main(["hq-test-salon", "--confirm", "hq-test-salon", "--backup-id", "x"])


def test_monitors_fire_only_on_change(tmp_path):
    from datetime import datetime
    (tmp_path / "state" / "manager").mkdir(parents=True)
    (tmp_path / "seed").mkdir()
    (tmp_path / "seed" / "salon.json").write_text(json.dumps(
        {"safety": {"check_in": {"value": {"ask_after_end_min": 30}}}}))
    (tmp_path / "state" / "bookings.csv").write_text(
        "id,date,start,end,status\nBK1,2026-11-03,08:00,10:00,booked\nBK2,2026-11-03,11:00,13:00,booked\n"
        "BK3,2026-11-03,08:00,09:00,completed\nBK4,2026-11-04,08:00,09:00,booked\n")
    assert sr.today_still_booked(date(2026, 11, 3), tmp_path) == ["BK1", "BK2"]
    assert sr.safety_due(datetime(2026, 11, 3, 10, 29), tmp_path) == []
    assert sr.safety_due(datetime(2026, 11, 3, 10, 30), tmp_path) == ["BK1"]
    (tmp_path / "state" / "manager" / "checkins.txt").write_text("BK1\n")
    assert sr.safety_due(datetime(2026, 11, 3, 14, 0), tmp_path) == ["BK2"]
    assert sr.changed("r", "manager", ["BK2"], tmp_path) is True
    assert sr.changed("r", "manager", ["BK2"], tmp_path) is False
    assert sr.changed("r", "manager", [], tmp_path) is False


def test_address_cleanup_blanks_due_booking_rows_only(tmp_path):
    (tmp_path / "state" / "private").mkdir(parents=True)
    f = tmp_path / "state" / "private" / "addresses.csv"
    f.write_text("key,kind,address,access_note,clear_after\n"
                 "BK1,booking,1 Demo Lane,gate 1234,2026-11-03\n"
                 "BK2,booking,2 Demo Lane,,2026-11-10\n"
                 "CU1,saved,3 Demo Lane,,\n")
    f.chmod(0o600)
    assert sr.address_cleanup(date(2026, 11, 3), tmp_path) == 1
    text = f.read_text()
    assert "1 Demo Lane" not in text and "gate 1234" not in text and "[cleared 2026-11-03]" in text
    assert "2 Demo Lane" in text and "3 Demo Lane" in text
    assert oct(f.stat().st_mode & 0o777) == "0o600"
    log = (tmp_path / "logs" / "frontdesk" / "address-cleanup.log").read_text()
    assert log == "2026-11-03 cleared=1\n"
    assert sr.address_cleanup(date(2026, 11, 3), tmp_path) == 0


def test_retention_prunes_and_counts(tmp_path):
    import os
    import time
    salon, home = tmp_path / "salon", tmp_path
    (salon / "state" / "private").mkdir(parents=True)
    (salon / "outbox" / "frontdesk").mkdir(parents=True)
    (home / "logs").mkdir()
    old = time.time() - 40 * 86400
    for p in (salon / "outbox" / "frontdesk" / "old.json", home / "logs" / "gateway.log.1"):
        p.write_text("x")
        os.utime(p, (old, old))
    (salon / "outbox" / "frontdesk" / "new.json").write_text("x")
    (salon / "state" / "customers.csv").write_text("id,name\nCU1,A\nCU2,B\nCU3,C\n")
    (salon / "state" / "bookings.csv").write_text(
        "id,date,customer_id\nBK1,2025-01-01,CU1\nBK2,2026-10-01,CU2\nBK3,2025-01-01,CU2\n")
    (salon / "state" / "private" / "addresses.csv").write_text("key,kind,address\nBK1,booking,[cleared 2026-01-01]\n")
    calls = []

    def fake_run(args, **kw):
        calls.append(args)
        out = json.dumps([{"id": "t_old", "completed_at": time.time() - 100 * 86400},
                          {"id": "t_new", "completed_at": time.time()}]) if "list" in args else ""
        return type("P", (), {"returncode": 0, "stdout": out})()
    res = sr.retention(date(2026, 11, 3), salon, home, run=fake_run)
    assert ["sessions", "prune", "--older-than", "14", "--yes"] == calls[0][1:]
    assert calls[-1][1:] == ["kanban", "archive", "t_old"]
    assert res["outbox_deleted"] == 1 and res["logs_deleted"] == 1 and res["clients_deleted"] == 1
    assert res["client_records"] == 2 and res["addresses_purged"] == 1 and res["cards_archived"] == 1
    assert "CU1" not in (salon / "state" / "customers.csv").read_text()
    assert json.loads((salon / "logs" / "retention" / "latest.json").read_text())["clients_deleted"] == 1


def test_openrouter_zdr_guardrail_all_groups_one_model(tmp_path, monkeypatch):
    import _tenantlib as L
    monkeypatch.setattr(L, "REGISTRY", tmp_path)
    ork = load("openrouter_key", T / "bin" / "openrouter-key")
    L.save({"slug": "salon", "app_uuid": "a", "openrouter_key_hash": "h" * 64})
    calls, store = [], {}

    def fake_v1(method, path, body=None):
        calls.append((method, path, body))
        if path == "/endpoints/zdr":
            return {"data": [{"model_id": "anthropic/claude-haiku-5.5", "tag": "amazon-bedrock/us-east-1"},
                             {"model_id": "anthropic/claude-haiku-5.5", "tag": "google-vertex"}]}
        if path == "/guardrails" and method == "GET":
            return {"data": []}
        if path == "/guardrails" and method == "POST":
            store.update(body, id="g1")
            return {"data": dict(store)}
        if path == "/guardrails/g1" and method == "GET":
            return {"data": dict(store)}
        if path.endswith("/assignments/keys") and method == "POST":
            store["assigned"] = body["key_hashes"]
            return {"assigned_count": 1}
        if path.endswith("/assignments/keys"):
            return {"data": [{"key_hash": k} for k in store.get("assigned", [])]}
        raise AssertionError(path)
    monkeypatch.setattr(L, "orv1", fake_v1)
    monkeypatch.setattr(L, "orapi", lambda m, p="", b=None: {"data": {"limit": 10, "limit_reset": "monthly"}})
    with pytest.raises(SystemExit):
        ork.main(["zdr", "salon", "--model", "x/not-zdr"])
    with pytest.raises(SystemExit):
        ork.main(["zdr", "salon", "--model", "anthropic/claude-haiku-5.5", "--providers", "openai"])
    assert ork.main(["zdr", "salon", "--model", "anthropic/claude-haiku-5.5"]) == 0
    assert all(store[f] is True for f in ork.ZDR_FIELDS)
    assert store["allowed_models"] == ["anthropic/claude-haiku-5.5"] and store["limit_usd"] == 10
    assert store["assigned"] == ["h" * 64]
    assert ork.main(["zdr-check", "salon"]) == 0
    store["enforce_zdr_other"] = False
    assert ork.main(["zdr-check", "salon"]) == 1


def test_zdr_check_accepts_only_the_model_or_its_dated_snapshot():
    ork = load("openrouter_key_same", T / "bin" / "openrouter-key")
    m = "google/gemini-3.6-flash"
    assert ork.same_model([m], m)
    assert ork.same_model([m + "-20260721"], m)
    assert not ork.same_model([m + "-lite"], m)
    assert not ork.same_model([m, "openai/gpt-5"], m)
    assert not ork.same_model([], m)
    assert not ork.same_model(None, m)
