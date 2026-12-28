import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { queueChannelMessage, queueDirectMessage } from "../src/raid-post-queue.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const NOW = "2026-09-23T12:00:00.000Z";

const LATER = "2026-09-23T12:05:00.000Z";

const FINAL = "2026-09-23T12:10:00.000Z";

const USER = "300000000000000001";

const OTHER_USER = "300000000000000002";

const DM_CHANNEL = "800000000000000001";

const CHANNEL = "700000000000000009";

const ACTOR = { member_id: "raid-command" } as const;

function makeDiscord(initialRefusal: { readonly code: 50007 | 50278; readonly step: "open" | "post" } | null) {
  let refusal = initialRefusal;
  let nextMessage = 1;
  const posted: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith("/users/@me/channels")) {
      if (refusal?.step === "open") return Response.json({ code: refusal.code, message: "Cannot send messages to this user" }, { status: 403 });

      return Response.json({ id: DM_CHANNEL });
    }

    if (init?.method !== "POST") return Response.json([]);

    if (url.includes(`/channels/${DM_CHANNEL}/`) && refusal?.step === "post") {
      return Response.json({ code: refusal.code, message: "Cannot send messages to this user" }, { status: 403 });
    }

    const id = `9000000000000000${String(nextMessage++).padStart(2, "0")}`;
    posted.push(`${url.includes(DM_CHANNEL) ? DM_CHANNEL : CHANNEL}:${id}`);

    return Response.json({ id, channel_id: url.includes(DM_CHANNEL) ? DM_CHANNEL : CHANNEL });
  };

  return {
    transport,
    posted,
    allowDms() {
      refusal = null;
    },
  };
}

function queueFixture(t: TestContext) {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const sent: string[] = [];
  const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "synthetic-token", JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } } };

  return { database, d1, sent, env };
}

for (const [code, step] of [[50007, "open"], [50007, "post"], [50278, "open"], [50278, "post"]] as const) {
  test(`queueDirectMessage retries an undelivered DM after ${code} on ${step} only when undelivered retry is set`, async t => {
    const { d1, sent, env } = queueFixture(t);
    const discord = makeDiscord({ code, step });

    const retryId = `legendary:activation-dm:1:${code}:${step}`;
    const keepId = `unrelated-dm:${code}:${step}`;

    await run(env, queueDirectMessage(env, { jobId: retryId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, NOW));
    await run(env, queueDirectMessage(env, { jobId: keepId, userId: USER, fallbackChannelId: null }, { content: "Unrelated notice", allowed_mentions: { parse: [] } }, NOW));
    assert.deepEqual(sent, [retryId, keepId]);

    for (const id of sent.splice(0, sent.length)) {
      const job = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id })));
      assert.ok(job);
      assert.equal(await run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
    }

    const refusedRetry = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: retryId })));
    const refusedKeep = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: keepId })));
    assert.equal(refusedRetry?.state, "done");
    assert.equal(refusedRetry?.result_ref, null);
    assert.equal(refusedKeep?.state, "done");
    assert.equal(refusedKeep?.result_ref, null);
    assert.deepEqual(discord.posted, []);

    discord.allowDms();

    await run(env, queueDirectMessage(env, { jobId: retryId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice retry", allowed_mentions: { parse: [] } }, LATER));
    await run(env, queueDirectMessage(env, { jobId: keepId, userId: USER, fallbackChannelId: null }, { content: "Unrelated notice retry", allowed_mentions: { parse: [] } }, LATER));

    assert.deepEqual(sent, [retryId], "only the retry-enabled undelivered DM is re-enqueued");
    assert.deepEqual(await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: keepId }))), refusedKeep, "unrelated refused DM stays untouched");

    const reopened = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: retryId })));
    assert.ok(reopened);
    assert.equal(reopened.state, "created");
    assert.equal(reopened.attempts, 0);
    assert.equal(reopened.finished_at, null);
    assert.equal(reopened.error, null);
    assert.equal(reopened.updated_at, LATER);
    assert.match(reopened.payload, /Activation notice retry/u);

    assert.equal(await run(env, processRaidCommandJob(reopened, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(LATER))), true);
    const delivered = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: retryId })));
    assert.equal(delivered?.state, "done");
    assert.equal(delivered?.result_ref, discord.posted[0]);

    sent.length = 0;
    await run(env, queueDirectMessage(env, { jobId: retryId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Must not replace delivered", allowed_mentions: { parse: [] } }, FINAL));
    assert.deepEqual(sent, [], "delivered DM is never re-enqueued");
    assert.deepEqual(await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: retryId }))), delivered, "delivered DM row stays unchanged");
    assert.equal(discord.posted.length, 1);
  });
}

test("repeated 50007 refusals past MAX_JOB_ATTEMPTS still reset attempts and deliver once DMs open", async t => {
  const { d1, sent, env } = queueFixture(t);
  const discord = makeDiscord({ code: 50007, step: "post" });
  const jobId = "legendary:activation-dm:1:many-refusals";

  for (let round = 0; round <= MAX_JOB_ATTEMPTS; round += 1) {
    const at = new Date(Date.parse(NOW) + round * 60_000).toISOString();
    sent.length = 0;
    await run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, at));
    assert.deepEqual(sent, [jobId]);

    const pending = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: jobId })));
    assert.ok(pending);
    assert.equal(pending.attempts, 0, `round ${round} resets attempts below MAX_JOB_ATTEMPTS`);
    assert.equal(await run(env, processRaidCommandJob(pending, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(at))), true);

    const refused = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: jobId })));
    assert.equal(refused?.state, "done");
    assert.equal(refused?.result_ref, null);
  }

  discord.allowDms();
  sent.length = 0;
  await run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, FINAL));
  assert.deepEqual(sent, [jobId]);

  const finalJob = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: jobId })));
  assert.ok(finalJob);
  assert.equal(finalJob.attempts, 0);
  assert.equal(await run(env, processRaidCommandJob(finalJob, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(FINAL))), true);

  const delivered = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: jobId })));
  assert.equal(delivered?.state, "done");
  assert.equal(delivered?.result_ref, discord.posted[0]);
});

test("concurrent queueDirectMessage retry calls atomically create or reopen at most once", async t => {
  const { d1, sent, env } = queueFixture(t);
  const discord = makeDiscord({ code: 50007, step: "post" });
  const jobId = "legendary:activation-dm:1:concurrent";

  await Promise.all([
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, NOW)),
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, NOW)),
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, NOW)),
  ]);
  assert.deepEqual(sent, [jobId], "concurrent initial creates enqueue once");

  const initial = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: jobId })));
  assert.ok(initial);
  assert.equal(await run(env, processRaidCommandJob(initial, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);

  sent.length = 0;

  await Promise.all([
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, LATER)),
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, LATER)),
    run(env, queueDirectMessage(env, { jobId, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Activation notice", allowed_mentions: { parse: [] } }, LATER)),
  ]);
  assert.deepEqual(sent, [jobId], "concurrent reopens transition and enqueue once");
});

test("queueDirectMessage retry leaves in-flight, failed, delivered, channel, fallback, mismatched-recipient, errored, and non-post jobs untouched", async t => {
  const { database, d1, sent, env } = queueFixture(t);

  const insert = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, error, created_at, updated_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const dmPayload = JSON.stringify({ recipient_id: USER, message: { content: "Original" } });

  const protectedCases: readonly {
    readonly id: string;
    readonly kind: string;
    readonly payload: string;
    readonly state: string;
    readonly resultRef: string | null;
    readonly error: string | null;
    readonly finishedAt: string | null;
  }[] = [
    { id: "guard:created", kind: "raid_command_post", payload: dmPayload, state: "created", resultRef: null, error: null, finishedAt: null },
    { id: "guard:enqueued", kind: "raid_command_post", payload: dmPayload, state: "enqueued", resultRef: null, error: null, finishedAt: null },
    { id: "guard:running", kind: "raid_command_post", payload: dmPayload, state: "running", resultRef: null, error: null, finishedAt: null },
    { id: "guard:posting", kind: "raid_command_post", payload: dmPayload, state: "posting", resultRef: null, error: null, finishedAt: null },
    { id: "guard:failed", kind: "raid_command_post", payload: dmPayload, state: "failed", resultRef: null, error: "Job attempt limit reached", finishedAt: NOW },
    { id: "guard:delivered", kind: "raid_command_post", payload: dmPayload, state: "done", resultRef: `${DM_CHANNEL}:900000000000000001`, error: null, finishedAt: NOW },
    { id: "guard:done-with-error", kind: "raid_command_post", payload: dmPayload, state: "done", resultRef: null, error: "unexpected", finishedAt: NOW },
    { id: "guard:other-kind", kind: "profession_preview_dm", payload: dmPayload, state: "done", resultRef: null, error: null, finishedAt: NOW },
    { id: "guard:channel-post", kind: "raid_command_post", payload: JSON.stringify({ channel_id: CHANNEL, message: { content: "Notice" } }), state: "done", resultRef: null, error: null, finishedAt: NOW },
    { id: "guard:fallback-dm", kind: "raid_command_post", payload: JSON.stringify({ recipient_id: USER, fallback_channel_id: CHANNEL, message: { content: "Fallback" } }), state: "done", resultRef: null, error: null, finishedAt: NOW },
    { id: "guard:other-user", kind: "raid_command_post", payload: JSON.stringify({ recipient_id: OTHER_USER, message: { content: "Other" } }), state: "done", resultRef: null, error: null, finishedAt: NOW },
  ];

  for (const row of protectedCases) {
    insert.run(row.id, row.id, row.kind, row.payload, row.state, 1, row.resultRef, row.error, NOW, NOW, row.finishedAt);
    const before = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: row.id })));
    assert.ok(before, row.id);

    await run(env, queueDirectMessage(env, { jobId: row.id, userId: USER, fallbackChannelId: null, undelivered: "retry" }, { content: "Retry attempt" }, LATER));
    assert.deepEqual(await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: row.id }))), before, `${row.id} stays unchanged`);
  }

  insert.run("guard:channel-notice", "guard:channel-notice", "raid_command_post", JSON.stringify({ channel_id: CHANNEL, message: { content: "Channel" } }), "done", 1, null, null, NOW, NOW, NOW);
  const channelBefore = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: "guard:channel-notice" })));
  await run(env, queueChannelMessage(env, { jobId: "guard:channel-notice", channelId: CHANNEL }, { content: "Channel retry" }, LATER));
  assert.deepEqual(await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: "guard:channel-notice" }))), channelBefore, "queueChannelMessage never reopens a done job");
  assert.deepEqual(sent, [], "no protected job is enqueued");
});
