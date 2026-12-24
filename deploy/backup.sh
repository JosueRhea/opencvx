#!/bin/sh
# Takes a base backup of the Postgres in compose.yaml. Together with the log that Postgres archives all the
# time, it restores any moment from its end on. See docs/backup.md; copy the volume to another machine.
#   deploy/backup.sh         keeps the newest 7
#   KEEP=30 deploy/backup.sh
set -eu
cd "$(dirname "$0")"
docker compose exec -T -u postgres postgres sh -eu -c '
  mkdir -p /backup/base
  rm -rf /backup/base/part
  pg_basebackup -U opencvx -D /backup/base/part -F tar -z -X stream -c fast
  sync
  # It has a name when it is complete: the first moment that it can restore.
  name=$(date -u -d "+1 second" +%Y%m%dT%H%M%SZ)
  mv /backup/base/part "/backup/base/$name"
  cd /backup/base
  ls -d *Z | sort -r | tail -n +$(($1 + 1)) | xargs -r rm -rf
  # The log from before the oldest backup is of no use to anybody.
  first=$(tar -xzOf "$(ls -d *Z | sort | head -1)/base.tar.gz" backup_label | sed -n "s/^START WAL LOCATION: .*(file \(.*\))$/\1/p")
  pg_archivecleanup /backup/wal "$first"
  mkdir -p /backup/metrics
  echo "opencvx_backup_finished_seconds $(date +%s)" >/backup/metrics/part && mv /backup/metrics/part /backup/metrics/backup.prom
  echo "$name $(du -sh "$name" | cut -f1)"' sh "${KEEP:-7}"
