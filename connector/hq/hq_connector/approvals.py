"""Owner-device approval of a new device (HQ D11 C-V2, SR-41; docs/protocol/pairing.md 10.5).

An active owner device approves (or denies) a pending Visa device with its **approval key**: the
Class 3 BiometricPrompt-gated P-256 key that every Visa-paired phone registers next to its
transport key. The connector verifies the signature itself; the UI gate alone is not the control.

What is signed (the app's ``signWithBiometric`` runs SHA256withECDSA over the bytes it is given,
so the signature is ES256 over this 32-byte digest, raw ``r || s``, base64url)::

    SHA-256(UTF-8("hq-device-approval:v1\\n" origin "\\n" approver_device_id "\\n" device_id "\\n"
                  jkt "\\n" visa_sub "\\n" role "\\n" challenge "\\n" decision))

``jkt`` is the RFC 7638 thumbprint of the new device's transport key, ``visa_sub``/``role`` come
from the connector-verified Visa tokens of the requester, ``challenge`` is the single-use value
the connector minted for this request, ``decision`` is ``approve`` or ``deny``. Every value is the
connector's own record; the requester's QR only carries the device id and the thumbprint.
"""
from __future__ import annotations

import hashlib

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from .jws import DeviceKey, JwsError, b64url_decode

APPROVAL_DOMAIN = "hq-device-approval:v1"
DECISIONS = ("approve", "deny")


def approval_message(*, origin: str, approver_device_id: str, device_id: str, jkt: str, visa_sub: str,
                     role: str, challenge: str, decision: str) -> bytes:
    if decision not in DECISIONS:
        raise ValueError("decision must be approve or deny")
    parts = [APPROVAL_DOMAIN, origin, approver_device_id, device_id, jkt, visa_sub, role, challenge, decision]
    if any("\n" in p for p in parts):
        raise ValueError("approval fields must not contain newlines")
    return hashlib.sha256("\n".join(parts).encode("utf-8")).digest()


def verify_approval(key: DeviceKey, message: bytes, signature_b64: object) -> bool:
    """ES256 over ``message`` with the approver's approval key (raw 64-byte r||s, base64url)."""
    if not isinstance(signature_b64, str) or len(signature_b64) != 86:
        return False
    try:
        raw = b64url_decode(signature_b64)
    except JwsError:
        return False
    if len(raw) != 64:
        return False
    r, s = int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")
    if r == 0 or s == 0:
        return False
    try:
        key.public_key.verify(encode_dss_signature(r, s), message, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        return False
    return True
