import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudflareEnvironment, Providers } from "@alchemy.run/cloudflare";
import { IssueAutomation, IssueAutomationProvider } from "@alchemy.run/cloudflare/Workers";
import * as Core from "@alchemy.run/test/Core";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { adopt } from "alchemy/AdoptPolicy";
import { collection } from "alchemy/Provider";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

test("the existing Workers Issues automation can be adopted with only reads", async () => {
  const accountId = "synthetic-account";
  const apiToken = Redacted.make("synthetic-api-token");

  const observed = {
    id: "synthetic-automation",
    revision: 1,
    name: "tiger-team alerts to GM DM",
    enabled: true,
    ansPolicyId: "synthetic-policy",
    scope: "service",
    serviceType: "workers",
    service: "tiger-team",
    triggerType: "occurrence_threshold",
    threshold: 1,
    inactivitySeconds: null,
  };

  const http = HttpClient.make(request => {
    assert.equal(request.method, "GET");
    const collection = `/client/v4/accounts/${accountId}/workers/observability/issues/automations`;
    const path = new URL(request.url).pathname;
    assert.ok(path === collection || path === `${collection}/${observed.id}`);

    const result = path === collection ? { automations: [observed] } : { automation: observed };

    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ success: true, result })));
  });

  const services = Layer.mergeAll(
    fromApiToken({ apiToken }),
    Layer.succeed(CloudflareEnvironment, Effect.succeed({ type: "apiToken", apiToken, accountId, source: { type: "env" } })),
    Layer.succeed(HttpClient.HttpClient, http),
  );

  const providers = Layer.effect(Providers, collection([IssueAutomation])).pipe(
    Layer.provideMerge(IssueAutomationProvider()),
    Layer.provideMerge(services),
  );

  const options = { stage: "prod", providers, state: inMemoryState() };
  const stack = Core.scratchStack(options, "issues");

  const resource = IssueAutomation("IssueAlertAutomation", {
    name: "tiger-team alerts to GM DM",
    policyId: "synthetic-policy",
    service: "tiger-team",
    afterOccurrences: 1,
    enabled: true,
  }).pipe(adopt(true), Effect.asVoid);

  await Core.run(Effect.gen(function* () {
    const first = yield* stack.plan(resource);
    assert.equal(first.resources["IssueAlertAutomation"]?.action, "adopted");

    yield* stack.deploy(resource).pipe(Effect.asVoid);

    const next = yield* stack.plan(resource);
    assert.equal(next.resources["IssueAlertAutomation"]?.action, "noop");
  }), options);
});
