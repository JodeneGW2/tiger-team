import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

export default {
  root: fileURLToPath(new URL("..", import.meta.url)),
  plugins: [
    {
      name: "cloudflare-workers-stub",
      resolveId(id: string) {
        return id === "cloudflare:workers" ? "\0cloudflare:workers" : null;
      },
      load(id: string) {
        return id === "\0cloudflare:workers"
          ? "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};"
          : null;
      },
    },
  ],
  test: {
    environment: "node",
    isolate: false,
    maxWorkers: Math.min(4, availableParallelism()),
    include: [
      "apps/*/test/effect/**/*.effect.test.ts",
      "packages/*/test/effect/**/*.effect.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
    ],
    reporters: ["verbose"],
  },
};
