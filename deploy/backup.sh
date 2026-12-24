#!/bin/sh
# Takes a base backup of the Postgres in compose.yaml. Together with the log that Postgres archives all the
# time, it restores any moment from its end on. See docs/backup.md; copy the volume to another machine.
#   deploy/backup.sh         keeps the newest 7
#   KEEP=30 deploy/backup.sh
set -eu
cd "$(dirname "$0")"
docker compose exec -T -u postgres -e PGUSER=opencvx -e KEEP="${KEEP:-7}" postgres sh -s <pg-backup.sh
