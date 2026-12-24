#!/bin/sh
# Runs a command on Linux, in a container with the compiler, Node.js and this checkout (tracked and new
# files, not what is ignored). Works from macOS and from Linux.
#   deploy/test-linux.sh                                   the full gate
#   deploy/test-linux.sh node cluster-tests/run.mjs        anything else
#   deploy/test-linux.sh --down                            removes the container and its volume
# The walls around actions in Node.js want root, once the container is there:
#   docker exec -u root -e WALLS=network opencvx-test node --test node-executor/test.mjs
# OPENCVX_TEST_NAME names the container and its volume, for a second one. OPENCVX_TEST_CPUS (which ones, default 0-3) and OPENCVX_TEST_MEMORY (default 6g) limit the container. One pair of
# servers at a time (GATE_JOBS) fits into 6 GB, two do not: when something disappears without a word, look at oom_kill in /sys/fs/cgroup/memory.events.
# Between runs the container stays, so that the second run is quick.
set -eu
cd "$(dirname "$0")/.."
name=${OPENCVX_TEST_NAME:-opencvx-test}
if [ "${1:-}" = --down ]; then docker rm -f $name >/dev/null; docker volume rm $name >/dev/null; exit 0; fi
[ $# -gt 0 ] || set -- scripts/gate.sh
if [ -z "$(docker ps -q -f name=^$name\$)" ]; then
  docker rm -f $name >/dev/null 2>&1 || true
  docker build --target test -t $name -f deploy/Dockerfile .
  docker run -d --init --name $name --cpuset-cpus "${OPENCVX_TEST_CPUS:-0-3}" --memory "${OPENCVX_TEST_MEMORY:-6g}" --shm-size 1g --cap-add NET_ADMIN -v $name:/home/opencvx $name >/dev/null
fi
# Files that are gone here must go there too. What Git ignores stays: it is the cache.
git ls-files -co --exclude-standard | sort | docker exec -i $name sh -c 'cd ~/src && cat >~/files.new && { [ ! -f ~/files ] || comm -23 ~/files ~/files.new | xargs -r rm -f; } && mv ~/files.new ~/files'
git ls-files -co --exclude-standard | COPYFILE_DISABLE=1 tar --no-xattrs -cf - -T - | docker exec -i $name tar -xf - -C /home/opencvx/src
docker exec -i -e GATE_JOBS="${GATE_JOBS:-1}" $name sh -eu -c '
  oracle=conformance/.oracle
  if [ ! -x $oracle/convex-local-backend ]; then
    case $(uname -m) in
    aarch64) sha=ec17c8004b06b2406d761a4d8444c2ad1cca41154f7a67e6a4c0163a0f0c41fc ;;
    x86_64) sha=550c44de36b5805f1d9669cbad680ab7415dc1d48ddaa22dce8299f281c7c561 ;;
    esac
    mkdir -p $oracle
    curl -fsSL -o /tmp/o.zip https://github.com/get-convex/convex-backend/releases/download/precompiled-2026-12-23-0de5c98/convex-local-backend-$(uname -m)-unknown-linux-gnu.zip
    echo "$sha  /tmp/o.zip" | sha256sum -c - >/dev/null
    unzip -oq /tmp/o.zip -d $oracle
  fi
  [ -d conformance/node_modules ] || (cd conformance && npm ci --silent)
  scripts/pg.sh start
  [ -d .blood ] || blood pkg fetch
  exec "$@"' sh "$@"
