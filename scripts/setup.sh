#!/bin/sh
# Prepares a fresh checkout or worktree. Safe to run again.
#   REF_FROM=DIR  link existing clones of the references instead of downloading them
set -eu
cd "$(dirname "$0")/.."
mkdir -p .ref
fetch() { # name url commit
  [ -e ".ref/$1" ] && return
  if [ -n "${REF_FROM:-}" ] && [ -d "$REF_FROM/$1" ]; then ln -s "$REF_FROM/$1" ".ref/$1"; return; fi
  git init -q ".ref/$1"
  git -C ".ref/$1" fetch -q --depth 1 "$2" "$3"
  git -C ".ref/$1" checkout -q FETCH_HEAD
}
fetch convex-backend https://github.com/get-convex/convex-backend 0de5c9845ed6ae53b6278264897c6a8768b75962
fetch blood https://github.com/anomalyco/blood cf096555a054701c0343a079848ad82d44d8d6e4
[ -d conformance/node_modules ] || (cd conformance && npm ci --silent)
[ native/build/libjsx.dylib -nt native/jsx.cpp ] 2>/dev/null || [ native/build/libjsx.so -nt native/jsx.cpp ] 2>/dev/null || sh native/build.sh
echo "ready"
