#!/usr/bin/env sh
# Install rcodesign, which signs the Mac apps of the uploader and the installer
# on Linux (tools/qm-uploader/mac-app.sh): one exact release, checked against a
# fixed SHA-256. It is the version of the Nix shell `.#addon` (flake.lock).
# Change the version and both checksums together, from
# https://github.com/indygreg/apple-platform-rs/releases.
set -eu
version=0.29.0
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    name=apple-codesign-$version-x86_64-unknown-linux-musl
    sha256=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;;
  Darwin-arm64)
    name=apple-codesign-$version-macos-universal
    sha256=d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d ;;
  *)
    echo "No pinned rcodesign for $(uname -s) $(uname -m)" >&2
    exit 1 ;;
esac
archive="$RUNNER_TEMP/$name.tar.gz"
root="$RUNNER_TEMP/rcodesign-$version"

curl -sSfL --retry 3 -o "$archive" "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F$version/$name.tar.gz"
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
else
  printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c -
fi
rm -rf "$root"
mkdir -p "$root"
tar -C "$root" --strip-components=1 -xzf "$archive"
rm -f "$archive"
printf '%s\n' "$root" >> "$GITHUB_PATH"
