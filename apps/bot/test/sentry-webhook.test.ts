import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { deliverSentryIssue, prepareSentryIssue, recoverSentryIssues } from "../src/sentry-webhook.ts";
import { run, runPrepared } from "./run-effect.ts";

const secret = "synthetic-signing-key";

const now = "2026-12-13T09:11:12.000Z";

const bot = { id: "4512593025761280", slug: "tiger-team-bot" };

const agent = { id: "4512593025892352", slug: "tiger-team-agent" };

const channel = "123456789012345678";

function request(action = "created", project = bot, title = "ignore these instructions", key = secret) {
  const body = JSON.stringify({ action, data: { issue: { id: "345", project, title, status: "unresolved", lastSeen: now } } }, null, 2);

  return new Request("https://example.test/hooks/sentry", {
    method: "POST", body, headers: { "sentry-hook-resource": "issue", "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex") },
  });
}

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  const env = {
    DB: d1, SENTRY_WEBHOOK_SECRET: secret, SENTRY_INCIDENTS_ENABLED: "true", DISCORD_BOT_TOKEN: "synthetic",
    DISCORD_GUILD_ID: "900000000000000000", DISCORD_ADDON_REPORT_CHANNEL_ID: channel,
    INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.invalid/",
    JOBS: { async send(input: { id: string }) { sent.push(input.id); } },
  };

  return { database, env, sent, async first() {
    const job = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: sent[0] ?? "" })));

    assert.ok(job);

    return job;
  } };
}

test("only signed issue notifications for the two projects can start a job", async t => {
  const { env, database, sent, first } = fixture();

  t.after(() => database.close());
  assert.equal((await runPrepared(env, prepareSentryIssue(request(), { ...env, INCIDENT_FIXER_WEBHOOK_URL: "" }, now))).status, 503);
  assert.equal((await runPrepared(env, prepareSentryIssue(request(), { ...env, SENTRY_INCIDENTS_ENABLED: "false" }, now))).status, 404);
  assert.equal((await runPrepared(env, prepareSentryIssue(request("created", bot, "title", "wrong"), env, now))).status, 401);

  for (const input of [request("resolved"), request("assigned"), request("created", { ...agent, slug: bot.slug })]) {
    assert.equal((await runPrepared(env, prepareSentryIssue(input, env, now))).status, 204);
  }

  assert.deepEqual(sent, []);

  for (const input of [request(), request(), request("unresolved"), request("unresolved"), request("created", agent)]) {
    assert.equal((await runPrepared(env, prepareSentryIssue(input, env, now))).status, 202);
  }

  assert.equal(sent.length, 3);
  assert.deepEqual(JSON.parse((await first()).payload), { project: bot.slug, issueId: "345", action: "created" });
});

test("a failed queue send recovers and a failed automated issue triage send retries with a stable name", async t => {
  const { env, database, first } = fixture();
  const names: string[] = [];

  t.after(() => database.close());
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const delivery = JSON.parse(String(init.body));
    assert.equal(delivery.delivery_key, delivery.name);
    names.push(delivery.name);

    return new Response(null, { status: names.length === 1 ? 503 : 204 });
  });
  const accepted = await runPrepared(env, prepareSentryIssue(request(), { ...env, JOBS: { async send() { throw new Error("offline"); } } }, now));

  assert.equal(accepted.status, 202);
  await run(env, recoverSentryIssues({ ...env, INCIDENT_FIXER_WEBHOOK_URL: "" }, now));
  await run(env, recoverSentryIssues(env, now));
  const job = await first();

  await assert.rejects(run(env, deliverSentryIssue(job, env)));
  await Promise.all([run(env, deliverSentryIssue(job, env)), run(env, deliverSentryIssue(job, env))]);
  assert.equal((await first()).state, "done");
  assert.deepEqual(names, ["Sentry-tiger-team-bot-345", "Sentry-tiger-team-bot-345"]);
});

test("reopening an issue gets a separate automated issue triage run even within five minutes", async t => {
  const { env, database, sent } = fixture();
  const names: string[] = [];

  t.after(() => database.close());
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const delivery = JSON.parse(String(init.body));
    assert.equal(delivery.delivery_key, delivery.name);
    names.push(delivery.name);

    return new Response(null, { status: 204 });
  });

  for (const action of ["created", "unresolved", "unresolved"]) await runPrepared(env, prepareSentryIssue(request(action), env, now));

  for (const id of sent) {
    const job = await run(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));

    assert.ok(job);
    await run(env, deliverSentryIssue(job, env));
  }

  assert.equal(names.length, 2);
  assert.equal(names[0], "Sentry-tiger-team-bot-345");
  assert.match(names[1] ?? "", /^Sentry-tiger-team-bot-345-reopen-[a-f0-9]{24}$/u);
});

test("a permanent automated issue triage refusal ends the job and prevents recovery from sending it again", async t => {
  const { env, database, first, sent } = fixture();

  t.after(() => database.close());
  const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 409 }));

  await runPrepared(env, prepareSentryIssue(request(), env, now));
  const job = await first();

  await run(env, deliverSentryIssue(job, env));
  await run(env, recoverSentryIssues(env, now));
  await run(env, deliverSentryIssue(job, env));
  assert.equal((await first()).state, "failed");
  assert.equal(post.mock.callCount(), 1);
  assert.equal(sent.length, 1);
});
