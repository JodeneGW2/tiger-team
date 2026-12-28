import * as Cloudflare from "@alchemy.run/cloudflare";
import { createEdgeSession } from "@alchemy.run/cloudflare/EdgeSession";
import * as Test from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { setTimeout } from "node:timers/promises";

const decodeReady = Schema.decodeUnknownOption(Schema.Struct({
  model: Schema.String,
  gatewayBound: Schema.Boolean,
  fallbackModel: Schema.NullOr(Schema.String),
  releaseId: Schema.String,
}));

export async function waitForPi(name: string, stage: string, releaseId: string, model: string, fallback: string | null) {
  const program = createEdgeSession({
    scriptName: `${name}-rpc`,
    bindings: [{ type: "service", name: "PI", service: name }],
    files: [new File([
      'export default { async fetch(_request, env) { return Response.json(await env.PI.ready()); } };',
    ], "worker.js", { type: "application/javascript+module" })],
  }).pipe(Effect.provide(Cloudflare.CloudflareApiLive()));

  const session = await Test.run(program, { stage, providers: Cloudflare.providers(), dev: false, adopt: false });

  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(session.url, { headers: session.headers, redirect: "error", signal: AbortSignal.timeout(5000) });
      const result = response.ok ? decodeReady(await response.json()) : Option.none();

      if (Option.isSome(result) && result.value.releaseId === releaseId && result.value.model === model &&
          result.value.gatewayBound === (stage === "prod") && result.value.fallbackModel === fallback) return;
    } catch {
    }

    await setTimeout(1500);
  }

  throw new Error("Pi RPC did not return the expected release and model settings.");
}
