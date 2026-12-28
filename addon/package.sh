#!/usr/bin/env sh
set -eu
export TZ=UTC LC_ALL=C
umask 022
cd "$(dirname "$0")/.."
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || { [ "$#" -eq 2 ] && [ "$2" != "--release" ]; }; then
    printf '%s\n' 'Usage: sh addon/package.sh OUTPUT_DIR [--release]' >&2
    exit 2
fi
# The compatibility gate: the addon must read the data schema that the bot
# writes (Store.DATA_SCHEMA in Store.lua, ADDON_STATE_SCHEMA in addon-sync.ts). A ZIP
# with another schema is never made, so it cannot be published.
addon_schema=$(sed -n 's/^Store\.DATA_SCHEMA = \([0-9][0-9]*\)[[:space:]]*$/\1/p' addon/TigerQuartermaster/Store.lua)
bot_schema=$(sed -n 's/^export const ADDON_STATE_SCHEMA = \([0-9][0-9]*\);$/\1/p' apps/bot/src/domain/addon-sync.ts)
if [ -z "$addon_schema" ] || [ -z "$bot_schema" ]; then
    printf '%s\n' 'The data schema of the addon (Store.DATA_SCHEMA) or of the bot (ADDON_STATE_SCHEMA) cannot be read.' >&2
    exit 1
fi
if [ "$addon_schema" != "$bot_schema" ]; then
    printf 'The addon declares data schema %s, but the bot writes schema %s. Nothing was packaged.\n' "$addon_schema" "$bot_schema" >&2
    exit 1
fi
# Ship the complete source manifest.
# LUA names a Lua 5.1 interpreter when it is not "lua" (CI uses lua5.1).
"${LUA:-lua}" addon/test/manifest.test.lua addon/TigerQuartermaster

mkdir -p "$1"
output=$(cd "$1" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
folder="$stage/TigerQuartermaster"
mkdir "$folder"
release=${2:-}
set --
for file in Rule.lua Crafts.lua Talents.lua Gear.lua WorkOrders.lua Calendar.lua Ledger.lua Strategy.lua Totems.lua Store.lua SyncBus.lua Demo.lua ClientAdapter.lua GuideData.lua UI.lua RaidTools.lua Data.lua CraftsData.lua StrategyData.lua CalendarData.lua RecapData.lua LedgerData.lua Main.lua TigerQuartermaster.toc; do
    cp "addon/TigerQuartermaster/$file" "$folder/$file"
    set -- "$@" "TigerQuartermaster/$file"
done
if [ "$release" = "--release" ]; then
    sed 's/^Client\.UPDATE_VERSION = nil$/Client.UPDATE_VERSION = Client.ADDON_VERSION/' \
        "addon/TigerQuartermaster/ClientAdapter.lua" > "$folder/ClientAdapter.lua"
    grep -Fx 'Client.UPDATE_VERSION = Client.ADDON_VERSION' "$folder/ClientAdapter.lua" > /dev/null
fi
mkdir "$folder/Media"
for lib in LibStub/LibStub CallbackHandler-1.0/CallbackHandler-1.0 LibDataBroker-1.1/LibDataBroker-1.1 LibDBIcon-1.0/LibDBIcon-1.0; do
    mkdir -p "$folder/Libs/$(dirname "$lib")"
    cp "addon/TigerQuartermaster/Libs/$lib.lua" "$folder/Libs/$lib.lua"
done
cp addon/TigerQuartermaster/Libs/README.md "$folder/Libs/README.md"
for icon in fade crest caret gear lock unlock loot standings history records overview strategy checks groups recap professions workorders events guide settings timer pullcheck clear move resize tank healer dps shadow cut alchemy blacksmithing enchanting engineering herbalism leatherworking mining skinning tailoring cooking first_aid fishing ready fix none look info lead assist; do
    cp "addon/TigerQuartermaster/Media/$icon.tga" "$folder/Media/"
done
cp addon/TigerQuartermaster/Media/*.ttf addon/TigerQuartermaster/Media/OFL.txt addon/TigerQuartermaster/Media/Fonts.txt addon/TigerQuartermaster/Media/Icons.txt "$folder/Media/"
cp addon/README.md "$folder/INSTALL.md"
cp addon/API-EVIDENCE.md "$folder/API-EVIDENCE.md"
touch -t 200001010000.00 "$folder"/* "$folder"/Media/* "$folder"/Libs/*/*.lua "$folder/Libs/README.md"
(
    cd "$stage"
    zip -X -q "$stage/package.zip" \
        "$@" \
        TigerQuartermaster/INSTALL.md TigerQuartermaster/API-EVIDENCE.md \
        TigerQuartermaster/Media/*.tga TigerQuartermaster/Media/*.ttf TigerQuartermaster/Media/*.txt \
        TigerQuartermaster/Libs/README.md TigerQuartermaster/Libs/LibStub/LibStub.lua \
        TigerQuartermaster/Libs/CallbackHandler-1.0/CallbackHandler-1.0.lua \
        TigerQuartermaster/Libs/LibDataBroker-1.1/LibDataBroker-1.1.lua \
        TigerQuartermaster/Libs/LibDBIcon-1.0/LibDBIcon-1.0.lua
)
version=$(sed -n 's/^## Version: //p' "$folder/TigerQuartermaster.toc" | tr -d '\r')
archive="$output/TigerQuartermaster-$version.zip"
mv -f "$stage/package.zip" "$archive"
sha256sum "$archive"
