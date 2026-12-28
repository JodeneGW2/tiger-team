#!/usr/bin/env sh
# Build the files that officers and raiders download: the addon ZIP, the
# uploader binaries and the installer binaries, with downloads/manifest.json
# (the answer of GET /api/addon/latest).
# Usage: sh addon/build-downloads.sh OUTPUT_DIR
# It needs Lua 5.1 ("lua", or the name in LUA), zip, go and rcodesign. CI runs it on each check and before the
# deploy, with OUTPUT_DIR apps/site/public/downloads at deploy. Both use the
# pinned Go of .github/scripts/install-go.sh, so the deploy makes the binaries
# that the check tested. Locally, use `nix develop .#addon` (the same Go version). The site build copies that folder into the
# Worker's assets. The Worker serves the addon ZIP and the installer to guild
# members, and the uploader only to officers and linked PCs.
set -eu
export TZ=UTC
cd "$(dirname "$0")/.."

if [ "$#" -ne 1 ]; then
    printf '%s\n' 'Usage: sh addon/build-downloads.sh OUTPUT_DIR' >&2
    exit 2
fi

"${LUA:-lua}" addon/test/manifest.test.lua addon/TigerQuartermaster --downloads
mkdir -p "$1"
output=$(cd "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

sh addon/package.sh "$work/addon" --release > /dev/null
sh tools/qm-uploader/build.sh "$work/uploader"
uploader_version=$(tr -d ' \n\r' < tools/qm-uploader/VERSION)

for program in uploader installer; do
    name="qm-$program-$uploader_version-darwin-arm64"
    sh tools/qm-uploader/mac-app.sh "$work/uploader/$name" "Tiger Team $program" "$uploader_version" "$work/uploader/$name.zip"
done

zip=$(ls "$work/addon"/TigerQuartermaster-*.zip)
addon_version=$(basename "$zip" .zip)
addon_version=${addon_version#TigerQuartermaster-}
toc_version=$(sed -n 's/^## Version:[[:space:]]*//p' addon/TigerQuartermaster/TigerQuartermaster.toc | tr -d ' \r')

if [ "$addon_version" != "$toc_version" ]; then
    printf 'The ZIP is %s but the TOC says %s\n' "$addon_version" "$toc_version" >&2
    exit 1
fi

for version in "$addon_version" "$uploader_version"; do
    case "$version" in
        [0-9]*.[0-9]*.[0-9]*) ;;
        *) printf 'A version must look like 1.2.3, not "%s"\n' "$version" >&2; exit 1 ;;
    esac
done

rm -rf "${output:?}"/*
cp "$zip" "$output/"

# One manifest entry: "key": { "sha256": ..., "size": ..., "path": ... }
entry() {
    file=$1
    name=$(basename "$file")
    printf '"sha256": "%s", "size": %s, "path": "/downloads/%s"' "$(sha256sum "$file" | cut -d ' ' -f 1)" "$(wc -c < "$file" | tr -d ' ')" "$name"
}

manifest="$output/manifest.json"
printf '{\n  "addon": { "version": "%s", %s }' "$addon_version" "$(entry "$output/TigerQuartermaster-$addon_version.zip")" > "$manifest"
for program in uploader installer; do
    printf ',\n  "%s": {\n    "version": "%s"' "$program" "$uploader_version" >> "$manifest"
    for target in windows-amd64 darwin-arm64 darwin-app linux-amd64; do
        name="qm-$program-$uploader_version-$target"
        [ "$target" = windows-amd64 ] && name="$name.exe"
        [ "$target" = darwin-app ] && name="qm-$program-$uploader_version-darwin-arm64.zip"
        cp "$work/uploader/$name" "$output/$name"
        printf ',\n    "%s": { %s }' "$target" "$(entry "$output/$name")" >> "$manifest"
    done
    printf '\n  }' >> "$manifest"
done
printf '\n}\n' >> "$manifest"
ls -l "$output"
