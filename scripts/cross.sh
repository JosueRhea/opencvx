#!/bin/bash
# Gets what a Mac needs to build opencvx for a linux-arm64 server, once, into ~/.cache/opencvx/linux-arm64:
#   root   headers and libraries of Ubuntu 24.04, the oldest system that opencvx runs on
#   v8     the V8 of a release, with the headers of Homebrew's, which is the same version
#   cc c++ compilers that find both
#   needs: brew install llvm@22 lld@22 v8, and gh
set -euo pipefail
cd "$(dirname "$0")/.."
to=$HOME/.cache/opencvx/linux-arm64 tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
want=$(sed -n 's/^V8=//p' deploy/toolchain.sh) have=$(brew list --versions v8)
[ "$have" = "v8 $want" ] || { echo "Homebrew has '$have', releases have V8 $want" >&2; exit 1; }
from=http://ports.ubuntu.com/ubuntu-ports
mkdir -p "$to/root" "$to/v8/lib" "$tmp/lib"
for part in noble noble-updates; do curl -fsSL --retry 3 "$from/dists/$part/main/binary-arm64/Packages.gz" | gunzip >>"$tmp/packages"; echo >>"$tmp/packages"; done
# The last of each name is the newest.
awk -v names="libc6 libc6-dev linux-libc-dev libgcc-13-dev libgcc-s1 libstdc++-13-dev libstdc++6 libcurl4-openssl-dev libcurl4t64 libssl-dev libssl3t64 zlib1g-dev zlib1g" '
  BEGIN { n = split(names, x, " "); for (i = 1; i <= n; i++) wanted[x[i]] = 1 }
  /^Package: /{ p = $2 } /^Filename: /{ f[p] = $2 } /^SHA256: /{ s[p] = $2 }
  END { for (p in wanted) print f[p], s[p] }' "$tmp/packages" >"$tmp/list"
while read -r file sum; do
  curl -fsSL --retry 3 -o "$tmp/x.deb" "$from/$file"
  echo "$sum  $tmp/x.deb" | shasum -a 256 -c - >/dev/null
  tar -xOf "$tmp/x.deb" "$(tar -tf "$tmp/x.deb" | grep '^data.tar')" | tar -xf - -C "$to/root"
done <"$tmp/list"
ln -sfn usr/lib "$to/root/lib"
gh release download -R JosueRhea/opencvx -p 'opencvx-[0-9]*-linux-arm64.tar.gz' -D "$tmp"
tar -xzf "$tmp"/opencvx-*.tar.gz -C "$tmp/lib" --strip-components 1 '*/lib/*.so'
rm "$tmp/lib/lib/libjsx.so" && cp "$tmp/lib/lib/"*.so "$to/v8/lib/"
rm -rf "$to/v8/include" && cp -RL "$(brew --prefix v8)/include" "$to/v8/include"
for name in cc c++; do
  case $name in cc) clang=clang ;; c++) clang=clang++ ;; esac
  printf '#!/bin/sh\nexec %s/bin/%s --target=aarch64-unknown-linux-gnu --sysroot=%s --ld-path=%s/bin/ld.lld -Wno-unused-command-line-argument "$@"\n' "$(brew --prefix llvm@22)" "$clang" "$to/root" "$(brew --prefix lld@22)" >"$to/$name"
  chmod +x "$to/$name"
done
