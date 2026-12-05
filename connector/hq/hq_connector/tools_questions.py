"""Agent tool ``kanban_ask`` (Phase 1a, PR #245 §0.3 step 1).

Two steps, not one: the tool records the question and returns the exact ``kanban_schedule`` call;
the worker makes it, and the stop-nudge (which only accepts a fixed list of terminal tool names)
is satisfied. ``post_tool_call`` then flips the row to ``open`` and pushes it to the phone.

Identity (P1-6) comes from ``HERMES_KANBAN_TASK`` and the profile, never from the arguments, so an
agent cannot ask on another agent's card or impersonate a voice. Categories decide whether a
question blocks (spec §3); an override outside the blocking categories needs ``blocking_reason``
and is logged as ``question_override``.
"""
from __future__ import annotations

import json
from typing import Any, Callable, Optional

from .questions import (
    CATEGORIES, MAX_OPTIONS, MAX_QUESTIONS_PER_ASK, QuestionError, Questions, load_policy,
    worker_identity)

TOOLSET = "hq_questions"

KANBAN_ASK_SCHEMA = {
    "name": "kanban_ask",
    "description": (
        "Ask the task's owner a question that the work cannot continue without, and park the card "
        "until they answer in the HQ Inbox. Use this instead of `clarify`: a Kanban worker cannot "
        "reach a human with clarify. The question never expires. Categories such as prod, spend, "
        "external_publish, legal, security, data_destruction and missing_fact block by default; "
        "anything else needs `blocking=true` plus a one-line `blocking_reason`. Ask everything you "
        "already know you need in one call. After this returns, call `kanban_schedule` with the "
        "`reason` it gives you — that is what parks the card. Do not guess while waiting."),
    "parameters": {
        "type": "object",
        "properties": {
            "question": {"type": "string",
                         "description": "The decision or fact you need, in one question. State what "
                                        "you will do for each likely answer."},
            "questions": {
                "type": "array",
                "description": f"Up to {MAX_QUESTIONS_PER_ASK} questions to ask together, instead of "
                               "`question`. Each item is {question, options?, recommended?}.",
                "items": {
                    "type": "object",
                    "properties": {
                        "question": {"type": "string"},
                        "options": {"type": "array", "items": {"type": "string"},
                                    "maxItems": MAX_OPTIONS},
                        "recommended": {"type": "string"},
                    },
                    "required": ["question"],
                },
                "maxItems": MAX_QUESTIONS_PER_ASK,
            },
            "options": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_OPTIONS,
                        "description": "The answers the owner can tap. Leave empty only when the "
                                       "answer is a short fact (max 280 characters)."},
            "recommended": {"type": "string",
                            "description": "The option you recommend, if any. One of `options`."},
            "category": {"type": "string", "enum": list(CATEGORIES),
                         "description": "What kind of decision this is; the category decides "
                                        "whether the question blocks."},
            "blocking": {"type": "boolean",
                         "description": "Mark a non-blocking category as blocking. Needs "
                                        "`blocking_reason`; the override is logged."},
            "blocking_reason": {"type": "string",
                                "description": "One line: why this outside-policy question blocks."},
            "allow_fact": {"type": "boolean",
                           "description": "Whether a short quoted fact (max 280 characters) is an "
                                          "acceptable answer. Default true."},
            "checkpoint": {
                "type": "string",
                "description": "Your resume checkpoint (required): what you were doing, what you "
                               "already tried, the current working state, and what to do for each "
                               "answer. It is hashed and verified before you resume. A path to a "
                               "file is stored as a file checkpoint."},
            "brief": {
                "type": "object",
                "description": "Optional call brief, captured now so a voice call never has to "
                               "re-prompt: {context: [up to 3 bullets], cost_of_waiting, "
                               "voice_id, voice_resolvable}.",
                "properties": {
                    "context": {"type": "array", "items": {"type": "string"}, "maxItems": 3},
                    "cost_of_waiting": {"type": "string"},
                    "voice_id": {"type": "string"},
                    "voice_resolvable": {"type": "boolean"},
                },
            },
        },
        "required": ["checkpoint"],
    },
}

_HINTS = {
    "already_answered": "This question has already been answered on this card. Read the answer "
                        "comment and continue; do not re-ask.",
    "already_open": "This exact question is already open on this card. Call kanban_schedule with "
                    "its `hq-question:` reason instead of asking again.",
    "loop_breaker": "This card has already parked on this question twice. Stop asking: call "
                    "`kanban_block` with kind='needs_input' so a human triages the card.",
    "blocking_questions_disabled": "Blocking questions are not enabled for this profile. Use "
                                   "`kanban_block` with kind='needs_input'.",
    "not_a_worker": "kanban_ask only works inside a dispatched Kanban worker run.",
    "blocking_reason_required": "An override outside the blocking categories needs a one-line "
                                "`blocking_reason`.",
    "answer_log_failed": "The answer was not recorded safely; treat this as an incident.",
}


def _error_payload(exc: QuestionError) -> dict:
    out: dict[str, Any] = {"ok": False, "error": exc.code, **exc.extra}
    hint = _HINTS.get(exc.code)
    if hint:
        out["next"] = hint
    return out


def make_kanban_ask(store_factory: Callable[[], Any],
                    policy_loader: Callable[[], Any] = load_policy) -> Callable[..., str]:
    def handle(args: dict, **kw: Any) -> str:
        args = args or {}
        ident = worker_identity(session_id=str(kw.get("session_id") or ""))
        if ident is None:
            return json.dumps({"ok": False, "error": "not_a_worker",
                               "next": _HINTS["not_a_worker"]})
        try:
            policy = policy_loader()
        except Exception:
            return json.dumps({"ok": False, "error": "blocking_questions_disabled",
                               "next": _HINTS["blocking_questions_disabled"]})
        if not policy.enabled:
            return json.dumps({"ok": False, "error": "blocking_questions_disabled",
                               "next": _HINTS["blocking_questions_disabled"]})
        items = args.get("questions")
        if items is None:
            items = [{"question": args.get("question"), "options": args.get("options"),
                      "recommended": args.get("recommended")}]
        if not isinstance(items, list) or not items or len(items) > MAX_QUESTIONS_PER_ASK:
            return json.dumps({"ok": False, "error": "bad_questions",
                               "max": MAX_QUESTIONS_PER_ASK})
        q = Questions(store_factory())
        created = []
        try:
            for item in items:
                if not isinstance(item, dict):
                    raise QuestionError("bad_questions")
                created.append(q.create(
                    identity=ident, policy=policy,
                    question=item.get("question"),
                    options=item.get("options") if "options" in item else args.get("options"),
                    recommended=item.get("recommended") if "recommended" in item
                    else args.get("recommended"),
                    category=str(args.get("category") or "other"),
                    blocking=args.get("blocking"),
                    blocking_reason=args.get("blocking_reason"),
                    checkpoint=args.get("checkpoint"),
                    brief=args.get("brief"),
                    allow_fact=args.get("allow_fact", True)))
        except QuestionError as exc:
            # Nothing half-asked: the rows that did land are cancelled, so the card is not held
            # by a question the worker never parked.
            if created:
                q.cancel([c.id for c in created])
            return json.dumps(_error_payload(exc))
        ids = [c.id for c in created]
        joined = ",".join(ids)
        reason = f"hq-question:{joined} (answer in HQ Inbox; do not unblock)"
        return json.dumps({
            "ok": True,
            "question_ids": ids,
            "park": {"tool": "kanban_schedule", "reason": reason},
            "next": "Call `kanban_schedule` now with that exact reason. It ends this run and puts "
                    "the question in the owner's HQ Inbox; you will be resumed with the answer.",
        })
    return handle


def check_enabled() -> bool:
    try:
        return bool(load_policy().enabled) and worker_identity() is not None
    except Exception:
        return False


def register(ctx, store_factory: Callable[[], Any]) -> None:
    ctx.register_tool(name="kanban_ask", toolset=TOOLSET, schema=KANBAN_ASK_SCHEMA,
                      handler=make_kanban_ask(store_factory), check_fn=check_enabled,
                      description=KANBAN_ASK_SCHEMA["description"], emoji="❓")


__all__ = ["KANBAN_ASK_SCHEMA", "TOOLSET", "make_kanban_ask", "register", "check_enabled"]
