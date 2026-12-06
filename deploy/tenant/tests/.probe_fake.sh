#!/bin/sh
dir=${FAKE_IPT_DIR:?}
while [ "${1:-}" = "-w" ]; do shift 2; done
op=${1:-}; shift || true
case $op in
  -S) [ -f "$dir/S-$1" ] && { cat "$dir/S-$1"; exit 0; }; exit 1 ;;
  -L) [ -f "$dir/L-$1" ] && { cat "$dir/L-$1"; exit 0; }; exit 1 ;;
  -C) exit 1 ;;
esac
exit 0
