#!/bin/sh
# Copies the backups of this server to an S3-compatible store, such as Cloudflare R2, every five minutes. docs/backup.md has the rest.
#   sudo sh /opt/opencvx/current/share/offsite.sh ENDPOINT BUCKET                  asks for the key, and begins
#   sudo sh /opt/opencvx/current/share/offsite.sh ENDPOINT BUCKET get DIRECTORY    brings everything back, for restore.sh, also on another server
set -eu
umask 077
etc=/etc/opencvx/offsite.env from=/var/backups/opencvx metrics=/var/backups/opencvx/metrics
die() { echo "opencvx: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run it as root, with sudo"
# The files never change once they have their name, so their size says enough.
copy() { rclone copy --size-only --fast-list --retries 2 --exclude '*.part' --exclude 'part/**' "$@"; }
load() { set -a; . "$1"; set +a; }

case "${1:-}" in
run)
  load "$etc"
  # The log after the backup that needs it.
  copy "$from/base" "away:$OFFSITE_BUCKET/base"
  copy "$from/wal" "away:$OFFSITE_BUCKET/wal"
  # The time in the list is that of the copy, and saves a question about each file.
  # What is older than a month goes, but only while there are new backups. The log stays longer than the backups that need it.
  now=$(date +%s)
  made=$(sed -n 's/^opencvx_backup_finished_seconds //p' "$metrics/backup.prom" 2>/dev/null || true)
  if [ $((now - ${made:-0})) -lt 172800 ]; then
    rclone delete --use-server-modtime --min-age 30d "away:$OFFSITE_BUCKET/base"
    rclone delete --use-server-modtime --min-age 31d "away:$OFFSITE_BUCKET/wal"
  fi
  umask 022
  echo "opencvx_offsite_finished_seconds $now" >"$metrics/part-offsite" && mv "$metrics/part-offsite" "$metrics/offsite.prom"
  ;;
https://* | http://*)
  [ -n "${2:-}" ] || die "say the name of the bucket"
  if [ -z "${OFFSITE_KEY:-}" ]; then printf 'Access key ID: '; read -r OFFSITE_KEY; fi
  if [ -z "${OFFSITE_SECRET:-}" ]; then
    printf 'Secret access key: '; stty -echo 2>/dev/null || true; read -r OFFSITE_SECRET; stty echo 2>/dev/null || true; echo
  fi
  case "$OFFSITE_KEY$OFFSITE_SECRET$1$2" in *[!A-Za-z0-9/+=:._-]*) die "there is something in the key or the address that does not belong there" ;; esac
  dpkg-query -W rclone >/dev/null 2>&1 || { export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1; apt-get update -qq; apt-get install -y -qq --no-install-recommends rclone >/dev/null; }
  # NO_HEAD: R2 refuses the question that rclone asks after each upload, for a version. It has compared the checksum by then.
  cat >"$etc.new" <<-ENV
	OFFSITE_BUCKET=$2
	RCLONE_CONFIG_AWAY_TYPE=s3
	RCLONE_CONFIG_AWAY_PROVIDER=Other
	RCLONE_CONFIG_AWAY_ENDPOINT=$1
	RCLONE_CONFIG_AWAY_REGION=auto
	RCLONE_CONFIG_AWAY_ACCESS_KEY_ID=$OFFSITE_KEY
	RCLONE_CONFIG_AWAY_SECRET_ACCESS_KEY=$OFFSITE_SECRET
	RCLONE_CONFIG_AWAY_NO_CHECK_BUCKET=true
	RCLONE_CONFIG_AWAY_NO_HEAD=true
	RCLONE_CONFIG=/dev/null
	ENV
  if [ "${3:-}" = get ]; then
    load "$etc.new"
    rm "$etc.new"
    [ -n "${4:-}" ] || die "say into which directory"
    mkdir -p "$4"
    copy "away:$2" "$4"
    [ -d "$4/base" ] || die "there are no backups in $2"
    echo "Everything is in $4. Now: sh ${0%/*}/restore.sh $4"
    exit 0
  fi
  # Backups of two servers in one place would be mixed up, and a restore would take the newest of either.
  me=$(sha256sum /etc/machine-id | cut -c1-16)
  (load "$etc.new"; whose=$(rclone lsf "away:$2" | grep '^server-' || true)
    [ "${whose:-server-$me}" = "server-$me" ] && { [ -n "$whose" ] || [ -z "$(rclone lsf "away:$2")" ]; }) ||
    { rm "$etc.new"; die "$2 cannot be read, or has something else in it. Take an empty bucket. To bring back what is there: offsite.sh $1 $2 get DIRECTORY"; }
  (load "$etc.new"; echo "$me" | rclone rcat "away:$2/server-$me") || { rm "$etc.new"; die "nothing can be written to $2. The key needs \"Object Read & Write\" for it"; }
  mv "$etc.new" "$etc"
  sh "$0" run
  systemctl enable -q --now opencvx-offsite.timer
  load "$etc"
  echo "$(rclone size "away:$2" | tr '\n' ' ')are in $2. From now on every five minutes."
  ;;
*) die "say where to, such as: offsite.sh https://ACCOUNT_ID.r2.cloudflarestorage.com BUCKET" ;;
esac
