#!/bin/sh
# Copies what Postgres has archived from the database machines to this one, which should be somewhere else. Uses ssh and rsync.
#   deploy/machines/backup.sh DIRECTORY HOST...            every few minutes: what is newer than this is lost with both databases
#   BASE=1 deploy/machines/backup.sh DIRECTORY HOST...     daily: takes a base backup first, and keeps the newest KEEP (7) of them
# Restore with deploy/machines/restore.sh. docs/backup.md has the rest.
set -eu
to=$1; shift
mkdir -p "$to/base" "$to/wal"
if [ -n "${BASE:-}" ]; then
  # The first machine whose Postgres answers will do, a standby as well.
  for from; do ssh "$from" docker exec postgres pg_isready -q -h 127.0.0.1 && break; done
  ssh "$from" docker exec -i postgres sh -eu <<'IN'
    rm -rf /backup/base/*
    PGPASSWORD=$PATRONI_REPLICATION_PASSWORD pg_basebackup -h "${PATRONI_POSTGRESQL_CONNECT_ADDRESS%:*}" -U "$PATRONI_REPLICATION_USERNAME" -D /backup/base/part -F tar -z -X stream -c fast
    # It has a name when it is complete: the first moment that it can restore.
    mv /backup/base/part "/backup/base/$(date -u -d '+1 second' +%Y%m%dT%H%M%SZ)"
IN
  # Under another name until it is whole here too.
  rm -rf "$to/part" && rsync -a "$from:/srv/backup/base/" "$to/part/" && mv "$to"/part/*Z "$to/base/" && rmdir "$to/part"
  ls -d "$to"/base/*Z | sort -r | tail -n +$((${KEEP:-7} + 1)) | xargs -r rm -rf
  # For the node_exporter of this machine, with --collector.textfile.directory.
  mkdir -p "$to/metrics" && echo "opencvx_backup_finished_seconds $(date +%s)" >"$to/metrics/part" && mv "$to/metrics/part" "$to/metrics/backup.prom"
fi
failed=0
for from; do
  # A machine that is away has nothing that the other one did not archive as well.
  rsync -a --ignore-existing --exclude '*.part' "$from:/srv/backup/wal/" "$to/wal/" || failed=$((failed + 1))
  # They keep a week, for when this machine is away.
  ssh "$from" find /srv/backup/wal -type f -mtime +7 -delete || true
done
[ $failed -lt $# ] || { echo "nothing could be copied" >&2; exit 1; }
# The log from before the oldest backup is of no use to anybody.
oldest=$(ls -d "$to"/base/*Z 2>/dev/null | sort | head -1)
[ -z "$oldest" ] && exit
first=$(tar -xzOf "$oldest/base.tar.gz" backup_label | sed -n 's/^START WAL LOCATION: .*(file \(.*\))$/\1/p')
# The first 8 digits are the timeline, which does not count here.
for f in "$to"/wal/*; do name=${f##*/}; case $name in *.history) ;; *) [ "$(expr substr "$name" 9 16)" \< "$(expr substr "$first" 9 16)" ] && rm "$f" ;; esac; done
echo "$(ls "$to/base" | tail -1) and $(ls "$to/wal" | wc -l) pieces of log, $(du -sh "$to" | cut -f1)"
