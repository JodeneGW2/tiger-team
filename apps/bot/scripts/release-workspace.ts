import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packages = [
  ["@tiger/core/crews", "packages/core/src/data/crews.ts"],
  ["@tiger/ui", "packages/ui/src/page.ts"],
] as const;

export function requireReleaseWorkspace(root = fileURLToPath(new URL("../../../", import.meta.url))): void {
  for (const context of ["apps/bot", "apps/site"]) {
    const resolve = createRequire(join(root, context, "package.json")).resolve;

    for (const [name, source] of packages) {
      if (realpathSync(resolve(name)) !== realpathSync(join(root, source))) {
        throw new Error(`Production release refused: ${name} resolves outside this checkout from ${context}. Install dependencies inside the release checkout.`);
      }
    }
  }
}

if (import.meta.main) requireReleaseWorkspace();
