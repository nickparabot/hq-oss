# Chat artifacts: the `chart` block (v1)

Status: v1, one block type. Code: `connector/hq/hq_connector/chart.py` (the box),
`src/chat/artifact.ts` (the app), `src/ui/chart.tsx` (the renderer). Tests:
`connector/tests/test_chart.py`, `src/chat/artifact.test.ts`, `src/chat/artifact-transcript.test.ts`,
`src/ui/chart.test.tsx`.

A chat reply can carry a typed block. v1 has exactly one: a small bar chart. It exists because a
phone reply is a narrow column of prose, and "80 respondents: 62% said speed, 24% reliability, 14%
support" is a shape, not a sentence. It is **display only**: no write surface, no decision, no new
route, no new permission (R6).

## How the block travels

The connector's agent tool `hq_chart` carries it (toolset `hq`, registered in
`connector/hq/hq_connector/tools.py`):

* **The tool's arguments ARE the spec.** The app reads them from `tool.start` / `tool.complete`
  (which already carry `args` on the gateway socket) and draws the block immediately — no fetch, no
  second round trip, no new gateway method, no new `/api/plugins/hq/*` route (so no edge allowlist
  change).
* **The tool's result is the block's text rendering.** The box validates the spec and returns the
  same text a client that does not know the block shows, so the numbers a human reads are computed
  from the spec, never written by the model.

Why a tool and not a new event type: `app_contract.json` pins every gateway event and method against
Hermes v0.22.2, and a new event would need a Hermes core change plus a contract re-pin. A tool call
is data the gateway already relays, and an app that does not know `hq_chart` renders it as an
ordinary tool row with the text result. Nothing about the transport changes.

## The spec

```json
{
  "title": "Tester feedback",
  "subtitle": "80 respondents, 3 attributes",
  "unit": "%",
  "yLabel": "% of respondents",
  "x": ["Speed", "Reliability", "Support"],
  "series": [{ "label": "Matters most", "values": [62, 24, 14] }],
  "annotations": [{ "x": 0, "text": "Speed is the top answer" }]
}
```

Wrapped as a block, the same object is `{"v": 1, "kind": "chart", "spec": {…}, "fallback": "…"}`.
An emitter may send that block as-is (the app accepts a nested `spec` too), but the tool sends the
flat form.

| field | required | limits |
|---|---|---|
| `title` | yes | 120 chars |
| `subtitle` | no | 160 chars |
| `unit` | no | 8 chars, appended to every value |
| `yLabel` | no | 60 chars, shown above the plot |
| `x` | yes | 1–12 labels, 24 chars each |
| `series` | yes | 1–4 series; each has a `label` (40 chars) and exactly one `values` entry per `x` label |
| `series[].values[]` | yes | numbers, 0 … 1 000 000, one decimal |
| `annotations` | no | at most 2; each `x` is an index into `x`, `text` 80 chars |

Strings are stripped of control and format characters (C0/C1 except tab and newline, bidi overrides,
zero-width joiners, line/paragraph separators, BOM), whitespace is collapsed, and each string is
capped. A spec that breaks a structural limit (count, a value out of range, a mismatched series
length, an annotation index outside `x`) is **refused whole** — the tool answers
`{"ok": false, "error": "<code>", "detail": "<the limit>"}` and nothing is drawn.

## The text rendering (the fallback)

```
title — subtitle
label: X 1% · Y 2%
Note: an annotation
```

Exact rules, and they are pinned by a shared fixture:

* line 1 is `title`, or `title — subtitle` when there is a subtitle;
* one line per series: `label: ` (only when the series has a label) then `X 1% · Y 2%`, values
  formatted with no trailing zeros (`62`, `62.5`, `0.3`);
* one `Note: …` line per annotation.

`src/chat/fixtures/chart-golden.json` holds the cases, and **both** suites read it
(`src/chat/artifact.test.ts` for `chartFallback`, `connector/tests/test_chart.py` for
`chart.fallback`). A change to the rules on one side fails that side's suite.

## Fallback matrix

| client | connector | what the human sees |
|---|---|---|
| new app | new connector | bars; tap a bar for its values; "Show numbers" for the text |
| old app | new connector | the ordinary `Chart` tool row: title as the summary, the text rendering in its result |
| new app | old connector | no block is emitted; the reply is prose, exactly as today |
| new app, box refused the spec | new connector | the block's text, with a line saying the chart could not be drawn — never bars |
| new app, offline | — | the block is in the encrypted transcript cache and in stored history; it re-renders with no socket |

Never an empty bubble, never a spinner: a block the app cannot parse is rendered as the tool row it
came from.

## Offline and history

The block is derived from the tool call's own arguments, so it needs no network: it is kept in the
offline transcript copy (`offlineItems`, SR-19 amended for display blocks only — see the note in
`src/chat/session.ts`) and rebuilt from `session.resume` history, where the tool message carries
`name`, `args` and its result text.

## Out of scope for v1

Mermaid and other diagram languages (still v2), charts generated on the phone, deck/Page editing,
any block that writes anything. A second block kind needs its own section here and its own limits;
the app's `parseChartArtifact` refuses any `kind` other than `chart` and any `v` other than `1`, so
an unknown block degrades to the tool row rather than rendering something half-understood.
