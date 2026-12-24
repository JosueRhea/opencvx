#!/bin/sh
# Installs what building opencvx on Linux needs beyond the distribution's packages: the Blood compiler
# (to /opt/blood), V8 (to /opt/v8) and DuckDB (to /opt/duckdb, with duckdb.sh beside this). All are the projects' own builds, pinned by checksum. Homebrew
# builds V8 for Linux too, so Linux and macOS run the same version of it.
#   needs: curl, patchelf, glibc 2.38 or newer (V8 was built with that)
set -eu
BLOOD=0.0.22
V8=16.0.141.27
case "$(uname -m)" in
aarch64 | arm64)
  blood_host=linux-arm64 blood_sha=2a40114ff137097ea3910351f8859762712af567d5d4387ccf92ed15071da468
  v8_sha=92a3b21545d470621d904618f322da4fe419ee92f99880ee4bebcfd386a87cd6 ;;
x86_64)
  blood_host=linux-x86_64 blood_sha=f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b
  v8_sha=56c980a27f1395f509cc47194536a4e9cc6222e8f2e089d1580a923c64888edf ;;
*) echo "no build of Blood and V8 for $(uname -m)" >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch() { # file sha256 curl-arguments
  file=$1 sha=$2; shift 2
  curl -fsSL --retry 3 -o "$tmp/$file" "$@"
  echo "$sha  $tmp/$file" | sha256sum -c - >/dev/null || { echo "$file: wrong checksum" >&2; exit 1; }
}
# Homebrew's registry wants a token, and this is the one for everybody.
fetch v8.tgz "$v8_sha" -H "Authorization: Bearer QQ==" "https://ghcr.io/v2/homebrew/core/v8/blobs/sha256:$v8_sha"
fetch blood.tgz "$blood_sha" "https://github.com/anomalyco/blood/releases/download/v$BLOOD/blood-$BLOOD-$blood_host.tar.gz"
"$(dirname "$0")/duckdb.sh" /opt/duckdb
mkdir -p /opt/blood /opt/v8/lib
tar -xzf "$tmp/blood.tgz" -C /opt/blood
tar -xzf "$tmp/v8.tgz" -C "$tmp"
from=$tmp/v8/$V8
cp -RL "$from/include" /opt/v8/include
cp "$from/libexec/"*.so /opt/v8/lib/
cp "$from/libexec/icudtl.dat" /opt/v8/
cp "$from"/LICENSE* /opt/v8/
# The paths of Homebrew in there are placeholders, which the loader would look up in the current directory.
chmod u+w /opt/v8/lib/*
for lib in /opt/v8/lib/*.so; do patchelf --set-rpath '$ORIGIN' "$lib"; done
