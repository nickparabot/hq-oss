"""Mint (or rotate) the A1 test token for hq-dev. Run INSIDE the hermes-dev container:

    docker compose exec -u hermes hermes-dev /opt/hermes/.venv/bin/python \
        /opt/data/plugins/hq-a1-devtoken/mint.py [--ttl-hours 24] [--rotate] [--qr]

* First run creates a P-256 key in $HERMES_HOME/hq-a1/ (0600, in the named volume only).
* --rotate makes a new key: every earlier token stops working (restart hermes-dev after it,
  so the provider reloads the public key).
* Prints the token (or a terminal QR of it with --qr) to THIS terminal only. Never paste it
  into Kanban, Basecamp, chat or a PR. Scan the QR with the phone camera, copy, paste into
  HQ > Diagnostics > "A1 test token".
"""

from __future__ import annotations

import argparse
import os
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


def main() -> int:
    import jwt
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    from __init__ import ALLOWED_ORIGIN, EXPECTED_HEADER, MAX_LIFETIME_S, SUB_PREFIX, key_dir  # type: ignore

    ap = argparse.ArgumentParser()
    ap.add_argument("--ttl-hours", type=float, default=24)
    ap.add_argument("--rotate", action="store_true")
    ap.add_argument("--qr", action="store_true")
    ap.add_argument("--out", help="write the token to this file (0600) instead of stdout")
    ap.add_argument("--init-only", action="store_true", help="create the key if missing; mint nothing")
    args = ap.parse_args()

    ttl = int(args.ttl_hours * 3600)
    if not 60 <= ttl <= MAX_LIFETIME_S:
        print(f"--ttl-hours must give 60 s .. {MAX_LIFETIME_S // 3600} h", file=sys.stderr)
        return 2

    d = key_dir()
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    priv_p, pub_p, kid_p = d / "devtoken.key.pem", d / "devtoken.pub.pem", d / "devtoken.kid"
    if args.rotate or not priv_p.is_file():
        key = ec.generate_private_key(ec.SECP256R1())
        old = os.umask(0o077)
        try:
            priv_p.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            pub_p.write_bytes(key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
            kid_p.write_text(secrets.token_hex(8))
        finally:
            os.umask(old)
        print("new key created: restart hermes-dev so the provider loads it, then use the token below", file=sys.stderr)
    if args.init_only:
        print(f"key ready in {d} (kid {kid_p.read_text().strip()}); no token minted", file=sys.stderr)
        return 0
    key = serialization.load_pem_private_key(priv_p.read_bytes(), password=None)

    now = int(time.time())
    claims = {"sub": SUB_PREFIX + secrets.token_hex(4), "aud": ALLOWED_ORIGIN, "iat": now, "exp": now + ttl,
              "kid": kid_p.read_text().strip(), "jti": secrets.token_urlsafe(12)}
    token = jwt.encode(claims, key, algorithm="ES256", headers={"typ": EXPECTED_HEADER["typ"]})
    # PyJWT orders header members alg, typ -> exactly {"alg":"ES256","typ":"hq-device+jwt"}.
    import base64

    raw_hdr = base64.urlsafe_b64decode(token.split(".")[0] + "==")
    if raw_hdr != b'{"alg":"ES256","typ":"hq-device+jwt"}':  # the edge regexp matches these exact bytes
        print(f"unexpected JWS header {raw_hdr!r}", file=sys.stderr)
        return 1

    exp_txt = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(claims["exp"]))
    if args.out:
        old = os.umask(0o077)
        try:
            Path(args.out).write_text(token)
        finally:
            os.umask(old)
        print(f"token written to {args.out} (expires {exp_txt})", file=sys.stderr)
        return 0
    if args.qr:
        import qrcode

        qr = qrcode.QRCode(border=2)
        qr.add_data(token)
        qr.make(fit=True)
        qr.print_ascii(invert=True)
    else:
        print(token)
    print(f"expires {exp_txt}. Do not paste this anywhere except the HQ app.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
