#!/bin/sh
# Fills the empty database of a new cluster from a backup.
#   COMPOSE_PROJECT_NAME=NEW deploy/restore.sh DIRECTORY [TIME]
# DIRECTORY has `base` and `wal`, as backup.sh and Postgres left them. Without a TIME, such as
# '2026-12-23 11:00:00+00', it restores everything that was archived. Start the cluster afterwards with `docker compose up -d`.
set -eu
from=$(cd "$1" && pwd)
cd "$(dirname "$0")"
docker compose run --rm --no-deps -T -v "$from:/from:ro" -e TIME="${2:-}" --entrypoint sh postgres -eu -c '
  [ -z "$(ls -A "$PGDATA" 2>/dev/null)" ] || { echo "there is a database already; restore into a new cluster" >&2; exit 1; }
  # The newest backup that had ended by then.
  limit=$([ -z "$TIME" ] && echo 9 || date -u -d "$TIME" +%Y%m%dT%H%M%SZ)
  base=$(ls -d /from/base/*Z | sort | awk -F/ -v t="$limit" "\$NF <= t" | tail -1)
  [ -n "$base" ] || { echo "no backup is older than $TIME" >&2; exit 1; }
  echo "from $base"
  mkdir -p "$PGDATA" && chmod 700 "$PGDATA"
  tar -xzf "$base/base.tar.gz" -C "$PGDATA"
  tar -xzf "$base/pg_wal.tar.gz" -C "$PGDATA/pg_wal"
  mkdir -p /backup/wal
  cp -n /from/wal/* /backup/wal/
  chown -R postgres:postgres "$PGDATA" /backup
  {
    echo "restore_command = '\''cp /backup/wal/%f %p'\''"
    [ -z "$TIME" ] || echo "recovery_target_time = '\''$TIME'\''"
    echo "recovery_target_action = promote"
  } >>"$PGDATA/postgresql.auto.conf"
  touch "$PGDATA/recovery.signal"'
