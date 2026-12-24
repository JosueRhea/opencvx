#!/bin/sh
# Installs `opencvx` on the computer of a developer (macOS on Apple silicon, Linux), or brings it to the newest version.
#   curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/cli.sh | sh
set -eu
die() { echo "opencvx: $*" >&2; exit 1; }

# In a function, so that nothing runs when the connection breaks in the middle of this file.
fetch() {
  [ ! -d /opt/opencvx ] || die "this machine is a server, where \`opencvx\` is the server's own program. This one is for the computers of developers"
  case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) build=macos-arm64 ;;
  Linux-aarch64 | Linux-arm64) build=linux-arm64 ;;
  Linux-x86_64) build=linux-amd64 ;;
  *) die "there is no build for $(uname -s) on $(uname -m)" ;;
  esac
  from=${OPENCVX_RELEASES:-https://github.com/JosueRhea/opencvx/releases}
  version=${OPENCVX_VERSION:-}
  # The page of the latest release has its version at the end of its address.
  [ -n "$version" ] || version=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$from/latest") || die "cannot reach $from"
  version=${version##*/} version=${version#v}
  case "$version" in [0-9]*) ;; *) die "there is no release yet at $from" ;; esac
  case "$version" in *[!0-9A-Za-z.-]*) die "$version is not a version" ;; esac

  to=${OPENCVX_BIN_DIR:-$HOME/.local/bin}
  mkdir -p "$to"
  # Beside its place, so that the last step only gives it its name and a running one is not disturbed.
  tmp=$(mktemp -d "$to/.opencvx-XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  file=opencvx-cli-$version-$build.tar.gz
  curl -fsSL --retry 3 -o "$tmp/$file" "$from/download/v$version/$file" || die "there is no opencvx $version for $build at $from"
  curl -fsSL --retry 3 -o "$tmp/sums" "$from/download/v$version/SHA256SUMS" || die "the checksums of $version are missing"
  # macOS has `shasum`, and Linux has `sha256sum`.
  (cd "$tmp" && grep " $file\$" sums | if command -v sha256sum >/dev/null; then sha256sum -c - >/dev/null; else shasum -a 256 -c - >/dev/null; fi) || die "the download is damaged: wrong checksum"
  tar -xzf "$tmp/$file" --no-same-owner -C "$tmp" opencvx
  "$tmp/opencvx" version >/dev/null || die "opencvx $version does not run on this system"
  mv -f "$tmp/opencvx" "$to/opencvx"
  echo "opencvx $version is in $to"
  case ":$PATH:" in *":$to:"*) ;; *) echo "That is not in your PATH yet. Add this to the profile of your shell:  export PATH=\"$to:\$PATH\"" ;; esac
  [ -s "$HOME/.opencvx/server" ] || echo "Next, log in to your server:  opencvx login https://cloud.example.com"
}
fetch "$@"
