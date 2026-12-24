#!/bin/sh
# Fetches DuckDB, the library and its headers, for this machine:   deploy/duckdb.sh DIRECTORY
# It is the project's own build, pinned by checksum.
set -eu
DUCKDB=2.0.1
case "$(uname -s)-$(uname -m)" in
Darwin-arm64) for=osx-arm64 sha=d71e4800350f1135bc3f80a2e5cbcc01e199ca03759edf5a376db308b514b341 ;;
Linux-aarch64 | Linux-arm64) for=linux-arm64 sha=811e8b4d0226f5e531f583aadc798070ffb33b350e3823be563a2ebeb2c68593 ;;
Linux-x86_64) for=linux-amd64 sha=e25502612fed533a243b61f23a2a574daad030e7e88906222a5f0ab30d06769e ;;
*) echo "no build of DuckDB for $(uname -s) on $(uname -m)" >&2; exit 1 ;;
esac
[ "$(cat "$1/.version" 2>/dev/null)" != "$DUCKDB" ] || exit 0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp/duckdb.tgz" "https://github.com/duckdb/duckdb/releases/download/v$DUCKDB/duckdb-shared-libs-$for.tar.gz"
# macOS has no sha256sum, and Debian no shasum.
sum=$( (sha256sum "$tmp/duckdb.tgz" 2>/dev/null || shasum -a 256 "$tmp/duckdb.tgz") | cut -d' ' -f1)
[ "$sum" = "$sha" ] || { echo "duckdb: wrong checksum" >&2; exit 1; }
mkdir -p "$1"
tar -xzf "$tmp/duckdb.tgz" -C "$1"
curl -fsSL --retry 3 -o "$1/LICENSE" "https://raw.githubusercontent.com/duckdb/duckdb/v$DUCKDB/LICENSE"
echo "$DUCKDB" >"$1/.version"
