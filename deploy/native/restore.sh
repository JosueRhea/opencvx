#!/bin/sh
# Replaces the database of this server by one from a backup.
#   sh /opt/opencvx/current/share/restore.sh DIRECTORY [TIME]
# DIRECTORY has `base` and `wal`, such as a copy of /var/backups/opencvx. Without a TIME, such as '2026-12-23 11:00:00+00', it
# restores everything that was archived. The database that was here is kept beside the new one.
set -eu
here=$(dirname "$0") kept=$(date -u +%Y%m%dT%H%M%SZ)
FROM=$(cd "$1" && pwd) TIME=${2:-} BACKUP=/var/backups/opencvx PGDATA=/var/lib/postgresql/18/opencvx
export FROM TIME BACKUP PGDATA
[ "$(id -u)" = 0 ] || { echo "run it as root" >&2; exit 1; }
[ "$FROM" != "$BACKUP" ] || { echo "copy $BACKUP somewhere else first: the restored database begins a new one there" >&2; exit 1; }
systemctl stop opencvx-heal.timer opencvx-backup.timer opencvx@1 opencvx@2 postgresql@18-opencvx
mv "$PGDATA" "$PGDATA.$kept"
mv "$BACKUP" "$BACKUP.$kept"
back() { echo "nothing was restored, and the old database is back" >&2; rm -rf "$PGDATA" "$BACKUP"; mv "$PGDATA.$kept" "$PGDATA"; mv "$BACKUP.$kept" "$BACKUP"; systemctl start postgresql@18-opencvx opencvx@1 opencvx@2 opencvx-heal.timer opencvx-backup.timer; exit 1; }
install -d -m 700 -o postgres -g postgres "$PGDATA" "$BACKUP" "$BACKUP/base"
sh "$here/pg-restore.sh" || back
systemctl start postgresql@18-opencvx
port=$(pg_lsclusters -h | awk '$1 == 18 && $2 == "opencvx" { print $3 }')
sql() { runuser -u postgres -- psql -qAt -v ON_ERROR_STOP=1 -p "$port" "$@"; }
until [ "$(sql -c 'SELECT pg_is_in_recovery()')" = f ]; do sleep 1; done
# The password is that of the backup, which may be of another server.
password=$(sed -n 's|^OPENCVX_DB=postgres://opencvx:\([^@]*\)@.*|\1|p' /etc/opencvx/env)
printf "SET log_statement = 'none';\nALTER ROLE opencvx PASSWORD '%s';\n" "$password" | sql
systemctl start opencvx@1 opencvx@2 opencvx-heal.timer opencvx-backup.timer
echo "Restored. When all is well, remove $PGDATA.$kept and $BACKUP.$kept"
