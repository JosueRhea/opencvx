#!/bin/sh
# The development Postgres, shared by every agent: 127.0.0.1:54329, user opencvx, no password.
#   scripts/pg.sh start|stop|url      data lives in ~/.cache/opencvx/pg, outside every worktree
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
bin=$(echo "$root"/conformance/node_modules/@embedded-postgres/*/native/bin)
data=${OPENCVX_PG_DATA:-$HOME/.cache/opencvx/pg}
case "${1:-start}" in
start)
  if "$bin/pg_ctl" -D "$data" status >/dev/null 2>&1; then
    # Its programs belong to the worktree that started it. Without them it answers, but can no longer load anything.
    [ -x "$(ps -o args= -p "$(head -1 "$data/postmaster.pid")" | cut -d' ' -f1)" ] && { echo "already running"; exit 0; }
    "$bin/pg_ctl" -D "$data" -w -m fast stop >/dev/null
  fi
  [ -f "$data/PG_VERSION" ] || { mkdir -p "$data"; "$bin/initdb" -D "$data" -U opencvx -A trust -E UTF8 --locale=C >/dev/null; }
  "$bin/pg_ctl" -D "$data" -w -l "$data/server.log" \
    -o "-p 54329 -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c max_connections=1000" start >/dev/null
  echo "started" ;;
stop) "$bin/pg_ctl" -D "$data" -m fast stop ;;
url) echo "postgres://opencvx@127.0.0.1:54329/postgres" ;;
esac
