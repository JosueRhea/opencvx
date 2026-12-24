#!/bin/sh
# On a database machine: makes the first primary of a new cluster from what backup.sh has copied. Start Patroni afterwards.
#   deploy/machines/restore.sh DIRECTORY [TIME]        TIME such as '2026-12-23 11:00:00+00'; without it, everything
# /srv/data must be empty here and on the other machine, and etcd must have forgotten the old cluster: docs/backup.md.
set -eu
from=$(cd "$1" && pwd)
[ ! -e /srv/data/data ] || { echo "there is a database in /srv/data already; move it away first" >&2; exit 1; }
mkdir -p /srv/data /srv/backup/wal /srv/backup/base
chown -R 999:999 /srv/data /srv/backup
docker run --rm -i -v "$from:/from:ro" -v /srv/data:/var/lib/postgresql -e TIME="${2:-}" --entrypoint bash opencvx-postgres -eu <<'IN'
  # The newest backup that had ended by then.
  limit=$([ -z "$TIME" ] && echo 9 || date -u -d "$TIME" +%Y%m%dT%H%M%SZ)
  base=$(ls -d /from/base/*Z | sort | awk -F/ -v t="$limit" '$NF <= t' | tail -1)
  [ -n "$base" ] || { echo "no backup is older than $TIME" >&2; exit 1; }
  echo "from $base"
  data=/var/lib/postgresql/data
  mkdir -m 700 $data
  tar -xzf "$base/base.tar.gz" -C $data
  tar -xzf "$base/pg_wal.tar.gz" -C $data/pg_wal
  # Patroni writes these again.
  [ ! -f $data/postgresql.base.conf ] || mv $data/postgresql.base.conf $data/postgresql.conf
  rm -f $data/standby.signal $data/patroni.dynamic.json
  echo "local all all trust" >$data/pg_hba.conf
  touch $data/recovery.signal
  # Reaches the wanted moment, begins a new timeline there, and stops.
  bin=/usr/lib/postgresql/18/bin
  $bin/pg_ctl -D $data -w -t 86400 -l /tmp/log -o "-c listen_addresses='' -c max_connections=320 -c max_wal_senders=8 -c archive_mode=off -c hba_file=$data/pg_hba.conf -c restore_command='cp /from/wal/%f %p' -c recovery_target_action=promote ${TIME:+-c recovery_target_time='$TIME'}" start || { tail -20 /tmp/log >&2; exit 1; }
  until [ "$(psql -h /var/run/postgresql -U postgres -Atc 'SELECT pg_is_in_recovery()')" = f ]; do sleep 0.5; done
  grep -E 'recovery stopping|last completed' /tmp/log || true
  $bin/pg_ctl -D $data -w -t 600 stop >/dev/null
IN
echo "restored; now start Patroni here, then on the other machine, and restart all nodes"
