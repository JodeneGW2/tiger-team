import * as Schema from "effect/Schema";
import { workerEnv } from "./scheduled-env.ts";
import * as Effect from "effect/Effect";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { signRequestHook } from "@tiger/core/request-hooks";
import type { DataReport } from "@tiger/ui/data-report";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { deliverOnce } from "../src/bot-delivery.ts";
import { cancelBotRequest } from "../src/bot-request-cancel.ts";
import { runJobId } from "../src/stores/run-store.ts";
import { signCommandId } from "../src/command-context.ts";
import { decodeAnswer, discordAnswer } from "../src/discord-answer.ts";
import { runDiscordAdminMaintenance } from "../src/discord-admin.ts";
import { memberReport, reportCard } from "../src/discord-report.ts";
import { consumeJobs, handleRequest, settleExpiredJobs, type Env } from "../src/index.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { CHANNEL, fakePi, loopFixture, MEMBER, NOW, REQUEST } from "./bot-loop-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run, withTestStores } from "./run-effect.ts";

function button(env: Env, signer: Awaited<ReturnType<typeof createInteractionSigner>>, id: string, customId: string, message: Schema.Json) {
  return signer.sign({
    id,
    type: 3,
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: env.DISCORD_GUILD_ID,
    channel_id: CHANNEL,
    member: { user: { id: MEMBER, username: "Member" } },
    token: "synthetic-token",
    data: { component_type: 2, custom_id: customId },
    message,
  });
}

function queueMessage(id: string) {
  let acked = false;
  let retried = false;

  return {
    body: { id },
    ack() { acked = true; },
    retry() { retried = true; },
    status() { return { acked, retried }; },
  };
}

function baseEnv(d1: D1Database, publicKey: string, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL,
    DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
  };
}

test("mention webhook and queued bot run delivery each open one disposed runtime across Run, Jobs, and Delivery stores", async t => {
  const f = loopFixture();
  t.after(f.close);
  t.mock.method(console, "info", () => {});

  const pi = fakePi([], "Raids start Wednesday.");
  const queued: string[] = [];
  const secret = "synthetic-mention-hook-secret";
  const botId = f.env.DISCORD_APPLICATION_ID;

  f.state.dedupeNonces = true;
  Object.assign(f.env, {
    DISCORD_MENTION_HOOK_SECRET: secret,
    JOBS: { async send(message: { readonly id: string }) { queued.push(message.id); } },
    PI_AGENT: pi.service,
  });

  const tracker = trackAllStores(t);

  const body = JSON.stringify({
    id: REQUEST,
    guild_id: f.env.DISCORD_GUILD_ID,
    channel_id: CHANNEL,
    content: `<@${botId}> ${f.state.content}`,
    author: { id: MEMBER, username: "Member" },
    mentions: [{ id: botId }],
  });

  const timestamp = String(Date.parse(NOW) / 1_000);

  const mentionRequest = new Request("https://tigerteam.gg/hooks/discord-mention", {
    method: "POST",
    body,
    headers: {
      "X-Hook-Timestamp": timestamp,
      "X-Hook-Signature": await signRequestHook(secret, timestamp, body),
    },
  });

  const accepted = await f.captured(() => handleRequest(mentionRequest, f.env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW)));

  assert.equal(accepted.status, 200);
  assert.deepEqual(queued, [runJobId(REQUEST)]);
  tracker.assertOpens(1);

  tracker.reset();
  const message = queueMessage(runJobId(REQUEST));

  await f.captured(() => consumeJobs({ messages: [message] }, f.env, f.transport));

  assert.deepEqual(message.status(), { acked: true, retried: false });
  tracker.assertOpens(1);
});

test("dead-letter run settlement and settleExpiredJobs reuse one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "info", () => {});

  const env = baseEnv(d1, "00");
  const runId = "900000000000000051";

  function seed(runId: string, conversationKey: string) {
    const jobId = runJobId(runId);

    database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state)
      VALUES (?, ?, 'Member', ?, 'help', ?, '2026-10-18', 'received')`).run(runId, MEMBER, CHANNEL, NOW);
    database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', ?, 'queued', ?)")
      .run(runId, conversationKey, NOW);
    database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'bot_request_run', ?, 'running', ?, ?, ?)")
      .run(jobId, jobId, JSON.stringify({ message_id: runId }), MAX_JOB_ATTEMPTS, NOW, NOW);

    return jobId;
  }

  const jobId = seed(runId, "c:51");
  const transport: typeof fetch = async () => Response.json({ id: "700000000000000051" });
  const tracker = trackAllStores(t);
  const message = queueMessage(jobId);

  await consumeJobs({ messages: [message], queue: "tiger-team-jobs-dlq" }, env, transport);
  assert.deepEqual(message.status(), { acked: true, retried: false });
  assert.equal(database.prepare("SELECT state FROM bot_runs WHERE run_id = ?").get(runId)?.["state"], "done");
  tracker.assertOpens(1);

  tracker.reset();
  const secondRun = "900000000000000052";
  seed(secondRun, "c:52");

  const liveNow = new Date().toISOString();

  await withTestStores(env, stores => settleExpiredJobs(env, liveNow, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), stores));
  assert.equal(database.prepare("SELECT state FROM bot_runs WHERE run_id = ?").get(secondRun)?.["state"], "done");
  tracker.assertOpens(1);
});

test("cancel interaction opens one disposed runtime and keeps the winning receipt", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const signer = await createInteractionSigner();
  const env = baseEnv(d1, signer.publicKey);
  const gm = "400000000000000099";
  const replyId = "700000000000000060";
  const cardRef = `${CHANNEL}:700000000000000061`;

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'GM', 'gm', ?)").run(gm, NOW);
  database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id)
    VALUES (?, ?, 'Member', ?, 'help', ?, '2026-10-18', 'refused', 'needs_clarification', ?)`).run(REQUEST, MEMBER, CHANNEL, NOW, replyId);
  database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES (?, 'k', 'x', '{}', 'done', 1, ?, ?, ?)`).run(`discord-admin-card:${REQUEST}`, cardRef, NOW, NOW);

  const customId = await signCommandId("request", "cancel", REQUEST, env.FORM_SECRET);
  const pending: Promise<void>[] = [];
  const patches: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "PATCH") patches.push(String(input));

    return Response.json({});
  };

  const tracker = trackAllStores(t);

  const request = await button(env, signer, "600000000000000060", customId, { id: replyId, author: { id: env.DISCORD_APPLICATION_ID } });

  const ack = await handleRequest(request, env, { waitUntil(work) { pending.push(work); } }, undefined, transport, () => new Date(NOW));

  assert.equal(ack.status, 200);
  await Promise.all(pending);

  const saved = database.prepare("SELECT state, cancelled_by, reply_id, cancel_edit_done FROM bot_requests WHERE message_id = ?").get(REQUEST);

  assert.deepEqual([saved?.["state"], saved?.["cancelled_by"], saved?.["reply_id"], saved?.["cancel_edit_done"]], ["cancelled", MEMBER, replyId, 1]);
  assert.equal(patches.some(url => url.includes(`/messages/${replyId}`)), true);
  assert.equal(patches.some(url => url.includes("/messages/700000000000000061")), true);
  tracker.assertOpens(1);

  tracker.reset();
  const repeat = await run(env, cancelBotRequest(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, gm, NOW));

  assert.equal(repeat, "Request cancelled.");
  assert.equal(database.prepare("SELECT cancelled_by FROM bot_requests WHERE message_id = ?").get(REQUEST)?.["cancelled_by"], MEMBER);
  assert.equal(database.prepare("SELECT reply_id FROM bot_requests WHERE message_id = ?").get(REQUEST)?.["reply_id"], replyId);
  tracker.assertOpens(1);
});

test("reply interactions and standalone delivery share one disposed runtime and keep author and reply ID checks", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const signer = await createInteractionSigner();
  const env = baseEnv(d1, signer.publicKey);
  const replyId = "700000000000000070";

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER, NOW);

  const { text, plan } = decodeAnswer(JSON.stringify({
    fallback: "Bring food.",
    discord: {
      title: "Plan",
      blocks: [
        { type: "Details", props: { title: "Supplies", text: "Bring food." } },
        { type: "Section", props: { title: "Meet", text: "At the entrance." } },
      ],
    },
  }));

  const card = await discordAnswer(text, env.FORM_SECRET, plan ?? null);
  const detailsButton = card?.components[0]?.components[0];

  assert.ok(card && detailsButton);
  database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, answer_card)
    VALUES (?, ?, 'Member', ?, 'plan', ?, '2026-10-18', 'gated', 'answer', ?, ?)`).run(REQUEST, MEMBER, CHANNEL, NOW, replyId, JSON.stringify(plan));

  const tracker = trackAllStores(t);

  const payload = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(JSON.stringify(card)));
  const wrongAuthor = await button(env, signer, "600000000000000070", detailsButton.custom_id, { ...payload, id: replyId, author: { id: "999999999999999999" } });

  const refused = await handleRequest(wrongAuthor, env, { waitUntil() {} }, undefined, async () => Response.json({}), () => new Date(NOW));

  assert.match(await refused.text(), /Open the original reply/u);
  assert.equal(tracker.runtimes.size, 0);
  tracker.assertOpens(0);

  const validDetails = await button(env, signer, "600000000000000071", detailsButton.custom_id, { ...payload, id: replyId, author: { id: env.DISCORD_APPLICATION_ID } });

  const opened = await handleRequest(validDetails, env, { waitUntil() {} }, undefined, async () => Response.json({}), () => new Date(NOW));

  assert.match(await opened.text(), /Bring food/u);
  tracker.assertOpens(1);

  tracker.reset();

  const report: DataReport = {
    title: "Prices",
    subtitle: "Today",
    kind: "ComparisonTable",
    source: "ah_price",
    stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Price", format: "copper" }],
    rows: [{ cells: ["Herb", 100] }],
  };

  database.prepare("UPDATE bot_requests SET answer_card = ? WHERE message_id = ?").run(JSON.stringify(report), REQUEST);
  const builtCard = await reportCard(report, REQUEST, env.FORM_SECRET, undefined, "");
  const rowsButton = builtCard?.components[0]?.components[0];

  assert.ok(rowsButton && "custom_id" in rowsButton);
  const pending: Promise<void>[] = [];
  const patches: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes(`/guilds/${env.DISCORD_GUILD_ID}/members/${MEMBER}`)) {
      return Response.json({ user: { id: MEMBER } });
    }

    if (init?.method === "PATCH") patches.push(String(init.body));

    return Response.json({});
  };

  const reportReq = await button(env, signer, "600000000000000072", rowsButton.custom_id, { id: replyId, flags: 0, author: { id: env.DISCORD_APPLICATION_ID } });

  const reportAck = await handleRequest(reportReq, env, { waitUntil(work) { pending.push(work); } }, undefined, transport, () => new Date(NOW));

  assert.equal(reportAck.status, 200);
  assert.deepEqual(await reportAck.json(), { type: 5, data: { flags: 64 } });
  await Promise.all(pending);
  assert.equal(patches.length, 1);
  assert.match(patches[0] ?? "", /Herb/u);
  assert.doesNotMatch(patches[0] ?? "", /unavailable/u);
  tracker.assertOpens(1);

  tracker.reset();
  const wrongPending: Promise<void>[] = [];
  const wrongPatches: string[] = [];

  const wrongTransport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") wrongPatches.push(String(init.body));

    return Response.json({});
  };

  const wrongReplyReq = await button(env, signer, "600000000000000073", rowsButton.custom_id, { id: "700000000000000999", flags: 0, author: { id: env.DISCORD_APPLICATION_ID } });

  await handleRequest(wrongReplyReq, env, { waitUntil(work) { wrongPending.push(work); } }, undefined, wrongTransport, () => new Date(NOW));
  await Promise.all(wrongPending);
  assert.match(wrongPatches.join("\n"), /unavailable/u);
  tracker.assertOpens(1);

  tracker.reset();
  assert.deepEqual(await run(d1, memberReport(REQUEST, MEMBER)), report);
  tracker.assertOpens(1);

  tracker.reset();
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', 'c:70', 'running', ?)")
    .run(REQUEST, NOW);
  const delivered = await run(env, deliverOnce(env, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), { run: REQUEST, slot: 0, channel: CHANNEL, reference: REQUEST }, () => Effect.succeed("700000000000000079")));

  assert.equal(delivered, "700000000000000079");
  tracker.assertOpens(1);

  tracker.reset();
  await run(env, runDiscordAdminMaintenance(env, NOW, withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit())));
  tracker.assertOpens(1);
});
