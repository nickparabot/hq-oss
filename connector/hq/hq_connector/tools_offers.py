"""Agent tool ``kanban_offer``: offer work to the owner (spec 2026-11-12-hq-offer-card-spec §8.1).

An offer is **not** an ask and **not** a blocking question:

* ``kanban_ask`` is for a decision the work cannot continue without — it parks the card;
* ``hermes hq ask merge|deploy`` is a gate, with a biometric on the phone;
* ``kanban_offer`` says "nothing is waiting, but here is work I could do". Accepting it starts the
  work (one board write) and approves nothing.

Identity comes from the worker's own environment (the profile the dispatcher set), never from the
arguments, so an agent cannot offer on another agent's behalf (O-10). No file paths, repo strings,
config values or secrets may appear in the text: the connector refuses those (`offer_redacted`).

The tool is registered into the existing ``hq_questions`` toolset on purpose: that toolset is
already enabled in every worker profile (1a's rollout), and a new toolset name would silently make
this tool invisible everywhere.
"""
from __future__ import annotations

import json
from typing import Any, Callable

from .offers import ACTIONS, OFFER_TTL_S, OfferError, Offers, load_policy, worker_profile

TOOLSET = "hq_questions"

KANBAN_OFFER_SCHEMA = {
    "name": "kanban_offer",
    "description": (
        "Offer the owner work you could start. Use this when nothing is waiting on you but you "
        "found work worth doing (a quiet card, a follow-up from a brief). Accepting starts the "
        "work: it never approves a merge, deploy or spend. The owner sees one card in the HQ app "
        "with Accept / Decline / Snooze. Evidence is mandatory and must be real: a Kanban card "
        "(`task:<board>:<task_id>`) or a published brief (`brief:<brief_id>`). Keep `ask` to one "
        "line of at most 140 characters and `why` to at most 200. Do not offer the same thing "
        "twice; a duplicate returns the existing offer id."),
    "parameters": {
        "type": "object",
        "properties": {
            "ask": {"type": "string",
                    "description": "One line, <=140 chars, phrased as a question: 'Pick up t_4f21 now?'"},
            "why": {"type": "string", "description": "One line, <=200 chars: why now."},
            "evidence": {"type": "string",
                         "description": "task:<board>:<task_id> or brief:<brief_id>. Must resolve."},
            "action": {"type": "string", "enum": list(ACTIONS),
                       "description": "create_card (create one card and start it) or start_card "
                                      "(start an existing card: then give `board` and `task_id`)."},
            "board": {"type": "string", "description": "start_card: the existing card's board."},
            "task_id": {"type": "string", "description": "start_card: the existing card's id."},
            "card_title": {"type": "string",
                           "description": "create_card: the card's title, <=120 chars."},
        },
        "required": ["ask", "evidence"],
    },
}

_HINTS = {
    "offers_disabled": "Offers are off for this backend (hq.offers.enabled). Do the work or raise a "
                       "question instead; do not retry.",
    "offer_ceiling": "The offer ceiling is reached (5/backend/24 h, 3 open, 2/profile/24 h). Do not "
                     "retry today: the cap is the point.",
    "offer_paused": "Your offers are paused after repeated declines. Do not retry; wait for the "
                    "pause to end.",
    "offer_redacted": "The text looks like it contains a secret, a path or a config value. Reword it "
                      "without any of those and raise it again.",
    "evidence_required": "Evidence is mandatory: task:<board>:<task_id> or brief:<brief_id>.",
    "evidence_unreadable": "That evidence does not resolve (or the card is waiting on a gate/an "
                           "open ask). Pick evidence that exists and is not blocked.",
    "offer_shape": "Fix the field it names: one line, and within the length limit.",
}


def _error_payload(exc: OfferError) -> dict:
    out: dict[str, Any] = {"ok": False, "error": exc.code, **exc.extra}
    hint = _HINTS.get(exc.code)
    if hint:
        out["next"] = hint
    return out


def make_kanban_offer(store_factory: Callable[[], Any]) -> Callable[..., str]:
    def handle(args: dict, **kw: Any) -> str:
        args = args or {}
        policy = load_policy()
        if not policy.enabled:
            return json.dumps({"ok": False, "error": "offers_disabled",
                               "next": _HINTS["offers_disabled"]})
        action = str(args.get("action") or "create_card")
        board = str(args.get("board") or "").strip()
        task_id = str(args.get("task_id") or "").strip()
        card = {"board": board, "task_id": task_id} if action == "start_card" else None
        try:
            offer, duplicate = Offers(store_factory()).raise_offer(
                profile=worker_profile(), trigger="follow_up",
                evidence=args.get("evidence"), ask=args.get("ask"), why=args.get("why"),
                action=action, card=card, card_title=args.get("card_title"),
                board=board or None)
        except OfferError as exc:
            return json.dumps(_error_payload(exc))
        except Exception as exc:  # a tool must never take the worker down
            return json.dumps({"ok": False, "error": "offer_failed",
                               "detail": type(exc).__name__})
        return json.dumps({
            "ok": True, "offer_id": offer.id, "duplicate": duplicate,
            "action_line": offer.as_dict()["action_line"], "state": offer.state,
            "expires_in_s": OFFER_TTL_S,
            "next": ("The existing offer is open; do not raise it again."
                     if duplicate else
                     "The owner answers it in HQ (accept / decline / snooze). Do not wait on it: "
                     "carry on with your own work, and read the answer later with "
                     f"`hermes hq offer status {offer.id}`."),
        })
    return handle


def check_enabled() -> bool:
    try:
        return bool(load_policy().enabled)
    except Exception:
        return False


def register(ctx, store_factory: Callable[[], Any]) -> None:
    ctx.register_tool(name="kanban_offer", toolset=TOOLSET, schema=KANBAN_OFFER_SCHEMA,
                      handler=make_kanban_offer(store_factory), check_fn=check_enabled,
                      description=KANBAN_OFFER_SCHEMA["description"], emoji="🙋")


__all__ = ["KANBAN_OFFER_SCHEMA", "TOOLSET", "check_enabled", "make_kanban_offer", "register"]
