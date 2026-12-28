#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."
vectors=$(mktemp)
trap 'rm -f "$vectors"' EXIT
node packages/core/test/legendary-addon-vectors.ts > "$vectors"
lua addon/test/legendary-vectors.test.lua "$vectors"
