import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("auction contracts and saved reports load without live services or handlers", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);

      assert.doesNotMatch(resolved.url, /\/(?:auction-house|auction-snapshot|blizzard-ah-client|game-lookup|warcraftlogs-reads|warcraftlogs-client|capabilities\/auction)\.ts$/u);

      return resolved;
    },
  });

  try {
    await import("../src/capabilities/auction-contracts.ts");
    await import("../src/report-data.ts");
  } finally {
    hooks.deregister();
  }
});
