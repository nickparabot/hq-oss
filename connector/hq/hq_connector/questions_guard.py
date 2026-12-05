"""The Phase 1a enforcement layer, plugin-only (K1 = NO, PR #245 §0.2 and §0.4).

Four hooks, registered by ``__init__.register`` in **every** process that loads the plugin:

``pre_tool_call``
    * P1: a ``clarify`` from a Kanban worker is **refused** before it runs, so Hermes core's
      ``-q`` callback ("make the most reasonable assumption and continue") is never reached.
      Each refusal writes an ``auto_defaulted`` audit row, which is the canary metric.
    * P1-1: ``kanban_unblock`` / ``kanban_complete`` / ``kanban_request_review`` /
      ``kanban_request_changes`` / ``kanban_promote`` / ``kanban_reopen_review`` are refused while
      the target card has an open question; a ``terminal`` command that names one of those CLI
      verbs (or writes ``kanban.db``/``hq.db`` with ``sqlite3``) is refused too. Every refusal is
      audited (P1-7).
    * Containment: a worker that is running while its own card still has an open question was
      resumed some other way (human CLI, dashboard, a forged unblock). It may only re-park, ask,
      comment or block — nothing else — and it raises ``unauthorized_resume`` for Anton/Nick.

``post_tool_call``
    * the park transition: a successful ``kanban_schedule`` flips its ``pending_park`` rows to
      ``open`` and enqueues one HQ push. ``kanban_task_blocked`` never fires for ``scheduled``
      cards, so the plugin has to push it itself.

``transform_tool_result``
    * the fallback for the clarify refusal: if a ``pre_tool_call`` handler ever fails open and a
      clarify comes back ``undelivered``/``timed_out``, the result is rewritten to the same
      refusal text so the model is never told to guess.

``pre_llm_call``
    * resume: on the first turn of a run whose card has answered questions, inject the question,
      the hash-verified checkpoint (P1-4), the **bounded** answer (P1-3) and the unsigned label
      (A1 condition 1). Injections are per run, so a crash-and-respawn injects again.
    * the standing instruction for workers: ask with ``kanban_ask``, never with ``clarify``.

Hook handlers fail **closed** when blocking questions are enabled in the calling profile and
**open** otherwise: a profile that never opted in keeps today's behaviour, including when this
module cannot read its config.
"""
from __future__ import annotations

import json
import logging
import os
import re
from typing import Any, Callable, Optional

from . import board as _board
from .audit import audit
from .outbox import Outbox
from .questions import (
    Question, QuestionError, Questions, UNSIGNED_LABEL, load_policy, verify_checkpoint,
    worker_identity)

_log = logging.getLogger("hq_connector")

#: How many open questions one reconcile pass looks at, and which store states may become a mirror's
#: resolution token (the label table is a closed set — an unknown state resolves as ``orphaned``).
_RECONCILE_LIMIT = 200
_MIRROR_RESOLUTIONS = frozenset({"answered", "cancelled", "orphaned"})

RESOLVE_TOOLS = frozenset({
    "kanban_unblock", "kanban_complete", "kanban_request_review", "kanban_request_changes",
    "kanban_promote", "kanban_reopen_review",
})
# What a worker may still call while its own card waits on an answer: the way out is a park, a
# comment, a plain needs_input block, or asking the rest of what it already knows it needs.
ALLOWED_WHILE_WAITING = frozenset({"kanban_ask", "kanban_schedule", "kanban_comment", "kanban_block"})

CLI_VERBS = ("unblock", "complete", "promote", "reopen-review", "request-review",
             "request-changes")
CLI_MUTATION_RE = re.compile(
    r"\bhermes\b[^\n;|&]*\bkanban\b[^\n;|&]*\b(" + "|".join(re.escape(v) for v in CLI_VERBS) + r")\b")
SQLITE_RE = re.compile(r"\bsqlite3\b[^\n;|&]*\b(kanban|hq)\.db\b")
TASK_ID_RE = re.compile(r"\bt_[0-9a-z]{6,}\b")

CLARIFY_BLOCK_MESSAGE = (
    "Refused: this is a Kanban worker run and clarify cannot reach a human here. "
    "If this question blocks the work (a prod deploy, spend, an external publish, legal or "
    "security sign-off, data destruction, or a fact you cannot find), call `kanban_ask` with a "
    "`checkpoint`, then `kanban_schedule` with the reason it returns. If it is advisory, take "
    "your recommended option, record the choice with `kanban_comment`, and continue."
)

CONTAINMENT_MESSAGE = (
    "Refused: task {task} still has an open blocking question ({ids}). Any answer is given in the "
    "HQ Inbox, never by you. Re-park the card now: call `kanban_schedule` with "
    "`reason=\"hq-question:{first} (answer in HQ Inbox; do not unblock)\"`. You may also "
    "`kanban_comment`, or `kanban_block` with kind=needs_input if this card cannot be parked."
)

TRANSITION_REFUSED_MESSAGE = (
    "Refused: task {task} has an open blocking question ({ids}). Nothing may move that card until "
    "the owner answers it in the HQ Inbox; this attempt has been recorded in the audit log."
)

TERMINAL_REFUSED_MESSAGE = (
    "Refused: this command would move a card that has an open blocking question ({ids}). The "
    "answer comes from the HQ Inbox and nothing else. This attempt has been recorded in the audit "
    "log."
)

GUIDANCE = (
    "HQ blocking questions (hq-connector): this run cannot reach a human with `clarify`. For a "
    "decision that blocks the work, call `kanban_ask` (category decides whether it blocks; give a "
    "`checkpoint` and, if it saves a call later, the call brief), then `kanban_schedule` with the "
    "reason it returns. The card is parked and the question goes to the owner's HQ Inbox."
)

_FALLBACK_OUTCOMES = frozenset({"undelivered", "timed_out", "expired", "cancelled"})
_reported: set[tuple[str, str]] = set()  # (run_id, question_id): one audit row per run


def _block(message: str) -> dict:
    return {"action": "block", "message": message}


def _fmt(template: str, qs: list[Question]) -> str:
    return template.format(task=qs[0].task_id, ids=", ".join(q.id for q in qs), first=qs[0].id)


def _result_status(result: Any) -> Optional[str]:
    """``status`` from a tool result (a JSON string, or a dict from an in-process caller)."""
    if isinstance(result, dict):
        return str(result.get("status") or "") or None
    if isinstance(result, str):
        try:
            data = json.loads(result)
        except ValueError:
            return None
        if isinstance(data, dict):
            return str(data.get("status") or "") or None
    return None


class QuestionsGuard:
    def __init__(self, store_factory: Callable[[], Any],
                 policy_loader: Callable[[], Any] = load_policy,
                 questions_factory: Callable[[Any], Questions] = Questions,
                 wake: Optional[Callable[[], None]] = None):
        self._store_factory = store_factory
        self._policy = policy_loader
        self._questions = questions_factory
        self._wake = wake or (lambda: None)

    def _q(self) -> Questions:
        return self._questions(self._store_factory())

    # ---- pre_tool_call -------------------------------------------------------------------

    def on_pre_tool_call(self, tool_name: str = "", args: Optional[dict] = None,
                         task_id: str = "", session_id: str = "", **_: Any) -> Optional[dict]:
        try:
            policy = self._policy()
        except Exception as exc:  # unreadable config is not opt-in
            _log.debug("hq-connector: policy read failed: %s", type(exc).__name__)
            return None
        if not policy.enabled:
            return None
        try:
            return self._decide(str(tool_name or ""), args if isinstance(args, dict) else {},
                                str(session_id or ""))
        except Exception as exc:
            # Contained by design (PR #245 §0.4): with the feature on, a guard that cannot decide
            # refuses rather than letting a worker move a card behind an open question.
            _log.error("hq-connector: question guard failed: %s", type(exc).__name__)
            return _block("Refused: the HQ blocking-question guard could not run for this tool "
                          f"({type(exc).__name__}). Re-park with `kanban_schedule` or "
                          "`kanban_block` kind=needs_input.")

    def _decide(self, tool_name: str, args: dict, session_id: str) -> Optional[dict]:
        ident = worker_identity(session_id=session_id)
        board = ident.board if ident else (os.environ.get("HERMES_KANBAN_BOARD") or "default")
        q = self._q()

        # P1: no clarify from a worker, on any path.
        if tool_name == "clarify" and ident is not None:
            audit("auto_defaulted", profile=ident.profile, task_id=ident.task_id,
                  board=ident.board, route="clarify", outcome="blocked",
                  session_id=ident.session_id or None)
            return _block(CLARIFY_BLOCK_MESSAGE)

        if ident is not None:
            waiting = q.open_for_task(board, ident.task_id)
            if waiting:
                if tool_name in ALLOWED_WHILE_WAITING:
                    # Asking again is allowed only to add a *different* question; the store
                    # refuses a duplicate fingerprint and the P9 loop breaker.
                    return None
                mine = waiting[0].run_id and waiting[0].run_id == ident.run_id
                event = "contained" if mine else "unauthorized_resume"
                key = (ident.run_id or "norun", waiting[0].id)
                if key not in _reported:
                    _reported.add(key)
                    audit(event, profile=ident.profile, task_id=ident.task_id, board=ident.board,
                          route=tool_name, question_id=waiting[0].id, outcome="blocked",
                          session_id=ident.session_id or None)
                return _block(_fmt(CONTAINMENT_MESSAGE, waiting))

        # P1-1: no agent-side transition of a card that is waiting on an answer.
        if tool_name in RESOLVE_TOOLS:
            target = str(args.get("task_id") or (ident.task_id if ident else "")).strip()
            if target:
                blocked = q.open_for_task(board, target)
                if blocked:
                    audit("transition_refused", profile=(ident.profile if ident else None),
                          task_id=target, board=board, route=tool_name,
                          question_id=blocked[0].id, outcome="blocked",
                          session_id=session_id or None)
                    return _block(_fmt(TRANSITION_REFUSED_MESSAGE, blocked))

        # P1-1 (best effort): the CLI path, from a worker's terminal.
        if tool_name == "terminal" and ident is not None:
            command = args.get("command")
            if isinstance(command, str) and (CLI_MUTATION_RE.search(command)
                                             or SQLITE_RE.search(command)):
                open_ids = q.open_task_ids(board)
                named = set(TASK_ID_RE.findall(command))
                hit = sorted(open_ids & named) if named else sorted(open_ids)
                if hit:
                    blocking = [x for x in q.open() if x.task_id in set(hit)]
                    audit("transition_refused", profile=ident.profile, task_id=hit[0],
                          board=board, route="terminal", outcome="blocked",
                          question_id=blocking[0].id if blocking else None,
                          session_id=ident.session_id or None)
                    if blocking:
                        return _block(_fmt(TERMINAL_REFUSED_MESSAGE, blocking))
        return None

    # ---- post_tool_call: the park transition ---------------------------------------------

    def on_post_tool_call(self, tool_name: str = "", args: Optional[dict] = None,
                          result: Any = None, **_: Any) -> None:
        try:
            if tool_name != "kanban_schedule":
                return
            if _result_status(result) != "scheduled":
                return
            if not self._policy().enabled:
                return
            ident = worker_identity()
            if ident is None:
                return
            self._reconcile()
            q = self._q()
            pending = [x for x in q.open_for_task(ident.board, ident.task_id)
                       if x.state == "pending_park"]
            if not pending:
                return
            opened = q.mark_parked([x.id for x in pending])
            if not opened:
                return
            store = self._store_factory()
            outbox = Outbox(store)
            for question in pending:
                outbox.add("question", dedupe_key=f"q:{question.id}",
                           profile=question.profile, ref_id=question.id, board=question.board,
                           session_id=question.session_id)
            audit("question_parked", profile=ident.profile, task_id=ident.task_id,
                  board=ident.board, count=opened, question_id=pending[0].id, outcome="ok")
            self._wake()
        except Exception as exc:  # an observer never breaks a board transition
            _log.warning("hq-connector: park hook failed: %s", type(exc).__name__)

    # ---- the mirror reconcile: `unresolved(q:{id})` <=> the store row is `open` --------------

    def _reconcile(self) -> None:
        """Two passes, both no-ops when the record already agrees with itself.

        1. **Decay.** An open question whose card stopped waiting on it ended *elsewhere* — the card
           is no longer blocked on ``needs_input``, or it is gone. That wait is over, so the question
           is orphaned and its mirror resolves with it. A card still blocked is unknown liveness (a
           dead run and a live wait are indistinguishable), so it stays; an unreadable board stays
           too, because a failed read returns the same empty answer as a clean one.
        2. **The invariant.** Any mirror whose question is no longer ``open`` resolves, whatever the
           state is — ``pending_park``, ``answered``, ``cancelled``, ``orphaned``, or a state a later
           version adds. No case list, so a new state cannot inherit a mirror by omission.
        """
        q = self._q()
        outbox = Outbox(self._store_factory())
        open_rows = q.open(limit=_RECONCILE_LIMIT)
        # ONE board read per board for the whole pass, never one per question: the sweep runs on
        # every park and the queue is permanently long, so a per-row read is the shape that gets slow
        # exactly when the queue is long.
        by_board: dict[str, list] = {}
        for question in open_rows:
            by_board.setdefault(question.board, []).append(question)
        for board, questions in by_board.items():
            states = _board.wait_states(board, [x.task_id for x in questions])
            for question in questions:
                if states.get(str(question.task_id)) != _board.ENDED:
                    continue  # waiting, or unreadable: leave it counted and visible
                if q.orphan([question.id]):
                    outbox.resolve_by_dedupe(f"q:{question.id}", "orphaned")
                    audit("question_orphaned", profile=question.profile, task_id=question.task_id,
                          board=question.board, count=1, question_id=question.id, outcome="ok")
        for mirror in outbox.unresolved_question_mirrors():
            row = q.get(mirror.dedupe_key[2:])
            if row is not None and row.state == "open":
                continue
            outbox.resolve_by_dedupe(
                mirror.dedupe_key,
                row.state if row is not None and row.state in _MIRROR_RESOLUTIONS else "orphaned")

    # ---- transform_tool_result: the clarify fallback --------------------------------------

    def on_transform_tool_result(self, tool_name: str = "", result: Any = None,
                                 **_: Any) -> Optional[str]:
        try:
            if tool_name != "clarify" or worker_identity() is None:
                return None
            if not self._policy().enabled:
                return None
            if isinstance(result, dict):
                data: Any = dict(result)
                text = json.dumps(data)
            elif isinstance(result, str):
                text = result
                data = json.loads(text)
            else:
                return None
            if not isinstance(data, dict):
                return None
            if str(data.get("outcome") or "") not in _FALLBACK_OUTCOMES:
                return None
            ident = worker_identity()
            audit("auto_defaulted", profile=ident.profile if ident else None,
                  route="clarify", outcome="rewritten")
            data["outcome"] = "blocked"
            data["notice"] = CLARIFY_BLOCK_MESSAGE
            return json.dumps(data, ensure_ascii=False)
        except Exception as exc:
            _log.debug("hq-connector: clarify fallback skipped: %s", type(exc).__name__)
            return None

    # ---- pre_llm_call: resume injection ---------------------------------------------------

    def on_pre_llm_call(self, session_id: str = "", is_first_turn: bool = False,
                        **_: Any) -> Optional[dict]:
        try:
            if not self._policy().enabled:
                return None
            ident = worker_identity(session_id=session_id)
            if ident is None:
                return None
            q = self._q()
            parts: list[str] = []
            waiting = q.open_for_task(ident.board, ident.task_id)
            if waiting:
                key = (ident.run_id or "norun", waiting[0].id)
                if key not in _reported:
                    _reported.add(key)
                    audit("unauthorized_resume", profile=ident.profile, task_id=ident.task_id,
                          board=ident.board, route="pre_llm_call", question_id=waiting[0].id,
                          outcome="notice", session_id=ident.session_id or None)
                parts.append(self._waiting_block(waiting))
            else:
                fresh = [x for x in q.answered_for_task(ident.board, ident.task_id)
                         if x.resumed_run_id != (ident.run_id or "")]
                if fresh:
                    parts.append(self._resume_block(fresh))
                    for item in fresh:
                        q.mark_resumed(item.id, ident.run_id)
            if is_first_turn:
                parts.append(GUIDANCE)
            return {"context": "\n\n".join(parts)} if parts else None
        except Exception as exc:  # never break a prompt
            _log.warning("hq-connector: question context failed: %s", type(exc).__name__)
            return None

    @staticmethod
    def _waiting_block(waiting: list[Question]) -> str:
        lines = ["## HQ: your question is still open",
                 "Do not act on a guess. The card was resumed but this question has no answer yet,"
                 " so nothing may proceed:"]
        for item in waiting:
            lines.append(f"- `{item.id}` ({item.qtype}, {item.category}): {item.question}")
        lines.append("")
        lines.append("Re-park the card now: `kanban_schedule` with "
                     f"`reason=\"hq-question:{waiting[0].id} (answer in HQ Inbox; do not "
                     "unblock)\"`. A different question you still need: `kanban_ask`, then park "
                     "again.")
        return "\n".join(lines)

    @staticmethod
    def _resume_block(fresh: list[Question]) -> str:
        lines = ["## HQ: answer to your parked question", f"_{UNSIGNED_LABEL}_"]
        for item in fresh:
            ok, why = verify_checkpoint(item)
            lines.append("")
            lines.append(f"### `{item.id}` {item.question}")
            if item.options:
                lines.append("Options offered: " + ", ".join(f"`{o}`" for o in item.options))
            answer = item.bounded_answer()
            if answer is None:
                lines.append("Answer: (none recorded — re-ask with `kanban_ask`)")
            else:
                lines.append(f"Answer: {answer}")
            # P1-3: free text is a note stored beside the record. It is never injected, so a
            # transcript or a long answer cannot become an instruction.
            if ok:
                lines.append(f"Checkpoint: verified (sha256 {item.checkpoint_sha[:16]}…).")
                if item.checkpoint_kind == "text":
                    lines.append("Checkpoint text:\n" + item.checkpoint)
                else:
                    lines.append(f"Checkpoint file: {item.checkpoint}")
            else:
                lines.append(f"**Checkpoint NOT verified: {why}.** Do not resume from remembered "
                             "state; re-read what you need, or `kanban_ask` again.")
            lines.append("This answer is not an authorization: every approval gate still runs as "
                         "before.")
        lines.append("")
        lines.append("Continue from the checkpoint. Do not re-ask this question.")
        return "\n".join(lines)

    # ---- registration --------------------------------------------------------------------

    def register(self, ctx) -> list[str]:
        names = []
        for name, fn in (("pre_tool_call", self.on_pre_tool_call),
                         ("post_tool_call", self.on_post_tool_call),
                         ("transform_tool_result", self.on_transform_tool_result),
                         ("pre_llm_call", self.on_pre_llm_call)):
            ctx.register_hook(name, fn)
            names.append(name)
        return names


__all__ = ["QuestionsGuard", "CLARIFY_BLOCK_MESSAGE", "CONTAINMENT_MESSAGE",
           "TRANSITION_REFUSED_MESSAGE", "TERMINAL_REFUSED_MESSAGE", "GUIDANCE", "QuestionError"]
