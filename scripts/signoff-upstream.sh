#!/usr/bin/env bash
# Make `gh signoff` reachable from a branch that was pushed without an upstream.
#
# gh signoff posts a green status on HEAD, but before that its is_clean() resolves the branch's push
# destination and fails hard with "current branch is not tracking a remote branch" when there is
# none. `git push -q origin HEAD` — the usual way an agent pushes a worktree branch — leaves exactly
# that behind, so a fully green bin/ci reported failure at the last line (PR #52, 2026-11-06). Set
# the upstream here, once, instead of leaving it to every caller.
#
# The ref checked is `@{push}`, deliberately: that is the ref gh signoff itself resolves
# (gh-signoff is_clean(): `git rev-parse --abbrev-ref @{push}`). `@{u}` is not equivalent — with
# push.default=current|matching `@{push}` resolves with no upstream configured at all, and gh signoff
# is already fine. Checking `@{u}` there would push an already-green branch and could fail a run
# that used to pass.
#
#   scripts/signoff-upstream.sh           set the upstream if missing (git push -u origin HEAD)
#   scripts/signoff-upstream.sh --check   report only, push nothing; exit 1 when there is no upstream
#
# Runs in the current directory (call it from the repo root; git resolves the rest).
# Exit 0 when gh signoff's push destination resolves, 1 when it cannot be made to.
# Remote defaults to origin; override with SIGNOFF_REMOTE.
set -uo pipefail

CHECK=0
case "${1:-}" in
  "") ;;
  --check) CHECK=1 ;;
  *) echo "signoff-upstream: unknown argument: $1" >&2; exit 2 ;;
esac

REMOTE="${SIGNOFF_REMOTE:-origin}"
MANUAL="git push -u $REMOTE HEAD && gh signoff"

# The ref gh signoff resolves. Note `@{push}` needs a push.default that can name a destination, so a
# detached HEAD or push.default=nothing fails here exactly as it fails inside gh signoff.
push_dest() { git rev-parse --abbrev-ref --symbolic-full-name '@{push}' 2>/dev/null; }

if current="$(push_dest)"; then
  echo "signoff-upstream: push destination ok: $current"
  exit 0
fi

branch="$(git symbolic-ref --short -q HEAD || true)"
if [[ -z "$branch" ]]; then
  echo "signoff-upstream: HEAD is detached ($(git rev-parse --short HEAD)); there is no branch to track." >&2
  echo "signoff-upstream: switch to the PR branch and push it: git switch <branch> && $MANUAL" >&2
  exit 1
fi

if ((CHECK)); then
  echo "signoff-upstream: $branch resolves no push destination (would run: git push -u $REMOTE HEAD)" >&2
  exit 1
fi

echo "signoff-upstream: $branch resolves no push destination; setting an upstream (git push -u $REMOTE HEAD)"
# GIT_TERMINAL_PROMPT=0: fail with a message instead of hanging on a credential prompt.
if ! GIT_TERMINAL_PROMPT=0 git push -u "$REMOTE" HEAD; then
  echo "signoff-upstream: push failed; $branch still has no upstream." >&2
  echo "signoff-upstream: fix by hand: $MANUAL" >&2
  exit 1
fi

if ! current="$(push_dest)"; then
  echo "signoff-upstream: still no push destination for $branch after the push." >&2
  echo "signoff-upstream: fix by hand: $MANUAL" >&2
  exit 1
fi

echo "signoff-upstream: push destination ok: $current"
