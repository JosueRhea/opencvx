#!/bin/sh
# Installs opencvx on a server with systemd (Debian 13, Ubuntu 24.04, or newer), or brings it to another version. The
# program carries this file and runs it as `opencvx upgrade`. docs/install.md has the rest.
#   curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/install.sh | sudo sh -s -- example.com you@example.com
set -eu
die() { echo "opencvx: $*" >&2; exit 1; }

# In a function, so that nothing runs when the connection breaks in the middle of this file.
fetch() {
  [ "$(uname -s)" = Linux ] || die "this is for Linux servers"
  [ "$(id -u)" = 0 ] || die "run it as root, with sudo"
  [ -d /run/systemd/system ] || die "there is no systemd here. docs/deploy.md says how to run it in containers"
  case "$(uname -m)" in
  aarch64 | arm64) arch=arm64 ;;
  x86_64) arch=amd64 ;;
  *) die "there is no build for $(uname -m)" ;;
  esac
  from=${OPENCVX_RELEASES:-https://github.com/JosueRhea/opencvx/releases}
  version=${OPENCVX_VERSION:-}
  # The page of the latest release has its version at the end of its address.
  [ -n "$version" ] || version=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$from/latest") || die "cannot reach $from"
  version=${version##*/} version=${version#v}
  case "$version" in [0-9]*) ;; *) die "there is no release yet at $from" ;; esac
  case "$version" in *[!0-9A-Za-z.-]*) die "$version is not a version" ;; esac

  if [ ! -d "/opt/opencvx/$version" ]; then
    echo "Downloading opencvx $version"
    mkdir -p /opt/opencvx
    tmp=$(mktemp -d /opt/opencvx/.new-XXXXXX)
    trap 'rm -rf "$tmp"' EXIT
    file=opencvx-$version-linux-$arch.tar.gz
    curl -fsSL --retry 3 -o "$tmp/$file" "$from/download/v$version/$file" || die "there is no opencvx $version for $arch at $from"
    curl -fsSL --retry 3 -o "$tmp/sums" "$from/download/v$version/SHA256SUMS" || die "the checksums of $version are missing"
    (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet -) || die "the download is damaged: wrong checksum"
    tar -xzf "$tmp/$file" --no-same-owner -C "$tmp"
    chmod 755 "$tmp/opencvx-$version"
    mv "$tmp/opencvx-$version" "/opt/opencvx/$version"
    rm -rf "$tmp"
    trap - EXIT
  fi
  # What is left to do depends on the version, so it comes with it.
  exec sh "/opt/opencvx/$version/share/setup.sh" "$version" "$@"
}
fetch "$@"
