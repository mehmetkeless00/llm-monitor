#!/usr/bin/env bash
# Runs a private PostgreSQL cluster in .local/pg, for development without Docker.
# It listens on 127.0.0.1 only and never touches other clusters on the machine.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PGPORT_LOCAL:-5545}"
DATA=".local/pg"
SOCKETS="/tmp"

find_bin() {
  local dir
  for dir in "${PG_BIN:-}" /Library/PostgreSQL/*/bin /opt/homebrew/opt/postgresql@1[5-9]/bin /usr/lib/postgresql/*/bin; do
    [ -n "$dir" ] && [ -x "$dir/initdb" ] && { echo "$dir"; return; }
  done
  command -v initdb >/dev/null && { dirname "$(command -v initdb)"; return; }
  echo "PostgreSQL 15+ not found. Install it, set PG_BIN, or use docker compose." >&2
  exit 1
}
BIN="$(find_bin)"

case "${1:-}" in
  start)
    if [ ! -d "$DATA" ]; then
      mkdir -p .local
      "$BIN/initdb" -D "$DATA" -U llm_monitor --auth=trust --encoding=UTF8 --locale=C >/dev/null
      cat >> "$DATA/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
shared_buffers = 64MB
max_connections = 60
max_wal_size = 128MB
min_wal_size = 32MB
timezone = 'UTC'
CONF
    fi
    if ! "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      "$BIN/pg_ctl" -D "$DATA" -o "-p $PORT -k $SOCKETS" -l .local/pg.log -w start >/dev/null
    fi
    for db in llm_monitor llm_monitor_test llm_monitor_e2e; do
      "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U llm_monitor -d postgres -tAc "select 1 from pg_database where datname='$db'" | grep -q 1 \
        || "$BIN/createdb" -h 127.0.0.1 -p "$PORT" -U llm_monitor "$db"
    done
    echo "PostgreSQL is running on 127.0.0.1:$PORT"
    ;;
  stop) "$BIN/pg_ctl" -D "$DATA" -m fast stop ;;
  status) "$BIN/pg_ctl" -D "$DATA" status ;;
  psql) shift; exec "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U llm_monitor "${@:-llm_monitor}" ;;
  *) echo "usage: scripts/pg.sh start|stop|status|psql [db]" >&2; exit 2 ;;
esac
