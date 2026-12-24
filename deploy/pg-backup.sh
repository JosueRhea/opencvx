# Run by backup.sh in the container of Postgres, or by opencvx-backup.service, as the user postgres.
#   BACKUP: where base/ and wal/ are     KEEP: how many of the newest stay
set -eu
cd "${BACKUP:-/backup}"
mkdir -p base metrics
rm -rf base/part
pg_basebackup -D base/part -F tar -z -X stream -c fast
sync
# It has a name when it is complete: the first moment that it can restore.
name=$(date -u -d "+1 second" +%Y%m%dT%H%M%SZ)
mv base/part "base/$name"
(cd base && ls -d *Z | sort -r | tail -n +$((${KEEP:-7} + 1)) | xargs -r rm -rf)
# The log from before the oldest backup is of no use to anybody.
first=$(tar -xzOf "base/$(ls base | grep 'Z$' | sort | head -1)/base.tar.gz" backup_label | sed -n "s/^START WAL LOCATION: .*(file \(.*\))$/\1/p")
pg_archivecleanup -x .gz wal "$first"
echo "opencvx_backup_finished_seconds $(date +%s)" >metrics/part && mv metrics/part metrics/backup.prom
echo "$name $(du -sh "base/$name" | cut -f1)"
