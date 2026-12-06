"""Fixed protocol values for hq-connector (Security B.2.3, addendum-1 SA-3/SA-4/SA-6)."""
from __future__ import annotations

import base64
import json

CONNECTOR_NAME = "hq-connector"
CONNECTOR_VERSION = "0.1.0"
PLUGIN_NAME = "hq"  # plugin dir, plugin.yaml name and dashboard mount (/api/plugins/hq/)
PROVIDER_NAME = "hq-device"
HERMES_RANGE = ">=0.23.4,<0.24"

DEVICE_TYP = "hq-device+jwt"
PAIR_TYP = "hq-pair+jwt"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _header_segment(typ: str) -> str:
    # SA-4: the protected header is EXACTLY this JSON, byte for byte (compact, alg first).
    # The edge allowlist regexp matches the base64url of these bytes.
    return _b64url(json.dumps({"alg": "ES256", "typ": typ}, separators=(",", ":")).encode())


DEVICE_HEADER_B64 = _header_segment(DEVICE_TYP)
PAIR_HEADER_B64 = _header_segment(PAIR_TYP)

# HQ D11 C-V2: Visa sign-in pairing (docs/protocol/pairing.md section 10). Same header discipline.
VISA_PAIR_TYP = "hq-visa-pair+jwt"
VISA_PAIR_HEADER_B64 = _header_segment(VISA_PAIR_TYP)

# Token lifetime and clock skew (SA-4, SR-5).
MAX_TOKEN_LIFETIME_S = 60
CLOCK_SKEW_S = 30
JTI_RETENTION_MIN_S = 120

# Edge allowlist limits on the JWS segments (00-hq-allowlist.caddy).
PAYLOAD_SEGMENT_MIN = 16
PAYLOAD_SEGMENT_MAX = 1000
SIGNATURE_SEGMENT_LEN = 86  # 64-byte raw r||s
# hq-visa-pair+jwt (register stage) carries two JWKs, the name, nonce and ath: <= ~1790 chars
# with a 64-character name of astral code points sent as \u-escaped surrogate pairs. Its edge
# matcher uses the same cap.
VISA_PAIR_PAYLOAD_SEGMENT_MAX = 2000

# Pairing (SR-2, SA-3).
PAIRING_TTL_S = 300  # <= 5 min
PAIRING_SECRET_BYTES = 32  # 256 bits in the QR (>= 128 required)
SHORT_CODE_CHARS = 10  # Crockford base32, 50 bits (>= 40 required with the 5-failure cap)
PAIRING_ID_CHARS = 8  # Crockford base32; an identifier, not a secret
PAIR_MAX_FAILURES = 5
CONFIRM_WINDOW_S = 300  # a redeemed device must be confirmed within this window

# Rate limits (SA-6a).
REDEEM_ATTEMPTS_PER_MIN = 10  # per pairing_id
REDEEM_GLOBAL_PER_MIN = 60  # process-wide
WS_TICKETS_PER_MIN_PER_DEVICE = 30

# Routes (addendum-1 section 1.1 rows 1-3; admin routes are never allowlisted at the edge).
API_PREFIX = f"/api/plugins/{PLUGIN_NAME}"
PAIR_REDEEM_PATH = f"{API_PREFIX}/pair/redeem"
PAIR_VISA_PATH = f"{API_PREFIX}/pair/visa"
PAIR_VISA_CHALLENGE_PATH = f"{API_PREFIX}/pair/visa/challenge"

# Visa pairing windows and limits (spec v1.1 AC-91/AC-93, SR-38/SR-41/SR-42).
VISA_CHALLENGE_TTL_S = 300  # SR-38: single use, <= 5 min
VISA_CHALLENGE_BYTES = 32
VISA_OPEN_CHALLENGES_MAX = 200  # outstanding (unexpired, unused) challenges per tenant
OPS_CONFIRM_WINDOW_S = 1800  # break-glass CLI pairing and app/connector version skew; no longer on the self-serve first-owner path (PO-1 auto-adopts; 30 min)
OWNER_APPROVAL_WINDOW_S = 600  # staff/viewer/next owner phone: owner device approves, 10 min
VISA_PENDING_MAX = 3  # SR-42: at most 3 pending Visa requests per tenant
# AC-104: owner recovery by the Visa account (fresh MFA + org role) waits this long, so a stolen
# Visa session alone cannot take a business over without the real owner noticing (ops is told at
# T0 and T+recovery). Restarting the clock is always possible, so the delay can only grow.
RECOVERY_DELAY_S = 72 * 3600
VISA_CHALLENGES_PER_MIN = 60  # process-wide
VISA_REDEEM_GLOBAL_PER_MIN = 60  # process-wide, as /pair/redeem
VISA_REDEEM_PER_SUB_PER_MIN = 10  # per Visa sub, as /pair/redeem per pairing
OWNER_CONFIRMS_PER_10_MIN = 30  # per approving device

USER_ID_PREFIX = f"{PROVIDER_NAME}:"
# D9 (spec Part C, C.3): the one owner per backend until D11. devices.owner_id, never Device.user_id
# (which names one device), scopes every projects route (HQ-RS-7).
HQ_OWNER_OPERATOR = "owner:operator"
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

# ---- M1 agent media (security/deliverables/2026-11-hq-media-delivery.md, R-MEDIA-1) ----------
# Every value below is a security control from Anton's design (SR-M-10, SR-M-11, section 2.5). The
# edge allowlist v1.4 (section 2e) mirrors MEDIA_ID_RE and the session-id shape: change them in the
# same review.
MIB = 1024 * 1024
MEDIA_ID_PREFIX = "med_"
MEDIA_ID_RE_SRC = r"^med_[A-Za-z0-9_-]{22}$"
MEDIA_SESSION_ID_RE_SRC = r"^[A-Za-z0-9_-]{1,128}$"
MEDIA_PROFILE_RE_SRC = r"^[a-z0-9][a-z0-9_-]{0,63}$"
MEDIA_ID_TTL_S = 24 * 3600
MEDIA_MAX_LIVE_IDS_PER_DEVICE = 2000
MEDIA_CHUNK_BYTES = 8 * MIB  # most bytes in one content response (section 2.2)
MEDIA_REVOKE_CHECK_BYTES = 1 * MIB  # an in-flight response re-checks the device this often (SR-M-12)
MEDIA_SNIFF_BYTES = 4096
MEDIA_CAPS = {  # SR-M-10, bytes per kind ("file" splits into OOXML and text)
    "image": 25 * MIB, "video": 200 * MIB, "audio": 50 * MIB, "pdf": 50 * MIB,
    "file_ooxml": 25 * MIB, "file_text": 2 * MIB,
}
MEDIA_MANIFEST_PAGE_ITEMS = 200
MEDIA_MANIFEST_MAX_BYTES = 256 * 1024
MEDIA_MANIFEST_SCAN_MESSAGES = 5000
MEDIA_MANIFEST_BUDGET_S = 2.0
MEDIA_MANIFEST_PER_MIN = 30
MEDIA_CONTENT_PER_MIN = 120
MEDIA_BYTES_PER_WINDOW = 1024 * MIB
MEDIA_BYTES_WINDOW_S = 600.0
MEDIA_CONCURRENT_PER_DEVICE = 4
MEDIA_CONCURRENT_PER_PROCESS = 16

# capabilities.features.media and app_contract.json "connector_features" (SR-M-16). The app shows
# inline media only when this is present. Literal values, so the stdlib contract tool can read it.
MEDIA_FEATURE = {
    "version": 1,
    "chunk_bytes": MEDIA_CHUNK_BYTES,
    "id_ttl_s": MEDIA_ID_TTL_S,
    "caps": dict(MEDIA_CAPS),
    "kinds": ["image", "video", "audio", "pdf", "file"],
    "thumbnails": False,
}


# ---- D9 projects (spec 2026-11-hq-v2-chats-spec.md Part C; HQ-RS-7, HQ-RS-13, HQ-RS-14) ------------
# PROJECT_ID_RE_SRC is mirrored by the edge allowlist rows (C.7, AC-P11): change both in one review.
PROJECT_ID_PREFIX = "prj_"
PROJECT_ID_RE_SRC = r"^prj_[A-Za-z0-9_-]{22}$"
PROJECT_CLIENT_REF_RE_SRC = r"^[A-Za-z0-9_-]{16,64}$"
PROJECT_NAME_MAX = 40
PROJECT_COLORS = ("slate", "blue", "teal", "green", "amber", "orange", "rose", "violet")
PROJECTS_MAX_ACTIVE = 30
PROJECTS_MAX_TOTAL = 100
PROJECT_MEMBERS_MAX = 2000
PROJECT_CLIENT_REF_TTL_S = 24 * 3600
PROJECT_CHATS_DEFAULT = 50
PROJECT_CHATS_MAX = 200
PROJECT_CURSOR_MAX = 256
PROJECT_WRITES_PER_WINDOW = 60
PROJECT_WRITES_WINDOW_S = 600.0
PROJECTS_FEATURE = {"version": 1, "folders": True}  # capabilities.features.projects (D9b: linked folders)
