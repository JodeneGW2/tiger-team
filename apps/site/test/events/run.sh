#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
node --test apps/site/src/lib/site-build.test.ts
bundle=$(nix build --no-link --print-out-paths .#events-browser)
browser=$(readlink -f "$bundle/chromium")
driver=$(readlink -f "$bundle/playwright-driver")
dejavu=$(readlink -f "$bundle/dejavu_fonts")
emoji=$(readlink -f "$bundle/noto-fonts-color-emoji")

fonts=$(mktemp -d)
trap 'rm -rf "$fonts"' EXIT
mkdir "$fonts/cache"
export FONTCONFIG_FILE="$fonts/fonts.conf"
export FC_LANG=en-us
cat > "$FONTCONFIG_FILE" <<EOF
<fontconfig>
  <dir>$dejavu/share/fonts</dir>
  <dir>$emoji/share/fonts</dir>
  <cachedir>$fonts/cache</cachedir>
  <alias binding="strong"><family>sans-serif</family><prefer><family>DejaVu Sans</family></prefer></alias>
  <alias binding="strong"><family>serif</family><prefer><family>DejaVu Serif</family></prefer></alias>
  <alias binding="strong"><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias>
  <alias binding="strong"><family>emoji</family><prefer><family>Noto Color Emoji</family></prefer></alias>
  <match target="pattern"><edit name="family" mode="append_last"><string>DejaVu Sans</string></edit></match>
  <match target="font">
    <edit name="antialias" mode="assign"><bool>true</bool></edit>
    <edit name="hinting" mode="assign"><bool>false</bool></edit>
    <edit name="hintstyle" mode="assign"><const>hintnone</const></edit>
    <edit name="rgba" mode="assign"><const>none</const></edit>
    <edit name="lcdfilter" mode="assign"><const>lcdnone</const></edit>
  </match>
</fontconfig>
EOF

node apps/site/test/events/screens.mjs "$browser/bin/chromium" "$driver/index.mjs" "$@"
