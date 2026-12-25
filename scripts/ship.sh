#!/bin/sh
# Puts what is checked out here on a server that runs opencvx already, in under a minute and without a release:
#   scripts/ship.sh HOST        HOST as for ssh; the version is the one in package.blood
# Run the tests first. The server starts one node after the other and goes back by itself if the new version does not
# start (deploy/native/setup.sh). Later: `opencvx upgrade VERSION`, there, leads to any other version.
set -eu
cd "$(dirname "$0")/.."
host=${1:?usage: scripts/ship.sh HOST}
version=$(sed -n 's/^ *version: "\(.*\)".*/\1/p' package.blood)
cross=$HOME/.cache/opencvx/linux-arm64
begun=$(date +%s)
say() { echo "$(($(date +%s) - begun)) s  $*"; }

[ -z "$(git status --porcelain)" ] || { echo "commit first: a server should run what can be found again" >&2; exit 1; }
on=$(ssh "$host" 'uname -m; basename "$(readlink /opt/opencvx/current)"')
[ "${on%%
*}" = aarch64 ] || { echo "$host is not an arm64 server" >&2; exit 1; }
base=${on##*
}
[ "$base" != "$version" ] || { echo "$host runs $version already: raise the version" >&2; exit 1; }
# These are in files that this does not build. A release does.
git diff --quiet "v$base" HEAD -- native runtime sql node-executor dashboard deploy/toolchain.sh || { echo "more than Blood code has changed since $base: make a release" >&2; exit 1; }

BLOOD_CC=$cross/cc blood build --target aarch64-unknown-linux-gnu -o "$cross/opencvx" >/dev/null
say "built $version"
# A copy of the version that runs costs nothing: its files are links. What is new replaces a link, never the file behind it.
ssh "$host" "set -e; cd /opt/opencvx; rm -rf .ship; cp -al '$base' .ship; rm .ship/bin/opencvx .ship/share/setup.sh"
gzip -c "$cross/opencvx" | ssh "$host" 'gunzip >/opt/opencvx/.ship/bin/opencvx && chmod 755 /opt/opencvx/.ship/bin/opencvx'
ssh "$host" 'cat >/opt/opencvx/.ship/share/setup.sh' <deploy/native/setup.sh
say "sent"
ssh "$host" "set -e; cd /opt/opencvx; rm -rf '$version'; mv .ship '$version'; exec sh '$version/share/setup.sh' '$version'"
say "live"
