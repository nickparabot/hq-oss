"""Container HEALTHCHECK: `python -m hq_relay.healthcheck`. Exit 0 iff /v1/health says ok.

Talks to the relay inside its own container over loopback. The health route carries no data
(contract §2), so nothing is printed on success and failures print a reason only.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request


def main() -> int:
    port = os.environ.get("HQ_RELAY_PORT", "8787")
    url = f"http://127.0.0.1:{port}/v1/health"
    try:
        with urllib.request.urlopen(url, timeout=3) as resp:  # noqa: S310 (fixed loopback URL)
            ok = resp.status == 200 and json.loads(resp.read(256)) == {"ok": True}
    except (OSError, ValueError) as exc:
        print(f"unhealthy: {type(exc).__name__}", file=sys.stderr)
        return 1
    if not ok:
        print("unhealthy: unexpected health response", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
