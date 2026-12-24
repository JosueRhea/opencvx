#!/bin/sh
# Brings the nodes of compose.yaml to what is checked out here, one after the other, while the others serve.
# What it is given goes to `docker compose up`: with --force-recreate it restarts nodes that have not changed.
set -eu
cd "$(dirname "$0")"
docker compose build opencvx-1
for node in $(docker compose config --services | grep '^opencvx-' | sort); do
  # Stops the old one, which finishes what it does, and waits until the new one is well.
  docker compose up -d --no-deps --wait --wait-timeout 600 "$@" "$node"
  # The load balancer looks every second.
  sleep 3
done
docker compose up -d
