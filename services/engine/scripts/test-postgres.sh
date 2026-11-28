#!/usr/bin/env bash
# Starts a throwaway PostgreSQL 16 for the identity / isolation integration tests (trust auth, fsync off, NOT for anything but tests).
# Usage: scripts/test-postgres.sh [start|stop]   Env: TEST_PG_PORT (default 5544), TEST_PG_DIR (default /tmp/pgtest)
set -euo pipefail
PORT="${TEST_PG_PORT:-5544}"; DIR="${TEST_PG_DIR:-/tmp/pgtest}"; BIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)"
run() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else bash -c "$*"; fi; }
case "${1:-start}" in
  start) mkdir -p "$DIR"; [ "$(id -u)" = 0 ] && chown postgres "$DIR"
    [ -d "$DIR/data" ] || run "$BIN/initdb -D $DIR/data -A trust -U postgres >/dev/null"
    run "$BIN/pg_ctl -D $DIR/data -o '-p $PORT -c fsync=off -c max_connections=200' -l $DIR/log -w start" || true ;;
  stop) run "$BIN/pg_ctl -D $DIR/data -m fast stop" || true ;;
esac
