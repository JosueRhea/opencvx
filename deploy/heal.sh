#!/bin/sh
# Restarts what still runs but does not answer. Docker itself only restarts what has ended. Run it every minute from cron.
# Something stopped by hand stays stopped.
set -eu
cd "$(dirname "$0")"
sick() { docker compose ps --format '{{.Service}} {{.Health}}' | sed -n 's/ unhealthy$//p'; }
again() { echo "$(date -u +%FT%TZ) $1 does not answer, restarting it"; docker compose restart -t "$2" "$1" 2>&1; }
database=0
docker compose exec -T postgres pg_isready -q -U opencvx -h 127.0.0.1 -t 4 </dev/null || database=$?
case $database in
  # One at a time, so that the other can serve.
  0) for node in $(sick | grep '^opencvx-' | head -1); do again "$node" 10; done ;;
  # 1: it reads its log after a crash, which may take long, and a restart would begin that again.
  # Without the database no node is well, and restarting them does not help.
  2) if sick | grep -qx postgres; then again postgres 30; fi ;;
esac
