#!/usr/bin/env sh
# Antigravity delivers edit advice on the next model call.
dir=$(dirname "$0")
cli="$dir/node_modules/@posthog/coherence/dist/cli.js"
if [ ! -f "$cli" ] || ! command -v node >/dev/null 2>&1; then
    note="Coherence cannot run in this checkout (the tool or Node is missing), so edit advice is off. Run npm run setup inside nix develop."
    echo "$note" >&2
    case "$1" in
    hook) printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' "$2" "$note" ;;
    hook-antigravity) [ "$2" != PreInvocation ] || printf '{"injectSteps":[{"systemMessage":{"systemMessage":"%s"}}]}\n' "$note" ;;
    esac
    exit 0
fi
if [ "$2" = PreInvocation ]; then
    for pending in "$dir"/../../.coherence/antigravity/*.pending; do
        [ -f "$pending" ] || exit 0
        break
    done
fi
COHERENCE_TELEMETRY=0 COHERENCE_NO_UPDATE_CHECK=1 DO_NOT_TRACK=1 exec node "$dir/hook.mjs" "$@"
