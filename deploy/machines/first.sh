#!/bin/sh
# Patroni runs this once, on the first primary of a new cluster.
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$OPENCVX_PASSWORD" "$1" <<'SQL'
CREATE ROLE opencvx LOGIN PASSWORD :'pw';
CREATE DATABASE opencvx OWNER opencvx;
SQL
