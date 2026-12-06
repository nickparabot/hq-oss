"""Read-only contract check of the real Composio client against the TEST project (E3 card: "a live
call to Composio is allowed only for a read-only contract test against the TEST project").

Skipped unless HQC_LIVE_CONTRACT=1 and COMPOSIO_API_KEY are set, so bin/ci never touches the
network. Run by hand:

  set -a; . /home/user/.config/composio/hq-connect-test.env; set +a
  HQC_LIVE_CONTRACT=1 broker/bin/test -v tests/test_composio_live.py

Only calls that change nothing: a bogus `complete_auth` (Composio answers 404 before any state
exists) and a filtered list. The key is never printed: only its name and length.
"""

from __future__ import annotations

import os

import pytest

from hq_broker.composio import ComposioHttpError
from hq_broker.composio_http import HttpComposio
from hq_broker.secretfile import Secret

pytestmark = pytest.mark.skipif(
    os.environ.get("HQC_LIVE_CONTRACT") != "1" or not os.environ.get("COMPOSIO_API_KEY"),
    reason="live Composio contract check is opt-in (HQC_LIVE_CONTRACT=1 + COMPOSIO_API_KEY)")

FAKE_UID = "t_" + "0" * 39 + "e"  # opaque, belongs to nobody


@pytest.fixture(scope="module")
def live() -> HttpComposio:
    key = os.environ["COMPOSIO_API_KEY"].encode()
    print(f"COMPOSIO_API_KEY length {len(key)}")
    return HttpComposio(Secret("composio_api_key", key))


def test_complete_auth_with_a_bogus_session_uri_is_404(live):
    with pytest.raises(ComposioHttpError) as exc:
        live.complete_auth(FAKE_UID, "https://backend.composio.dev/api/v3.1/bogus-session-uri")
    assert exc.value.status == 404, str(exc.value)


def test_filtered_list_for_an_unknown_user_finds_nothing(live):
    assert live.find_account(FAKE_UID, "ca_doesnotexist000") is None
