import { registerHooks } from "node:module";

const metadata = new Set([
  "agent-catalog.ts",
  "agent-definitions.ts",
  "agent-skill-references-data.ts",
  "agent-skills-data.ts",
  "agent-skills.ts",
  "agent-tool-registry.ts",
  "auction-money.ts",
  "cartridges.ts",
  "cartridges/types.ts",
  "report-data.ts",
]);

const CARTRIDGE_DEFINITION = /^cartridges\/[^/]+\/definition\.ts$/u;

const bot = new URL("../src/", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);

    if (resolved.url.endsWith("/apps/bot/src/domain/legendary-actions.ts")) {
      throw new Error("The offline catalog must use the Legendary input schemas without the database implementation.");
    }

    if (resolved.url.startsWith(bot)) {
      const path = resolved.url.slice(bot.length);

      if (!path.startsWith("capabilities/") && !path.startsWith("domain/") && !path.startsWith("stores/") && !CARTRIDGE_DEFINITION.test(path) && !metadata.has(path)) throw new Error(`Offline metadata imported a runtime module: ${path}`);
    }

    return resolved;
  },
});
