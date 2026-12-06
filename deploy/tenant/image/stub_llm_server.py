#!/usr/bin/env python3
"""Stub model server for a tenant that has no model key yet (deploy/tenant compose `stub-llm`).

Serves the connector's test stub (connector/tests/stub_llm.py: an OpenAI Chat Completions
lookalike with canned streamed replies; no model, no key) on 0.0.0.0:8080 inside the tenant's own
compose network. Nothing is published on the host. Switch the tenant to a real model with
HQ_TENANT_MODEL_MODE=openrouter and stop this service.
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
