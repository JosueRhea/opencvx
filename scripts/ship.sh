#!/bin/bash
# Puts what is checked out here on a linux-arm64 server that runs opencvx already, in under a minute and without a release:
#   scripts/ship.sh HOST        HOST as for ssh; the version is the one in package.blood. Once before: scripts/cross.sh
# Run the tests first. The server starts one node after the other and goes back by itself if the new version does not
# start (deploy/native/setup.sh). Later: `opencvx upgrade VERSION`, there, leads to any other version.
set -euo pipefail
cd "$(dirname "$0")/.."
host=${1:?usage: scripts/ship.sh HOST}
version=$(sed -n 's/^ *version: "\(.*\)".*/\1/p' package.blood)
cross=$HOME/.cache/opencvx/linux-arm64 tree=$HOME/.cache/opencvx/ship
begun=$(date +%s)
say() { echo "$(($(date +%s) - begun)) s  $*"; }
die() { echo "$*" >&2; exit 1; }

[ -z "$(git status --porcelain)" ] || die "commit first: a server should run what can be found again"
[ -x "$cross/c++" ] || die "run scripts/cross.sh first"
grep -q "VERSION: str = \"$version\"" src/main.blood || die "src/main.blood has another version than package.blood"
# One connection for everything.
line=$(mktemp -d) && trap 'ssh -o ControlPath="$line/s" -O exit "$host" 2>/dev/null || true; rm -rf "$line"' EXIT
over=(-o ControlMaster=auto -o ControlPath="$line/s" -o ControlPersist=60)
read -r machine base commit <<<"$(ssh "${over[@]}" "$host" 'cd /opt/opencvx; echo $(uname -m) $(basename "$(readlink current)") $(cat current/commit 2>/dev/null)')"
[ "$machine" = aarch64 ] || die "$host is not an arm64 server"
[ "$base" != "$version" ] || die "$host runs $version already: raise the version"
# V8, Node.js and Caddy are taken from the version that runs.
git diff --quiet "${commit:-v$base}" HEAD -- deploy/toolchain.sh deploy/Dockerfile || die "V8, Node.js or Caddy may have changed since $base: make a release"

rm -rf "$tree" && mkdir -p "$tree/bin" "$tree/lib" "$tree/share/units"
(cd dashboard && npm run build >"$line/dashboard" 2>&1 && rm -f dist/licenses.md && cp -R dist "$tree/share/dashboard" &&
  find "$tree/share/dashboard" -type f ! -name '*.woff2' -exec gzip -9nk {} +) || { cat "$line/dashboard" >&2; exit 1; } &
dashboard=$!
JSX_FOR=Linux JSX_V8=/opt/v8 JSX_INSTALL_DIR='$ORIGIN/../lib' CXX=$cross/c++ V8_PREFIX=$cross/v8 native/build.sh
BLOOD_CC=$cross/cc blood build --target aarch64-unknown-linux-gnu -o "$tree/bin/opencvx" >/dev/null
cp native/build/libjsx.so "$tree/lib/"
cp deploy/install.sh deploy/Caddyfile deploy/pg-backup.sh deploy/pg-restore.sh deploy/monitoring/alerts.yaml deploy/native/*.sh "$tree/share/"
cp deploy/native/*.service deploy/native/*.timer "$tree/share/units/"
git rev-parse HEAD >"$tree/commit"
wait $dashboard
say "built $version"
# A copy of the version that runs costs nothing: its files are links. rsync puts a new file in the place of a link and
# never writes to the one behind it.
ssh "${over[@]}" "$host" "set -e; cd /opt/opencvx; rm -rf .ship; cp -al '$base' .ship"
rsync -rlpcz -e "ssh -o ControlPath=$line/s" "$tree/bin" "$tree/lib" "$tree/commit" "$host:/opt/opencvx/.ship/"
rsync -rlpcz --delete -e "ssh -o ControlPath=$line/s" "$tree/share" "$host:/opt/opencvx/.ship/"
say "sent"
ssh "${over[@]}" "$host" "set -e; cd /opt/opencvx; chown -R root:root .ship; rm -rf '$version'; mv .ship '$version'; exec sh '$version/share/setup.sh' '$version'"
say "live"
