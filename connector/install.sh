#!/bin/sh
# HQ connector installer for a self-hosted ("bring your own") Hermes. POSIX sh, no root.
#
#   connector/install.sh [--host HOST [setup options]]     install or update the connector
#   connector/install.sh --uninstall                        put back what was there before
#   connector/install.sh --docker CONTAINER [same options]  same, inside the official Docker image
#
# What it does:
#   1. refuses unless `hermes --version` is in the connector's range (>=0.23.2,<0.24) (BYO-1);
#   2. copies connector/hq ONLY (BYO-9: never dev-backend/ or the A1 dev-token plugin), plus the
#      edge allowlist byte-identical (BYO-13), into <HERMES_HOME>/plugins/hq, not group/world-writable (BYO-10),
#      and into every profile's plugins/ (Hermes discovers plugins per home). An existing copy is
#      moved to <HERMES_HOME>/.hq-install/backups/<UTC time>/ first. Re-running with the same kit
#      changes nothing;
#   3. `hermes plugins enable hq` in the root home, so the `hermes hq` command exists. The connector
#      stays fail-closed (refuses to serve the app) until `hermes hq setup --apply` has configured it;
#   4. with --host: runs `hermes hq setup --host HOST [setup options]`. That is a dry-run unless you
#      pass --apply. Without --host it prints the setup command to run next.
#
# It never pairs a phone or prints a pairing code (BYO-12), and never prints config values (BYO-11): run `hermes hq pair` yourself at a real terminal.
# It never touches the proxy, DNS or services (no root, no restarts), and writes no Python bytecode
# (PYTHONDONTWRITEBYTECODE=1 for everything it runs).
#
# Options:
#   --hermes CMD       the hermes command (default: hermes)
#   --uninstall        remove the connector copies this installer made and restore the earlier ones
#   --docker NAME      run inside container NAME (official image: HERMES_HOME=/opt/data, user hermes)
#   --docker-user U    user for docker exec (default: hermes)
#   -h, --help
# Everything else (--host, --dashboard-url, --profiles, --upstream, --edge-dir, --apply) goes to
# `hermes hq setup`.
#
# Env: HERMES_HOME (default ~/.hermes; a profile home is mapped to its root).
set -eu

RANGE_TEXT=">=0.23.2,<0.24"
MIN_MAJOR=0 MIN_MINOR=23 MIN_PATCH=2 # >= 0.23.2
MAX_MAJOR=0 MAX_MINOR=24             # <  0.24

say() { printf '%s\n' "$*"; }
die() { printf 'hq install: %s\n' "$1" >&2; exit "${2:-1}"; }

usage() { sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'; }

HERMES=hermes
MODE=install
DOCKER=""
DOCKER_USER=hermes
HAVE_HOST=0
HAVE_EDGE_DIR=0
# Setup options are kept in "$@" (POSIX sh has no arrays): rebuild the list without our own flags.
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n - 1))
  case $a in
    --hermes) [ "$n" -gt 0 ] || die "--hermes needs a value" 2; HERMES=$1; shift; n=$((n - 1)) ;;
    --uninstall) MODE=uninstall ;;
    --docker) [ "$n" -gt 0 ] || die "--docker needs a container name" 2; DOCKER=$1; shift; n=$((n - 1)) ;;
    --docker-user) [ "$n" -gt 0 ] || die "--docker-user needs a value" 2; DOCKER_USER=$1; shift; n=$((n - 1)) ;;
    -h|--help) usage; exit 0 ;;
    *)
      case $a in --host|--host=*) HAVE_HOST=1 ;; --edge-dir|--edge-dir=*) HAVE_EDGE_DIR=1 ;; esac
      set -- "$@" "$a" ;;
  esac
done

KIT=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
SRC=$KIT/hq
if [ -f "$KIT/00-hq-allowlist.caddy" ]; then
  ALLOWLIST=$KIT/00-hq-allowlist.caddy            # flat kit (the --docker copy)
else
  ALLOWLIST=$KIT/../dev-backend/00-hq-allowlist.caddy   # repo checkout
fi

# ---- docker: ship the kit into the container and run this script there --------------------------
if [ -n "$DOCKER" ]; then
  command -v docker >/dev/null 2>&1 || die "docker is not on PATH"
  [ -f "$SRC/plugin.yaml" ] && [ -f "$ALLOWLIST" ] || die "run this from a full checkout of the HQ repo"
  INNER=${HQ_DOCKER_KIT_DIR:-/tmp/hq-kit}
  STAGE=$(mktemp -d "${TMPDIR:-/tmp}/hq-kit.XXXXXX")
  trap 'rm -rf "$STAGE"' EXIT
  cp "$0" "$STAGE/install.sh"
  cp "$ALLOWLIST" "$STAGE/00-hq-allowlist.caddy"
  (cd "$KIT" && tar --exclude=__pycache__ --exclude='*.pyc' -cf - hq) | (cd "$STAGE" && tar -xf -)
  (cd "$STAGE" && tar -cf - .) | docker exec -i -u "$DOCKER_USER" "$DOCKER" \
    sh -c 'rm -rf "$1" && mkdir -p "$1" && tar -C "$1" -xf -' sh "$INNER"
  if [ "$MODE" = uninstall ]; then
    set -- --uninstall
  elif [ "$HAVE_HOST" = 1 ] && [ "$HAVE_EDGE_DIR" = 0 ]; then
    set -- "$@" --edge-dir "$INNER/edge-out"
  fi
  rc=0
  docker exec -u "$DOCKER_USER" "$DOCKER" sh "$INNER/install.sh" "$@" || rc=$?
  if [ "$rc" = 0 ] && [ "$HAVE_EDGE_DIR" = 0 ] && docker exec "$DOCKER" test -d "$INNER/edge-out"; then
    docker cp "$DOCKER:$INNER/edge-out/." "$PWD/"
    say ""
    say "Copied the Caddy files out of the container into $PWD (use these paths in the steps above)."
  fi
  docker exec -u "$DOCKER_USER" "$DOCKER" rm -rf "$INNER" || true
  exit "$rc"
fi

# ---- Hermes home ------------------------------------------------------------------------------
HOME_DIR=${HERMES_HOME:-${HOME:?}/.hermes}
[ -d "$HOME_DIR" ] || die "no Hermes home at $HOME_DIR (set HERMES_HOME, or run hermes once first)"
HOME_DIR=$(CDPATH='' cd -- "$HOME_DIR" && pwd)
# N6: nothing this installer runs writes Python bytecode (the kit is copied without __pycache__, and
# a dry-run of setup must leave no runtime files under plugins/hq). Hermes core may still log.
PYTHONDONTWRITEBYTECODE=1
export PYTHONDONTWRITEBYTECODE
parent=$(dirname -- "$HOME_DIR")
if [ "$(basename -- "$parent")" = profiles ] && [ -f "$(dirname -- "$parent")/config.yaml" ]; then
  HOME_DIR=$(dirname -- "$parent")   # a profile home: the connector lives in the root
fi
ROOT=$HOME_DIR
STATE_DIR=$ROOT/.hq-install
STATE=$STATE_DIR/state
export HERMES_HOME="$ROOT"

hermes_cmd() { $HERMES "$@"; }

targets() {  # "<relative dir>" per home: "." then profiles/<name>
  say "."
  if [ -d "$ROOT/profiles" ]; then
    for d in "$ROOT"/profiles/*/; do
      [ -d "$d" ] || continue
      name=$(basename -- "$d")
      case $name in .*) continue ;; esac
      [ -f "$d/config.yaml" ] && say "profiles/$name"
    done
  fi
  return 0
}

# ---- uninstall ----------------------------------------------------------------------------------
if [ "$MODE" = uninstall ]; then
  [ -f "$STATE" ] || die "nothing to uninstall: no install record at $STATE"
  # Root had no connector before the kit: take it out of plugins.enabled while it still resolves.
  if grep -q '^orig \. none$' "$STATE"; then
    hermes_cmd plugins disable hq >/dev/null 2>&1 || say "note: \`hermes plugins disable hq\` failed; remove hq from plugins.enabled by hand"
  fi
  while read -r kind rel prev; do
    [ "$kind" = orig ] || continue
    if [ "$rel" = . ]; then dst=$ROOT/plugins/hq; else dst=$ROOT/$rel/plugins/hq; fi
    rm -rf "$dst"
    if [ "$prev" != none ] && [ -e "$prev" ]; then
      mv "$prev" "$dst"
      say "restored $dst (the copy that was there before the kit)"
    else
      say "removed  $dst"
    fi
  done < "$STATE"
  rm -rf "$STATE_DIR"
  say ""
  say "The connector files are uninstalled. Not touched:"
  say "  - config.yaml changes made by \`hermes hq setup --apply\`. Its backups are next to each file:"
  found=0
  for rel in $(targets); do
    for b in "$ROOT/$rel"/config.yaml.bak-hq-*; do
      [ -e "$b" ] && { say "      $b"; found=1; }
    done
  done
  [ "$found" = 1 ] || say "      (none found)"
  say "  - $ROOT/hq (device table and audit log). Archive or delete it yourself."
  say "  - the Caddy site file for the HQ hostname: remove it and reload Caddy."
  say "Restart the Hermes dashboard to unload the connector."
  exit 0
fi

# ---- version gate -------------------------------------------------------------------------------
command -v "$HERMES" >/dev/null 2>&1 || die "\`$HERMES\` is not on PATH (use --hermes CMD)"
vline=$(hermes_cmd --version 2>/dev/null | head -n 1) || vline=""
# "Hermes Agent v0.23.2 (2026.11.16) ...": the version is the first "v<x.y.z>" after the name.
ver=$(printf '%s\n' "$vline" | sed -n 's/^.*[Hh]ermes[^0-9]* v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*$/\1/p')
in_range=0
if [ -n "$ver" ]; then
  oldifs=$IFS; IFS=.; set -- $ver "$@"; IFS=$oldifs
  maj=$1 min=$2 pat=$3; shift 3
  if [ "$maj" -gt "$MIN_MAJOR" ] || { [ "$maj" -eq "$MIN_MAJOR" ] && { [ "$min" -gt "$MIN_MINOR" ] || { [ "$min" -eq "$MIN_MINOR" ] && [ "$pat" -ge "$MIN_PATCH" ]; }; }; }; then
    if [ "$maj" -lt "$MAX_MAJOR" ] || { [ "$maj" -eq "$MAX_MAJOR" ] && [ "$min" -lt "$MAX_MINOR" ]; }; then
      in_range=1
    fi
  fi
fi
if [ "$in_range" != 1 ]; then
  die "this Hermes is version ${ver:-unknown}; the HQ connector supports Hermes $RANGE_TEXT only.
Install a Hermes release in that range (for example 0.23.2), then run this again. Nothing was changed." 3
fi
say "Hermes $ver: supported ($RANGE_TEXT)"

# ---- copy ---------------------------------------------------------------------------------------
[ -f "$SRC/plugin.yaml" ] || die "no connector at $SRC; run this from a checkout of the HQ repo"
[ -f "$ALLOWLIST" ] || die "no edge allowlist next to the connector ($ALLOWLIST)"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
touch "$STATE"
STAGE=$(mktemp -d "$STATE_DIR/stage.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
(cd "$KIT" && tar --exclude=__pycache__ --exclude='*.pyc' -cf - hq) | (cd "$STAGE" && tar -xf -)
mkdir -p "$STAGE/hq/edge"
cp "$ALLOWLIST" "$STAGE/hq/edge/00-hq-allowlist.caddy"
TS=$(date -u +%Y%m%dT%H%M%SZ)

changed=0
for rel in $(targets); do
  if [ "$rel" = . ]; then dir=$ROOT/plugins; else dir=$ROOT/$rel/plugins; fi
  dst=$dir/hq
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    if [ ! -L "$dst" ] && diff -r -x __pycache__ -x '*.pyc' "$STAGE/hq" "$dst" >/dev/null 2>&1; then
      # BYO-10 / Anton N5: the files match, but their modes may have drifted since: re-apply.
      chmod -R u+rwX,go-w "$dst" || die "cannot reset the modes of $dst (is every file in it yours?). Fix it: chmod -R go-w $dst"
      say "up to date: $dst"
      grep -q "^orig $rel " "$STATE" || say "orig $rel none" >> "$STATE"
      continue
    fi
    bak=$STATE_DIR/backups/$TS/$rel
    i=1
    while [ -e "$bak/hq" ]; do bak=$STATE_DIR/backups/$TS.$i/$rel; i=$((i + 1)); done
    mkdir -p "$bak"
    mv "$dst" "$bak/hq"
    grep -q "^orig $rel " "$STATE" || say "orig $rel $bak/hq" >> "$STATE"
    say "backup:  $bak/hq"
  else
    grep -q "^orig $rel " "$STATE" || say "orig $rel none" >> "$STATE"
  fi
  mkdir -p "$dir"
  rm -rf "$dir/.hq-new"
  cp -R "$STAGE/hq" "$dir/.hq-new"
  # BYO-10: whoever can write plugins/hq replaces the auth provider. Owned by us (cp), and no
  # group/world write bit whatever the umask.
  chmod -R u+rwX,go-w "$dir/.hq-new"
  mv "$dir/.hq-new" "$dst"
  say "installed: $dst"
  changed=1
done
[ "$changed" = 1 ] || say "The connector is already installed and up to date."

hermes_cmd plugins enable hq >/dev/null || die "\`hermes plugins enable hq\` failed (see above)"
say "hq plugin enabled in $ROOT/config.yaml (fail-closed until setup is applied)"

if [ "$HAVE_HOST" = 1 ]; then
  say ""
  hermes_cmd hq setup "$@"
else
  say ""
  say "Next: hermes hq setup --host <your HQ hostname>     (a dry-run; add --apply to write)"
  say "Later, run \`hermes hq pair\` yourself at a real terminal."
fi
