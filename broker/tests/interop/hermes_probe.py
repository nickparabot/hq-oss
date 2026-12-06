"""Runs INSIDE the pinned Hermes v0.22.5 container (bin/hermes-interop, AC-8). Not a pytest file.

HERMES_HOME points at one profile home holding the spike §1.3 config (`mcp_servers.hq-connect`,
`trust: full`, bearer from the profile .env). The probe uses Hermes's own code paths:

1. `discover_mcp_tools()`: connect, list and register exactly as a Hermes session does, applying
   `tools.include`; then the names Hermes registered for the server and their trust metadata.
2. `registry.dispatch()` of one registered read tool (the same call path an agent turn uses).
3. Three held writes in a row through the registry, then the per-server breaker state (AC-46).
4. A raw `tools/call` of a tool Hermes did NOT register, with the `mcp` client Hermes ships, to
   show the broker itself refuses it ("not available to this agent").

Prints one JSON document on the last line of stdout.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys

SERVER = "hq-connect"


def main() -> int:
    sys.path.insert(0, "/opt/hermes")
    os.chdir("/opt/hermes")
    out: dict = {"hermes_home": os.environ.get("HERMES_HOME")}
    try:
        from importlib.metadata import version
        out["mcp_sdk"] = version("mcp")
    except Exception as exc:  # noqa: BLE001
        out["mcp_sdk"] = f"? {exc}"

    from tools.mcp_tool_discovery import discover_mcp_tools
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    from tools.registry import registry

    discover_mcp_tools()
    prefix = mcp_prefixed_tool_name(SERVER, "")
    names = sorted(n for n in registry.get_all_tool_names() if n.startswith(prefix))
    out["registered"] = [n[len(prefix):] for n in names]
    out["descriptions_ok"] = all((registry.get_schema(n) or {}).get("description") for n in names)

    try:
        from tools import mcp_tool as core
        out["trust"] = {str(k): str(v) for k, v in core._server_trust_levels.items()}
    except Exception as exc:  # noqa: BLE001
        out["trust"] = f"? {exc}"

    calls = json.loads(os.environ.get("PROBE_CALLS", "[]"))
    results = []
    for tool, args in calls:
        name = mcp_prefixed_tool_name(SERVER, tool)
        res = registry.dispatch(name, args)
        if isinstance(res, str):
            try:
                res = json.loads(res)
            except ValueError:
                pass
        text = res.get("result", res.get("error")) if isinstance(res, dict) else res
        results.append({"tool": tool, "result": text if isinstance(text, str) else json.dumps(text),
                        "error": isinstance(res, dict) and "error" in res})
    out["dispatch"] = results

    try:
        from tools import mcp_tool as core
        errs = getattr(core, "_server_error_counts", None)
        out["breaker_counts"] = {str(k): v for k, v in (errs or {}).items()}
    except Exception as exc:  # noqa: BLE001
        out["breaker_counts"] = f"? {exc}"

    unlisted = os.environ.get("PROBE_UNLISTED")
    if unlisted:
        out["unlisted"] = asyncio.run(raw_call(unlisted))
    print(json.dumps(out))
    return 0


async def raw_call(tool: str) -> dict:
    """The `mcp` client Hermes ships, straight at the broker (no Hermes filter in the way)."""
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client
    from mcp.shared._httpx_utils import create_mcp_http_client

    url, token = os.environ["PROBE_URL"], os.environ.get("HQ_CONNECT_TOKEN")
    if not token:  # the profile .env is the only place the bearer lives (AC-7 shape)
        with open(os.path.join(os.environ["HERMES_HOME"], ".env"), encoding="utf-8") as fh:
            token = next(ln.split("=", 1)[1].strip() for ln in fh if ln.startswith("HQ_CONNECT_TOKEN="))
    async with create_mcp_http_client(headers={"Authorization": f"Bearer {token}"}) as http:
        async with streamable_http_client(url, http_client=http) as streams:
            read, write = streams[0], streams[1]
            async with ClientSession(read, write) as session:
                await session.initialize()
                listed = await session.list_tools()
                res = await session.call_tool(tool, {})
                text = "".join(getattr(c, "text", "") for c in res.content)
                is_error = getattr(res, "is_error", getattr(res, "isError", None))
                return {"listed": sorted(t.name for t in listed.tools), "is_error": bool(is_error),
                        "text": text}


if __name__ == "__main__":
    raise SystemExit(main())
