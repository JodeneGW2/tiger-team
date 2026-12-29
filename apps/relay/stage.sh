#!/usr/bin/env sh
# Prepare a new, standalone relay directory. Do not change the running release.
set -eu
dest=${1:?Give the path of a new release directory}
mkdir -- "$dest"
dest=$(realpath "$dest")
cd "$(dirname "$0")/../.."

mkdir -p "$dest/apps/relay" "$dest/packages/core/src" "$dest/node_modules/@tiger"
cp package.json "$dest/"
cp -R apps/relay/package.json apps/relay/src "$dest/apps/relay/"
cp packages/core/package.json "$dest/packages/core/"
cp packages/core/src/bounded-stream.ts packages/core/src/crypto.ts packages/core/src/discord-gateway.ts packages/core/src/discord-id.ts packages/core/src/relay-ingress.ts packages/core/src/request-hooks.ts packages/core/src/schema.ts "$dest/packages/core/src/"
effect=$(cd apps/relay && node -p 'require("node:path").dirname(require.resolve("effect/package.json"))')
cp -R "$effect" "$dest/node_modules/effect"
ln -s ../../packages/core "$dest/node_modules/@tiger/core"

# Resolve the same imports as the service without starting it.
cd "$dest/apps/relay"
node --input-type=module <<'JS'
import "./src/main.ts";
import assert from "node:assert/strict";
import root from "../../package.json" with { type: "json" };
import effect from "effect/package.json" with { type: "json" };

assert.equal(effect.version, root.dependencies.effect);
JS
