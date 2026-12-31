#!/bin/sh
# Prepares a fresh checkout or worktree. Safe to run again.
# The references are downloaded once per machine, to ~/.cache/opencvx/ref (or $OPENCVX_REF).
set -eu
cd "$(dirname "$0")/.."
ref=${OPENCVX_REF:-$HOME/.cache/opencvx/ref}
mkdir -p .ref "$ref"
fetch() { # name url commit
  if [ "$(git -C "$ref/$1" rev-parse HEAD 2>/dev/null)" != "$3" ]; then
    git init -q "$ref/$1"
    git -C "$ref/$1" fetch -q --depth 1 "$2" "$3"
    git -C "$ref/$1" checkout -q FETCH_HEAD
  fi
  [ -e ".ref/$1" ] || ln -sfn "$ref/$1" ".ref/$1"
}
fetch convex-backend https://github.com/get-convex/convex-backend 0de5c9845ed6ae53b6278264897c6a8768b75962
fetch blood https://github.com/anomalyco/blood c3b7430d145ebedb7248e0b92a86780d14c8c211
[ -d conformance/node_modules ] || (cd conformance && npm ci --silent)
[ native/build/libjsx.dylib -nt native/jsx.cpp ] 2>/dev/null || [ native/build/libjsx.so -nt native/jsx.cpp ] 2>/dev/null || sh native/build.sh
echo "ready"
