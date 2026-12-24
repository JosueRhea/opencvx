#!/bin/sh
# Fills the empty database of a new cluster from a backup.
#   COMPOSE_PROJECT_NAME=NEW deploy/restore.sh DIRECTORY [TIME]
# DIRECTORY has `base` and `wal`, as backup.sh and Postgres left them. Without a TIME, such as
# '2026-12-23 11:00:00+00', it restores everything that was archived. Start the cluster afterwards with `docker compose up -d`.
set -eu
from=$(cd "$1" && pwd)
cd "$(dirname "$0")"
docker compose run --rm --no-deps -T -v "$from:/from:ro" -e FROM=/from -e BACKUP=/backup -e TIME="${2:-}" --entrypoint sh postgres -s <pg-restore.sh
