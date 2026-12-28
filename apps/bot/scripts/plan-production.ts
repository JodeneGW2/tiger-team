import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Logger from "effect/Logger";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { CredentialsStore } from "alchemy/Auth/Credentials";
import { Stage } from "alchemy/Stage";
import * as Core from "@alchemy.run/test/Core";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Plan from "alchemy/Plan";
import * as Schema from "effect/Schema";
import Stack from "../alchemy.run.ts";
import { parseProductionPlanRead, productionReadiness, requireProductionProxy, requireProductionStateStore } from "./production-release.ts";

process.umask(0o077);

const directory = fileURLToPath(new URL("../../../.agent/production-plan/", import.meta.url));

const decodeIdentity = Schema.decodeUnknownSync(Schema.Struct({ workerId: Schema.optional(Schema.String), workerName: Schema.optional(Schema.String), webhookId: Schema.optional(Schema.String), accountId: Schema.optional(Schema.String), durableObjectNamespaces: Schema.optional(Schema.Record(Schema.String, Schema.String)) }));

const decodeEnvProps = Schema.decodeUnknownSync(Schema.Struct({ env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }));


requireProductionProxy(process.env);

await mkdir(directory, { recursive: true, mode: 0o700 });

const readiness = await productionReadiness(globalThis.fetch);

const transport = globalThis.fetch;

let reads = 0;

const readStatuses: { path: string; status: number }[] = [];

const FAILURE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/Service not found/iu, "missing-service"],
  [/decrypt|encryption/iu, "state-encryption"],
  [/Missing|Config/iu, "configuration"],
  [/Unauthorized|Forbidden|401|403/iu, "authorization"],
  [/not found|404/iu, "not-found"],
  [/ENOENT/iu, "missing-file"],
  [/TypeError/iu, "type-error"],
  [/binding/iu, "binding"],
];

let failure = "none";

let refused = "none";

let stateStoreVersionMatches = false;

let phase = "state-store-version";

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (!["GET", "HEAD"].includes(request.method)) {
    refused = url.pathname.includes("edge-preview") ? "state-credential-preview" : url.pathname.endsWith("/query") ? "production-sql-query" : "remote-mutation";

    throw new Error("Read-only plan refused a remote mutation.");
  }

  parseProductionPlanRead(request);

  assert.ok(reads < 150);
  reads += 1;
  const response = await transport(request);
  readStatuses.push({ path: url.pathname, status: response.status });

  return response;
};

const program = Effect.gen(function* () {
  const credentials = yield* CredentialsStore;

  const readonlyCredentials = {
    ...credentials,
    write: () => Effect.die("Credential write refused."),
    delete: () => Effect.die("Credential delete refused."),
    deleteProfile: () => Effect.die("Credential delete refused."),
  };

  phase = "stack-init";
  const stack = yield* Stack.pipe(Effect.provideService(CredentialsStore, readonlyCredentials));

  assert.equal(stack.name, "tiger-team");
  assert.equal(stack.stage, "prod");
  phase = "plan-build";
  const plan = yield* Plan.make(stack).pipe(Effect.provide(stack.services), Effect.provideService(CredentialsStore, readonlyCredentials));
  const described = Plan.describePlan(plan);
  const resources = described.resources.map((row) => ({ logicalId: row.logicalId, resourceType: row.resourceType, action: row.action }));
  const actions = described.actions.map((row) => ({ logicalId: row.logicalId, actionType: row.actionType, action: row.action }));

  const details = Object.values(plan.resources).filter((node): node is Plan.Update => node.action === "update").filter(node => ["Bot", "IssueAlertWebhook"].includes(node.resource.LogicalId)).map(node => ({
    logicalId: node.resource.LogicalId,
    identity: decodeIdentity(node.state?.attr ?? {}),
    changedFields: Object.keys(node.props).filter(key => !isDeepStrictEqual(node.props[key], node.state?.props?.[key])),
    changedBindings: node.bindings.map(binding => ({ sid: binding.sid, action: binding.action })),
    envNames: Object.keys(decodeEnvProps(node.props).env ?? {}),
  }));

  yield* Effect.promise(() => writeFile(`${directory}/plan.json`, JSON.stringify({ resources, actions, details, stateStoreVersionMatches, reads, remoteWrites: 0, secretReadiness: readiness }), { mode: 0o600 }));
  phase = "plan-collected";
}).pipe(
  Effect.provideService(Stage, "prod"),
  Effect.provideService(AlchemyContext, { dotAlchemy: `${directory}/local`, dev: false, adopt: false, updateStateStore: false }),
  Effect.provide(Logger.layer([])),
  Effect.tapCause(cause => Effect.sync(() => {
    const detail = Cause.pretty(cause);
    failure = detail.includes("Credential write refused") ? "credential-write-refused" : FAILURE_PATTERNS.find(([pattern]) => pattern.test(detail))?.[1] ?? "other";
  })),
);

try {
  await requireProductionStateStore(globalThis.fetch);
  stateStoreVersionMatches = true;
  await Effect.runPromise(Core.toEffect(program, { stage: "prod", providers: Cloudflare.providers(), dev: false, adopt: false }));
} catch {
  if (phase === "state-store-version") failure = "state-store-version";
  process.exitCode = 1;
} finally {
  const result = { phase, stateStoreVersionMatches, reads, readStatuses, failure, remoteWrites: 0, refused, passed: phase === "plan-collected" };
  await writeFile(`${directory}/plan-result.json`, JSON.stringify(result), { mode: 0o600 });
  console.log(JSON.stringify(result));
}
