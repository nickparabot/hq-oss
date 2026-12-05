// stub-llm.mjs — a fake OpenAI-compatible model for the hq-dev backend (Security
// addendum-1, SA-11). No keys, no network, no real inference. It answers every chat
// request with a fixed reply that echoes the last user message's length, so Linus can
// prove the HQ app <-> Hermes runtime path (A1) without any provider credential on the box.
//
// Endpoints: GET /v1/models, POST /v1/chat/completions (stream and non-stream), GET /health.
// Node >= 18, no dependencies.
import http from "node:http";

const PORT = Number(process.env.PORT || 8080);
const MODEL = "hq-dev-stub";
const MAX_BODY = 4 * 1024 * 1024;

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
};

const replyFor = (msgs) => {
  const last = [...(msgs || [])].reverse().find((m) => m && m.role === "user");
  const text = typeof last?.content === "string" ? last.content
    : Array.isArray(last?.content) ? last.content.map((p) => p?.text || "").join("") : "";
  return `hq-dev stub reply. I received ${text.length} characters. No real model is attached to this backend.`;
};

http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true });
  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    return json(res, 200, { object: "list", data: [{ id: MODEL, object: "model", owned_by: "hq-dev", context_length: 131072 }] });
  }
  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) return json(res, 404, { error: { message: "not found" } });

  let size = 0; const chunks = [];
  req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
  req.on("end", () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
    catch { return json(res, 400, { error: { message: "bad json" } }); }
    const id = "chatcmpl-hqdev-" + Date.now().toString(36);
    const created = Math.floor(Date.now() / 1000);
    const text = replyFor(body.messages);
    const usage = { prompt_tokens: 1, completion_tokens: text.split(" ").length, total_tokens: 1 + text.split(" ").length };
    if (!body.stream) {
      return json(res, 200, { id, object: "chat.completion", created, model: MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    send({ id, object: "chat.completion.chunk", created, model: MODEL, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
    for (const word of text.split(/(?<= )/)) {
      send({ id, object: "chat.completion.chunk", created, model: MODEL, choices: [{ index: 0, delta: { content: word }, finish_reason: null }] });
    }
    send({ id, object: "chat.completion.chunk", created, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(body.stream_options?.include_usage ? { usage } : {}) });
    res.end("data: [DONE]\n\n");
  });
}).listen(PORT, "0.0.0.0", () => console.log(`hq-dev stub LLM on :${PORT}`));
