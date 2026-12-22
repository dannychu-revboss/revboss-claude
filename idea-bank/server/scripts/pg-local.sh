#!/usr/bin/env bash
# Throwaway local PostgreSQL for development and tests. Not for production.
# Uses the system PostgreSQL binaries (16+). Data lives in ./.pgdata (git-ignored).
# Any other Postgres works too: set ADMIN_DATABASE_URL and skip this script.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PGPORT_LOCAL:-54329}"
DATA="$PWD/.pgdata"
BIN="${PG_BIN:-$(pg_config --bindir 2>/dev/null || true)}"
[ -x "$BIN/initdb" ] || BIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
[ -x "$BIN/initdb" ] || { echo "PostgreSQL server binaries not found; set PG_BIN"; exit 1; }
run() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
case "${1:-start}" in
  start)
    if [ ! -f "$DATA/PG_VERSION" ]; then
      mkdir -p "$DATA"; [ "$(id -u)" = 0 ] && chown postgres "$DATA"
      run "$BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 --locale=C.UTF-8 >/dev/null
    fi
    if run "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then echo "already running on $PORT"; exit 0; fi
    run "$BIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1 -c timezone=UTC" -w start >/dev/null
    for db in idea_bank idea_bank_test; do
      "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -tAc "select 1 from pg_database where datname='$db'" | grep -q 1 \
        || "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -qc "create database $db"
    done
    echo "postgres running on 127.0.0.1:$PORT (databases idea_bank, idea_bank_test)";;
  stop) run "$BIN/pg_ctl" -D "$DATA" stop -m fast;;
  *) echo "usage: pg-local.sh start|stop"; exit 1;;
esac
