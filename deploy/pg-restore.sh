# Fills an empty PGDATA from a backup. Run by restore.sh in a container of Postgres, or by native/restore.sh.
#   FROM: has base/ and wal/     TIME: a moment, or empty for everything     BACKUP: where the new log is archived
set -eu
[ -z "$(ls -A "$PGDATA" 2>/dev/null)" ] || { echo "there is a database already; restore into a new cluster" >&2; exit 1; }
# The newest backup that had ended by then.
limit=$([ -z "$TIME" ] && echo 9 || date -u -d "$TIME" +%Y%m%dT%H%M%SZ)
base=$(ls -d "$FROM"/base/*Z | sort | awk -F/ -v t="$limit" '$NF <= t' | tail -1)
[ -n "$base" ] || { echo "no backup is older than $TIME" >&2; exit 1; }
echo "from $base"
mkdir -p "$PGDATA" && chmod 700 "$PGDATA"
tar -xzf "$base/base.tar.gz" -C "$PGDATA"
tar -xzf "$base/pg_wal.tar.gz" -C "$PGDATA/pg_wal"
mkdir -p "$BACKUP/wal"
cp -n "$FROM"/wal/* "$BACKUP/wal/"
chown -R postgres:postgres "$PGDATA" "$BACKUP"
{
  echo "restore_command = 'if test -f $BACKUP/wal/%f.gz; then gzip -dc $BACKUP/wal/%f.gz >%p; else cp $BACKUP/wal/%f %p; fi'"
  [ -z "$TIME" ] || echo "recovery_target_time = '$TIME'"
  echo "recovery_target_action = promote"
} >>"$PGDATA/postgresql.auto.conf"
touch "$PGDATA/recovery.signal"
