"""A loopback OpenAI Chat Completions stub for the chat e2e test (no real model, no key).

Behaviour is keyed on the last user message, so the app harness can script a turn by what it
types:

  ``slow ...``   stream ~40 chunks, 0.25 s apart (long enough to steer and to stop)
  ``tool ...``   first call: one read-only ``skills_list`` tool call, then (next call) a short streamed answer
  ``approve <tag>``  first call: a ``terminal`` call running ``rm -rf hq-e2e-scratch-<tag>`` (a recursive
                 delete of a path that does not exist: harmless, but the approval gate asks), then text
  ``ask <tag>``  first call: a ``clarify`` call (one question, choices staging / prod), then text
  anything else  a short streamed answer ``stub reply #<n>: <echo>``

After a tool call the answer ends with `` | tool: <first 160 chars of the tool result>``, so a
harness can tell from the transcript whether the tool ran or was refused.

Requests without ``tools`` are auxiliary (title generation, summaries) and get ``Stub chat``.
Every request body is recorded; ``GET /_requests`` returns them (the harness checks that a
steer reached the model). Never bound beyond 127.0.0.1.
"""
from __future__ import annotations

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_ID = "stub-model"
TITLE = "Stub chat"


def _text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return ""


class StubLLM:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.lock = threading.Lock()
        self.replies = 0
        self._server: ThreadingHTTPServer | None = None

    @property
    def base_url(self) -> str:
        assert self._server
        return f"http://127.0.0.1:{self._server.server_address[1]}/v1"

    def __enter__(self) -> "StubLLM":
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(self))
        self._server.daemon_threads = True
        threading.Thread(target=self._server.serve_forever, daemon=True, name="stub-llm").start()
        return self

    def __exit__(self, *exc) -> None:
        if self._server:
            self._server.shutdown()
            self._server.server_close()

    # ── scripting ───────────────────────────────────────────────────────────

    def plan(self, body: dict) -> tuple[str, list[str], float, dict | None]:
        """-> (kind, chunks, delay, tool_call)."""
        msgs = body.get("messages") or []
        if not body.get("tools"):
            return "aux", [TITLE], 0.0, None
        last_user = next((m for m in reversed(msgs) if m.get("role") == "user"), {})
        # The gateway may append system notes after a blank line; the scripted prompt is line 1.
        text = _text_of(last_user.get("content")).strip().split("\n", 1)[0].strip()
        after_tool = bool(msgs) and msgs[-1].get("role") == "tool"
        with self.lock:
            self.replies += 1
            n = self.replies
        if text.startswith("tool") and not after_tool:
            call = {"id": f"call_{n}", "type": "function",
                    "function": {"name": "skills_list", "arguments": "{}"}}
            return "tool", [], 0.0, call
        if text.startswith("approve ") and not after_tool:
            tag = re.sub(r"[^a-z0-9-]", "", text[len("approve "):].lower())[:40] or "x"
            args = {"command": f"rm -rf hq-e2e-scratch-{tag}"}
            call = {"id": f"call_{n}", "type": "function",
                    "function": {"name": "terminal", "arguments": json.dumps(args)}}
            return "tool", [], 0.0, call
        if text.startswith("ask ") and not after_tool:
            args = {"questions": [{"question": f"Which environment for {text[4:40]}?", "choices": ["staging", "prod"]}]}
            call = {"id": f"call_{n}", "type": "function",
                    "function": {"name": "clarify", "arguments": json.dumps(args)}}
            return "tool", [], 0.0, call
        if after_tool:
            result = _text_of(msgs[-1].get("content")).replace("\n", " ")[:160]
            return "text", [f"stub reply #{n}: ", text[:60], f" | tool: {result}"], 0.0, None
        if text.startswith("slow"):
            return "text", [f"tick {i} " for i in range(40)], 0.25, None
        return "text", [f"stub reply #{n}: ", text[:60]], 0.0, None


def _handler(stub: StubLLM):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args) -> None:  # noqa: A002  quiet
            pass

        def _json(self, code: int, obj) -> None:
            data = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path.endswith("/models"):
                self._json(200, {"object": "list", "data": [{"id": MODEL_ID, "object": "model", "owned_by": "stub"}]})
            elif self.path == "/_requests":
                with stub.lock:
                    self._json(200, stub.requests)
            else:
                self._json(404, {"error": {"message": "not found"}})

        def do_POST(self) -> None:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
            if not self.path.endswith("/chat/completions"):
                self._json(404, {"error": {"message": "not found"}})
                return
            with stub.lock:
                stub.requests.append(body)
            kind, chunks, delay, call = stub.plan(body)
            created = int(time.time())
            rid = f"chatcmpl-stub-{len(stub.requests)}"
            usage = {"prompt_tokens": 50, "completion_tokens": 10, "total_tokens": 60}
            if not body.get("stream"):
                msg = {"role": "assistant", "content": "".join(chunks) if not call else None}
                if call:
                    msg["tool_calls"] = [call]
                self._json(200, {"id": rid, "object": "chat.completion", "created": created, "model": MODEL_ID,
                                 "choices": [{"index": 0, "message": msg,
                                              "finish_reason": "tool_calls" if call else "stop"}],
                                 "usage": usage})
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            def send(delta: dict, finish: str | None = None, with_usage: bool = False) -> None:
                obj = {"id": rid, "object": "chat.completion.chunk", "created": created, "model": MODEL_ID,
                       "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                if with_usage:
                    obj["usage"] = usage
                self.wfile.write(f"data: {json.dumps(obj)}\n\n".encode())
                self.wfile.flush()

            try:
                send({"role": "assistant", "content": ""})
                if call:
                    send({"tool_calls": [{"index": 0, **call}]})
                    send({}, "tool_calls", with_usage=True)
                else:
                    for c in chunks:
                        send({"content": c})
                        if delay:
                            time.sleep(delay)
                    send({}, "stop", with_usage=True)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass  # the agent hung up (interrupt)

    return H
