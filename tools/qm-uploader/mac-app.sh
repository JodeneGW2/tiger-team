#!/usr/bin/env sh
# Pack one macOS program as an app that a member opens with a double-click.
# The app has an ad-hoc signature: without one, macOS calls the app damaged.
# It is not notarized, so a member must allow it once in System Settings.
# Usage: sh tools/qm-uploader/mac-app.sh PROGRAM NAME VERSION OUTPUT_ZIP
# NAME is the name that a member sees, for example "Tiger Team installer".
# It needs rcodesign (.github/scripts/install-rcodesign.sh) and zip.
set -eu
export TZ=UTC

if [ "$#" -ne 4 ]; then
    printf '%s\n' 'Usage: sh tools/qm-uploader/mac-app.sh PROGRAM NAME VERSION OUTPUT_ZIP' >&2
    exit 2
fi

program=$1
name=$2
version=$3
output=$(cd "$(dirname "$4")" && pwd)/$(basename "$4")
base=$(basename "$program")
executable=${base%%-"$version"*}
source=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
contents="$work/$name.app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources"
cp "$program" "$contents/MacOS/$executable"
chmod 755 "$contents/MacOS/$executable"
cp "$source/AppIcon.icns" "$contents/Resources/AppIcon.icns"

# LSUIElement keeps the app out of the Dock: it has no main window of its own.
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>$executable</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>gg.tigerteam.$executable</string>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST

rcodesign sign "$work/$name.app" > "$work/sign.log" 2>&1 || { cat "$work/sign.log" >&2; exit 1; }
find "$work/$name.app" -exec touch -t 200001010000.00 {} +
rm -f "$output"
(cd "$work" && find "$name.app" | LC_ALL=C sort | zip -X -q "$output" -@)
