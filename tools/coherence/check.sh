#!/usr/bin/env sh
# Run the Coherence rules for guild actions and Quartermaster reports. The check fails when
# a rule in rules.txt is missing, extra, repeated, failed, skipped or not run, so an empty run cannot pass.
set -eu
cd "$(dirname "$0")/../.."

cli=tools/coherence/node_modules/@posthog/coherence/dist/cli.js
if [ ! -f "$cli" ]; then
    echo "Run npm run setup" >&2
    exit 1
fi

export COHERENCE_TELEMETRY=0 COHERENCE_NO_UPDATE_CHECK=1 COHERENCE_NO_WARM_UP=1 DO_NOT_TRACK=1
report=$(mktemp)
COHERENCE_LUA_CACHE=$(mktemp -d)
export COHERENCE_LUA_CACHE
trap 'rm -rf "$report" "$COHERENCE_LUA_CACHE"' EXIT

node --test tools/coherence/related.test.mjs tools/coherence/verdicts.test.mjs tools/coherence/perf.test.mjs
sh tools/coherence/hooks.test.sh
node "$cli" spec --check
status=0
node "$cli" run --no-server --fail-on-not-run --json >"$report" || status=$?
node tools/coherence/verdicts.mjs "$report" tools/coherence/rules.txt
if [ "$status" != 0 ]; then
    echo "Coherence run failed (exit $status)." >&2
    exit "$status"
fi
