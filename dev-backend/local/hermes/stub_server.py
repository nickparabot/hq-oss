#!/usr/bin/env python3
"""Canned-reply model for the personal dev backend (compose service `stub-llm`).

Serves the connector's test stub (connector/tests/stub_llm.py, an OpenAI Chat Completions lookalike:
no model, no key) on :8080 inside the compose network. Nothing is published on the host. Message
prefixes script a turn: `slow ...`, `tool ...`, `approve <tag>` (triggers an approval sheet),
`ask <tag>` (triggers a clarify sheet); anything else echoes. See stub_llm.py's docstring.
"""
import os
import sys
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stub_llm  # noqa: E402  (copied from connector/tests/stub_llm.py at image build time)


def main() -> None:
    stub = stub_llm.StubLLM()
    port = int(os.environ.get("STUB_LLM_PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), stub_llm._handler(stub))
    print(f"stub-llm listening on :{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
