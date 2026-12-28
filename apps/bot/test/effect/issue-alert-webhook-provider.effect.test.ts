import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { NotificationWebhook } from "@alchemy.run/cloudflare/Alerting";
import * as Provider from "alchemy/Provider";
import { noopSession } from "alchemy/Report";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { issueAlertWebhookProvider } from "../../issue-alert-webhook-provider.ts";

const accountId = "synthetic-account";

const webhookId = "synthetic-webhook";

const name = "tiger-team issue alerts";

const origin = "https://tigerteam.gg";

const props = { name, url: `${origin}/hooks/cloudflare-alert`, secret: Redacted.make("synthetic-webhook-secret") };

const attr = { accountId, webhookId, name, url: `${origin}/...`, type: "generic", createdAt: undefined };

function reconcile(observed = attr, news = { ...props, secret: Redacted.make("synthetic-webhook-secret") }, output: typeof attr | null = attr) {
  const requests: string[] = [];
  const apiToken = Redacted.make("synthetic-api-token");

  const http = HttpClient.make(request => {
    requests.push(request.method);

    if (request.method !== "GET") return Effect.die(new Error(`Unexpected ${request.method} to Cloudflare Notifications`));
    assert.equal(new URL(request.url).pathname, `/client/v4/accounts/${accountId}/alerting/v3/destinations/webhooks/${webhookId}`);

    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ success: true, result: { ...observed, id: observed.webhookId } })));
  });

  const effect = Effect.gen(function* () {
    const provider = yield* Provider.findProvider(NotificationWebhook);

    return yield* provider.reconcile({ id: "IssueAlertWebhook", fqn: "IssueAlertWebhook", instanceId: "synthetic-instance", bindings: [], session: { ...noopSession, note: () => Effect.void }, olds: props, news, output: output ?? undefined });
  }).pipe(
    Effect.provide(issueAlertWebhookProvider),
    Effect.provideService(Stack, { name: "tiger-team", stage: "prod", actions: {}, bindings: {}, resources: {} }),
    Effect.provideService(Stage, "prod"),
    Effect.provide(fromApiToken({ apiToken })),
    Effect.provideService(CloudflareEnvironment, Effect.succeed({ type: "apiToken", apiToken, accountId, source: { type: "env" } })),
    Effect.provideService(HttpClient.HttpClient, http),
  );

  return { effect, requests };
}

it.effect("the release reads a masked existing webhook without requesting a write", () =>
  Effect.gen(function* () {
    const { effect, requests } = reconcile();

    assert.deepEqual(yield* effect, { ...attr, url: props.url });
    assert.deepEqual(requests, ["GET"]);
  }));

it.effect("the release accepts the exact visible URL", () =>
  Effect.gen(function* () {
    const observed = { ...attr, url: props.url };
    const { effect, requests } = reconcile(observed);

    assert.deepEqual(yield* effect, observed);
    assert.deepEqual(requests, ["GET"]);
  }));

it.effect("the release stops on a different webhook, name, or visible URL", () =>
  Effect.gen(function* () {
    for (const observed of [
      { ...attr, webhookId: "different-webhook" },
      { ...attr, name: "different-name" },
      { ...attr, url: `${origin}/different-path` },
      { ...attr, url: "https://different.example/..." },
    ]) {
      const { effect, requests } = reconcile(observed);
      const exit = yield* Effect.exit(effect);

      assert.ok(Exit.isFailure(exit));
      const failure = Cause.squash(exit.cause);
      assert.match(failure instanceof Error ? failure.message : String(failure), /differs from the release configuration/u);
      assert.deepEqual(requests, ["GET"]);
    }
  }));

it.effect("the release stops before making requests when the managed identity or immutable inputs change", () =>
  Effect.gen(function* () {
    for (const [news, output] of [
      [props, null],
      [{ ...props, url: `${origin}/changed-path` }, attr],
      [{ ...props, secret: Redacted.make("different-synthetic-secret") }, attr],
    ] as const) {
      const { effect, requests } = reconcile(attr, news, output);
      const exit = yield* Effect.exit(effect);

      assert.ok(Exit.isFailure(exit));
      const failure = Cause.squash(exit.cause);
      assert.match(failure instanceof Error ? failure.message : String(failure), /needs its existing destination|Use a separate Cloudflare change/u);
      assert.deepEqual(requests, []);
    }
  }));
