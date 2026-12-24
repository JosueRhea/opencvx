#!/bin/sh
# Patroni runs this once, on the first primary of a new cluster.
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$BLOD_PASSWORD" "$1" <<'SQL'
CREATE ROLE blod LOGIN PASSWORD :'pw';
CREATE DATABASE blod OWNER blod;
SQL
