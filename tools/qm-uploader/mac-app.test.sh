#!/usr/bin/env sh
# Build both Mac apps and check them on a Mac, as a member gets them.
# Usage (on an Apple Silicon Mac): sh tools/qm-uploader/mac-app.test.sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
version=$(tr -d ' \n\r' < VERSION)

for program in uploader installer; do
    package=.
    [ "$program" = installer ] && package=./cmd/qm-installer
    file="$work/qm-$program-$version-darwin-arm64"
    CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -buildvcs=false -ldflags "-s -w -buildid= -X tigerteam.gg/qm-uploader/internal/version.Version=$version" -o "$file" "$package"
    sh mac-app.sh "$file" "Tiger Team $program" "$version" "$file.zip"
    mkdir "$work/$program"
    # ditto is what Finder uses to open a ZIP.
    ditto -x -k "$file.zip" "$work/$program"
    app="$work/$program/Tiger Team $program.app"
    codesign --verify --deep --strict --verbose=2 "$app"
    plutil -lint "$app/Contents/Info.plist"
    [ "$("$app/Contents/MacOS/qm-$program" version)" = "$version" ]
    cp "$app/Contents/MacOS/qm-$program" "$work/copy-$program"
    [ "$("$work/copy-$program" version)" = "$version" ]
    printf 'PASS %s\n' "Tiger Team $program.app"
done
