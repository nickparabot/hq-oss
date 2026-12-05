from __future__ import annotations

import pytest
from conftest import ORIGIN, write_config

from hermes_hq_connector.config import (
    Settings, config_findings, has_errors, load_settings, normalise_origin, runtime_findings)


def codes(findings, level=None):
    return {f.code for f in findings if level is None or f.level == level}


def _cfg(**over):
    cfg = {"hq": {"public_origin": ORIGIN}, "voice": {"client_direct": False},
           "dashboard": {"public_url": "https://ai.test"}}
    for k, v in over.items():
        if v is None:
            cfg.pop(k, None)
        else:
            cfg[k] = v
    return cfg


def test_good_config_has_no_findings(hermes_home):
    # conftest's GOOD_CONFIG has no hq.deployment (dogfood default) on a non-agentbox origin.
    assert [f.code for f in config_findings(load_settings())] == ["deployment_dogfood"]
    cfg = _cfg(hq={"public_origin": ORIGIN, "deployment": "selfhosted"})
    assert config_findings(load_settings(cfg), cfg, {}) == []


@pytest.mark.parametrize("value,expected", [
    ("https://hq.ourhost.example", "https://hq.ourhost.example"),
    ("https://HQ.Ourhost.example/", "https://hq.ourhost.example"),
    ("https://hq.test:8443", "https://hq.test:8443"),
    ("https://hq.test:443", "https://hq.test"),
    ("http://hq.test", None),
    ("https://hq.test/path", None),
    ("https://user:pw@hq.test", None),
    ("https://hq.test?x=1", None),
    ("", None),
    (None, None),
])
def test_origin_normalisation(value, expected):
    assert normalise_origin(value) == expected


def test_public_origin_required():
    s = load_settings(_cfg(hq=None))
    assert codes(config_findings(s, _cfg(hq=None), {}), "error") == {"public_origin_invalid"}
    s = load_settings(_cfg(hq={"public_origin": "https://localhost"}))
    assert "public_origin_loopback" in codes(s.raw_errors)


# BYO-2: client_direct must be explicitly false in root and every profile.
@pytest.mark.parametrize("voice", [None, {}, {"client_direct": True}, {"client_direct": "false"}])
def test_client_direct_must_be_explicitly_false(voice):
    cfg = _cfg(voice=voice)
    assert "voice_client_direct" in codes(config_findings(load_settings(cfg), cfg, {}), "error")


def test_client_direct_checked_in_every_profile():
    cfg = _cfg()
    profiles = {"linus": {"voice": {"client_direct": False}}, "nick": {}}
    findings = config_findings(load_settings(cfg), cfg, profiles)
    f = [x for x in findings if x.code == "voice_client_direct"]
    assert f and "nick" in f[0].message and "linus" not in f[0].message


# BYO-3: dashboard.public_url set, https, not loopback.
@pytest.mark.parametrize("public_url,code", [
    (None, "public_url_unset"),
    ("", "public_url_unset"),
    ("http://ai.test", "public_url_invalid"),
    ("https://127.0.0.1", "public_url_loopback"),
    ("https://localhost", "public_url_loopback"),
])
def test_threat_model_a3_trap(public_url, code):
    cfg = _cfg(dashboard={} if public_url is None else {"public_url": public_url})
    assert code in codes(config_findings(load_settings(cfg), cfg, {}), "error")


def test_env_public_url_wins(monkeypatch):
    monkeypatch.setenv("HERMES_DASHBOARD_PUBLIC_URL", "https://ai.test")
    cfg = _cfg(dashboard={})
    assert codes(config_findings(load_settings(cfg), cfg, {})) == {"deployment_dogfood"}  # BYO-S12 only


def test_basic_provider_dogfood_warns_managed_refuses():
    cfg = _cfg(dashboard={"public_url": "https://ai.test", "basic_auth": {"username": "kuda"}})
    dog = config_findings(load_settings(cfg), cfg, {})
    assert codes(dog, "warn") == {"basic_provider_present", "deployment_dogfood"} and not has_errors(dog)
    cfg["hq"] = {"public_origin": ORIGIN, "deployment": "managed"}
    assert "basic_provider_present" in codes(config_findings(load_settings(cfg), cfg, {}), "error")


def test_managed_always_requires_confirmation_and_bad_deployment_fails_closed():
    s = load_settings(_cfg(hq={"public_origin": ORIGIN, "deployment": "managed", "require_confirmation": False}))
    assert s.require_confirmation is True
    s = load_settings(_cfg(hq={"public_origin": ORIGIN, "deployment": "yolo"}))
    assert s.managed and "deployment_invalid" in codes(s.raw_errors)


def test_byo_s12_dogfood_warns_off_agentbox():
    cfg = _cfg(hq={"public_origin": "https://hq.ourhost.example"})
    assert config_findings(load_settings(cfg), cfg, {}) == []
    cfg = _cfg(hq={"public_origin": "https://hq.example.com", "deployment": "dogfood"})
    f = config_findings(load_settings(cfg), cfg, {})
    assert codes(f, "warn") == {"deployment_dogfood"} and not has_errors(f) and "BYO-S12" in f[0].message


def test_byo_6_selfhosted_forces_confirmation_and_refuses_false():
    s = load_settings(_cfg(hq={"public_origin": ORIGIN, "deployment": "selfhosted"}))
    assert s.selfhosted and s.require_confirmation and s.raw_errors == ()
    cfg = _cfg(hq={"public_origin": ORIGIN, "deployment": "selfhosted", "require_confirmation": False})
    s = load_settings(cfg)
    assert s.require_confirmation is True
    assert codes(config_findings(s, cfg, {}), "error") == {"require_confirmation_off"}


def test_byo_s1_selfhosted_basic_configured_warns_with_byo_wording():
    cfg = _cfg(hq={"public_origin": ORIGIN, "deployment": "selfhosted"},
               dashboard={"public_url": "https://ai.test", "basic_auth": {"username": "op"}})
    f = config_findings(load_settings(cfg), cfg, {})
    assert codes(f, "warn") == {"basic_provider_present"} and not has_errors(f)
    assert "BYO-S1" in f[0].message and "agentbox" not in f[0].message


def test_byo_7_and_s2_basic_on_public_bind(monkeypatch):
    from hermes_hq_connector import config
    selfhosted = Settings(public_origin=ORIGIN, deployment="selfhosted")
    monkeypatch.setattr(config, "in_container", lambda: False)
    r = runtime_findings(selfhosted, auth_required=True, bound_host="0.0.0.0", provider_names=["basic", "hq-device"])
    assert codes(r, "error") == {"basic_on_public_bind"} and codes(r, "warn") == {"basic_provider_present"}
    assert runtime_findings(selfhosted, auth_required=True, bound_host="127.0.0.1", provider_names=["basic"]) \
        and not has_errors(runtime_findings(selfhosted, auth_required=True, bound_host="127.0.0.1",
                                            provider_names=["basic"]))
    monkeypatch.setattr(config, "in_container", lambda: True)
    r = runtime_findings(selfhosted, auth_required=True, bound_host="0.0.0.0", provider_names=["basic"])
    assert not has_errors(r) and "BYO-S2" in next(f.message for f in r if f.code == "basic_on_public_bind")


# BYO-1: start-up/doctor version range.
def test_hermes_version_range(monkeypatch):
    import hermes_cli.plugins_manifest as pm
    cfg = _cfg()
    for version, bad in (("0.23.4", False), ("0.23.9", False), ("0.24.0", True), ("0.23.3", True), ("0.23.2", True), ("0.23.1", True), ("0.23.0", True)):
        monkeypatch.setattr(pm, "running_hermes_version", lambda v=version: v)
        assert ("hermes_version" in codes(config_findings(load_settings(cfg), cfg, {}), "error")) is bad


# BYO-8: gate_off is an error; BYO-7: basic on a public bind.
def test_runtime_findings():
    dog = Settings(public_origin=ORIGIN)
    managed = Settings(public_origin=ORIGIN, deployment="managed")
    assert codes(runtime_findings(dog, auth_required=False, bound_host="127.0.0.1", provider_names=[]),
                 "error") == {"gate_off"}
    assert runtime_findings(dog, auth_required=True, bound_host="0.0.0.0", provider_names=["hq-device"]) == []
    r = runtime_findings(dog, auth_required=True, bound_host="0.0.0.0", provider_names=["basic", "hq-device"])
    assert codes(r, "warn") == {"basic_provider_present", "basic_on_public_bind"} and not has_errors(r)
    r = runtime_findings(managed, auth_required=True, bound_host="0.0.0.0", provider_names=["basic"])
    assert codes(r, "error") == {"basic_provider_present", "basic_on_public_bind"}
    r = runtime_findings(dog, auth_required=True, bound_host="172.31.250.2", provider_names=["basic"])
    assert "basic_on_public_bind" not in codes(r)
    assert runtime_findings(dog, auth_required=None, bound_host=None, provider_names=[]) == []


def test_unparseable_config_is_an_error(hermes_home):
    write_config(hermes_home, "hq: [unclosed\n")
    from hermes_hq_connector.config import root_config
    cfg = root_config()
    assert "config_unreadable" in codes(config_findings(load_settings(cfg), cfg, {}), "error")


def test_profile_home_maps_to_root(tmp_path, monkeypatch):
    root = tmp_path / "root"
    write_config(root, "x: 1\n")
    (root / "profiles" / "linus").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(root / "profiles" / "linus"))
    from hermes_hq_connector.store import data_dir
    assert data_dir() == root / "hq"
