#!/usr/bin/env sh
# Install the Go toolchain that builds and tests the uploader and the installer
# in GitHub Actions: one exact release from go.dev, checked against a fixed
# SHA-256 for the platform of the runner. It is the Go version of the Nix shell
# `.#addon` (flake.lock). The check job and the deploy both use it on Linux;
# the macOS uploader job uses it on Apple Silicon. For one source tree and
# toolchain, tools/qm-uploader/build.sh gives the same bytes before optional
# signing. Change the version and every checksum together, from
# https://go.dev/dl/.
set -eu
version=1.27.4
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=linux-amd64
    sha256=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840 ;;
  Darwin-arm64)
    platform=darwin-arm64
    sha256=91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4 ;;
  *)
    echo "No pinned Go archive for $(uname -s) $(uname -m)" >&2
    exit 1 ;;
esac
archive="$RUNNER_TEMP/go$version.$platform.tar.gz"
root="$RUNNER_TEMP/go-$version"

curl -sSfL --retry 3 -o "$archive" "https://go.dev/dl/go$version.$platform.tar.gz"
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
else
  printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c -
fi
rm -rf "$root"
mkdir -p "$root"
tar -C "$root" -xzf "$archive"
rm -f "$archive"
printf '%s\n' "$root/go/bin" >> "$GITHUB_PATH"
# Use this toolchain only: no download of another Go, and no GOROOT of the runner image.
printf 'GOROOT=%s\nGOTOOLCHAIN=local\n' "$root/go" >> "$GITHUB_ENV"
