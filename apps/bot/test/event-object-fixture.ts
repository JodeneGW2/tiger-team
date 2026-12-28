import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { EventSql } from "../src/events-store.ts";

export interface StubStorage {
  readonly sql: EventSql;
  transactionSync<Result>(closure: () => Result): Result;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

type EventObjectModule = Pick<typeof import("../src/events-object.ts"), "EventObject">;

async function bundleEventObject(): Promise<EventObjectModule> {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/events-object.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    plugins: [{
      name: "workers-stub",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare-workers", namespace: "stub" }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }));
      },
    }],
  });

  const code = bundled.outputFiles[0]?.text ?? assert.fail("EventObject failed to bundle");

  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

let bundled: Promise<EventObjectModule> | undefined;

export function eventObjectModule(): Promise<EventObjectModule> {
  bundled ??= bundleEventObject();

  return bundled;
}

const CLOUDFLARE_WORKERS_STUB = "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};";

export async function loadEventObject(t: { after(cleanup: () => void): void }) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "cloudflare:workers"
        ? { url: CLOUDFLARE_WORKERS_STUB, shortCircuit: true }
        : next(specifier, context);
    },
  });

  t.after(() => hooks.deregister());

  return (await import("../src/events-object.ts")).EventObject;
}
