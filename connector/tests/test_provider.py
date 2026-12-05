from __future__ import annotations

import time

import pytest
from conftest import audit_text
from hqclient import DeviceClient

from hermes_cli.dashboard_auth.base import (
    ProviderError, RefreshExpiredError, Session, assert_protocol_compliance)
from hermes_hq_connector.provider import HqDeviceProvider
from hermes_hq_connector.store import Store

ORIGIN = "https://hq.test"


def test_protocol_compliance_and_flags():
    assert_protocol_compliance(HqDeviceProvider)
    assert HqDeviceProvider.name == "hq-device"
    assert HqDeviceProvider.supports_password is False  # SA-3
    assert HqDeviceProvider.supports_token is True
    assert HqDeviceProvider.supports_session is True
    assert HqDeviceProvider.interactive_login is False  # A-2: no browser sign-in, no dead button


def test_provider_is_not_an_interactive_login(provider):
    """A-2: every login surface is built from ``list_interactive_providers()``, which keeps only
    providers whose ``interactive_login`` is truthy. hq-device must be filtered out of it — no dead
    "Sign in with HQ device" button on /login, nothing advertised by /api/auth/providers — while
    staying a *session* provider, so its device tokens still verify."""
    from hermes_cli.dashboard_auth.registry import (
        list_interactive_providers, list_session_providers, register_global_provider,
        restore_registration, snapshot_registration)

    name = HqDeviceProvider.name
    previous = snapshot_registration(name)
    register_global_provider(provider)
    try:
        assert name not in [p.name for p in list_interactive_providers()]
        assert name in [p.name for p in list_session_providers()]
    finally:
        assert restore_registration(name, provider, previous) is True


def test_valid_token_yields_device_session(provider, client, paired):
    token = client.device_token()
    sess = provider.verify_session(access_token=token)
    assert isinstance(sess, Session)
    assert sess.user_id == f"hq-device:{paired.id}"
    assert sess.provider == "hq-device"
    assert sess.display_name == "Kuda S26"
    assert sess.refresh_token == ""
    assert sess.expires_at > time.time()


def test_password_login_is_impossible(provider):
    with pytest.raises(NotImplementedError):
        provider.complete_password_login(username="pair:X", password="y")


def test_refresh_and_browser_login_refused(provider):
    with pytest.raises(RefreshExpiredError):
        provider.refresh_session(refresh_token="anything")
    with pytest.raises(ProviderError):
        provider.start_login(redirect_uri="https://ai.test/auth/callback")
    assert provider.revoke_session(refresh_token="x") is None


def test_foreign_tokens_fall_through_silently(provider, hermes_home):
    for token in ("", "opaque-basic-token", "a.b.c", "eyJhbGciOiJIUzI1NiJ9.e30.x"):
        assert provider.verify_session(access_token=token) is None
    assert audit_text(hermes_home) == ""  # not ours: no audit noise


def test_jti_replay_is_rejected(provider, client, paired):
    token = client.device_token()
    assert provider.verify_session(access_token=token) is not None
    assert provider.verify_session(access_token=token) is None


def test_jti_cache_is_shared_across_store_instances(provider, settings, client, paired, runtime_state):
    """A second worker/process with its own Store sees the same replay cache (SQLite)."""
    other = HqDeviceProvider(settings, Store(), runtime_probe=lambda: dict(runtime_state), start_watcher=False)
    token = client.device_token()
    assert provider.verify_session(access_token=token) is not None
    assert other.verify_session(access_token=token) is None


def test_same_jti_from_another_device_is_independent(provider, store, client, paired):
    second = DeviceClient(ORIGIN)
    from hermes_hq_connector.jws import device_key_from_jwk
    new = store.create_pairing(require_confirm=False)
    dev2, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(second.jwk),
                           reported_name="2", mac_ok=lambda s, c: True)
    second.device_id = dev2.id
    jti = "J" * 22
    assert provider.verify_session(access_token=client.device_token(jti=jti)) is not None
    assert provider.verify_session(access_token=second.device_token(jti=jti)) is not None


@pytest.mark.parametrize("kwargs,reason", [
    ({"aud": "https://ai.test"}, "bad_aud"),
    ({"lifetime": 61}, "lifetime"),
    ({"lifetime": 0}, "lifetime"),
    ({"now_offset": 40}, "iat_in_future"),
    ({"now_offset": -100}, "expired"),
    ({"jti": "short"}, "bad_jti"),
    ({"sub": "../etc"}, "bad_sub"),
    ({"sub": "d_unknown"}, "unknown_device"),
])
def test_claim_checks(provider, client, paired, hermes_home, kwargs, reason):
    kwargs = dict(kwargs)
    if "now_offset" in kwargs:
        kwargs["now"] = int(time.time()) + kwargs.pop("now_offset")
    assert provider.verify_session(access_token=client.device_token(**kwargs)) is None
    assert f'"reason":"{reason}"' in audit_text(hermes_home)


def test_lifetime_boundaries_and_skew(provider, client, paired):
    now = int(time.time())
    assert provider.verify_session(access_token=client.device_token(lifetime=60)) is not None
    assert provider.verify_session(access_token=client.device_token(now=now + 25)) is not None  # fast phone clock
    assert provider.verify_session(access_token=client.device_token(now=now - 85)) is not None  # exp 25 s ago


def test_alg_pinned_even_if_signed_by_attacker_key(provider, client, paired):
    attacker = DeviceClient(ORIGIN)
    assert provider.verify_session(access_token=client.device_token(key=attacker.key)) is None


def test_revoked_and_pending_devices_rejected(provider, store, client, paired, hermes_home):
    store.revoke_device(paired.id, by="test")
    assert provider.verify_session(access_token=client.device_token()) is None
    assert '"reason":"device_revoked"' in audit_text(hermes_home)

    pending_client = DeviceClient(ORIGIN)
    from hermes_hq_connector.jws import device_key_from_jwk
    new = store.create_pairing(require_confirm=True)
    dev, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(pending_client.jwk),
                          reported_name="p", mac_ok=lambda s, c: True)
    pending_client.device_id = dev.id
    assert dev.status == "pending"
    assert provider.verify_session(access_token=pending_client.device_token()) is None
    store.confirm_device(dev.id, approve=True, by="test")
    assert provider.verify_session(access_token=pending_client.device_token()) is not None


def test_forged_token_cannot_burn_a_legitimate_jti(provider, client, paired):
    attacker = DeviceClient(ORIGIN)
    jti = "L" * 22
    assert provider.verify_session(access_token=client.device_token(jti=jti, key=attacker.key)) is None
    assert provider.verify_session(access_token=client.device_token(jti=jti)) is not None


def test_self_check_failure_disables_provider(provider, client, paired, runtime_state, hermes_home):
    runtime_state["auth_required"] = False  # loopback bind without public_url: gate off
    provider.runtime_findings(force=True)
    assert provider.verify_session(access_token=client.device_token()) is None
    assert '"reason":"self_check_failed"' in audit_text(hermes_home)


def test_managed_refuses_when_basic_registered(settings, store, client, paired, hermes_home):
    from dataclasses import replace
    managed = replace(settings, deployment="managed")
    p = HqDeviceProvider(managed, store, start_watcher=False,
                         runtime_probe=lambda: {"auth_required": True, "providers": ["basic", "hq-device"]})
    assert p.verify_session(access_token=client.device_token()) is None
    dog = HqDeviceProvider(settings, store, start_watcher=False,
                           runtime_probe=lambda: {"auth_required": True, "providers": ["basic", "hq-device"]})
    assert dog.verify_session(access_token=client.device_token()) is not None  # warn only on agentbox


def test_store_outage_is_a_provider_error(settings, client, paired, runtime_state, tmp_path):
    broken = Store(tmp_path / "missing-parent" / "x" / "hq.db")
    broken._init = lambda: (_ for _ in ()).throw(OSError("disk gone"))  # type: ignore[method-assign]
    p = HqDeviceProvider(settings, broken, runtime_probe=lambda: dict(runtime_state), start_watcher=False)
    with pytest.raises(ProviderError):
        p.verify_session(access_token=client.device_token())


def test_audit_never_contains_token_material(provider, client, paired, hermes_home):
    tokens = [client.device_token(), client.device_token(aud="https://evil.test")]
    for t in tokens:
        provider.verify_session(access_token=t)
    text = audit_text(hermes_home)
    for t in tokens:
        for segment in t.split("."):
            assert segment not in text


def test_last_seen_updated(provider, store, client, paired):
    assert store.get_device(paired.id).last_seen is None
    provider.verify_session(access_token=client.device_token())
    assert store.get_device(paired.id).last_seen is not None
