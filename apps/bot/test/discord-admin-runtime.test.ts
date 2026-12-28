import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import { signRunToken } from "@tiger/core/run-token";
import { PROD_VARS } from "../prod-vars.ts";
import { adminTools } from "../src/agent-admin.ts";
import { discordReadTools } from "../src/agent-discord.ts";
import {
  approveDiscordAdminPlan,
  failureResult,
  prepareDiscordUndo,
  processDiscordAdminJob,
  runDiscordAdminMaintenance,
  settleFailed,
} from "../src/discord-admin.ts";
import { resolveDiscordAdmin, validateCallerAdminStep } from "../src/discord-admin-plan.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { handleOfficerDiscordCommand } from "../src/officer-discord.ts";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { scheduledEnv } from "./scheduled-env.ts";
import { applyJob, outboxRows } from "./discord-admin-faults.ts";
import { CHANNEL, fixture, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import type { EntryRun } from "../src/stores/d1.ts";
import { effectToolsIn } from "./bound-tools.ts";
import { createInteractionSigner, run as runEffect, runInOpenRuntime, runLayer, runWithStores, runPure, runWithoutOpening } from "./run-effect.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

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

test("one Discord admin channel rename job opens exactly one store runtime", async t => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });
  t.after(() => { f.close(); });
  await f.mention();
  const job = await runLayer(JobsStore.layer(f.env.DB), Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${REQUEST}` })));

  if (job === null) throw new Error("No apply job");

  const tracker = trackAllStores(t);
  await runEffect(f.env, processDiscordAdminJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  tracker.assertOpens(1, "admin job");

  assert.equal(outboxRows(f).length, 1);
});

test("consumeJobs shares one store runtime across Discord admin apply", async t => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});
  await f.mention();

  const message = queueMessage(`discord-admin:${REQUEST}`);

  const tracker = trackAllStores(t);
  await consumeJobs({ messages: [message] }, f.env, f.transport);
  tracker.assertOpens(1, "admin job");

  assert.deepEqual(message.status(), { acked: true, retried: false });
});

test("the scheduled audit sweep and admin maintenance reuse the active scheduled tick store runtime", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const tickMs = Date.parse("2026-10-03T00:00:00.000Z");
  const createdAt = "2026-10-02T23:00:00.000Z";
  const replyId = "820000000000000099";
  const pendingId = "500000000000000099";

  at.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reply_id) VALUES (?, ?, 'Officer', ?, 'rename', ?, '2026-10-02', ?)").run(REQUEST, OFFICER, CHANNEL, createdAt, replyId);
  at.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, completed_at, reply_job_id, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applied', ?, 'reply-job-1', ?, ?)").run(REQUEST, OFFICER, CHANNEL, createdAt, createdAt, createdAt);
  at.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES (?, ?, 0, 'change', 'applied', ?, 'Applied', ?)").run(`${REQUEST}:0:change`, REQUEST, `${REQUEST}.0`, createdAt);
  at.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'old', ?, '2026-10-02')").run(pendingId, OFFICER, CHANNEL, createdAt);
  at.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'pending', ?, ?)").run(pendingId, OFFICER, CHANNEL, createdAt, createdAt);

  const sent: string[] = [];
  const env = scheduledEnv(at, sent);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const tracker = trackAllStores(t);
  await worker.scheduled({ scheduledTime: tickMs }, env);
  tracker.assertOpens(1, "admin job");

  assert.equal(sent.includes(`audit-log:${REQUEST}:0:change`), true);
  assert.equal(at.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(pendingId)?.["state"], "expired");
});

test("a Discord admin log job opens exactly one store runtime", async t => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});
  await f.mention();
  await applyJob(f, f.transport, NOW, REQUEST);
  f.database.prepare("UPDATE bot_requests SET reply_id = '820000000000000099' WHERE message_id = ?").run(REQUEST);

  const message = queueMessage(`discord-admin-log:${REQUEST}`);

  const tracker = trackAllStores(t);
  await consumeJobs({ messages: [message] }, f.env, f.transport);
  tracker.assertOpens(1, "admin job");

  assert.deepEqual(message.status(), { acked: true, retried: false });
});

test("a Discord admin channel rename undo job opens exactly one store runtime", async t => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});
  await f.mention();
  await f.flush(NOW);
  const undoId = "500000000000000050";

  await f.mention(undoId, "undo that", { reply: f.replyOf(REQUEST) });

  const message = queueMessage(`discord-admin:${undoId}`);

  const tracker = trackAllStores(t);
  await consumeJobs({ messages: [message] }, f.env, f.transport);
  tracker.assertOpens(1, "admin job");

  assert.deepEqual(message.status(), { acked: true, retried: false });
});

function measureAdmin(tracker: ReturnType<typeof trackAllStores>) {
  return async <A>(f: ReturnType<typeof fixture>, work: (env: ReturnType<typeof fixture>["env"], stores: EntryRun<BotOperation>) => Promise<A>): Promise<A> => {
    return runInOpenRuntime(f.env, tracker, stores => work(f.env, stores));
  };
}

test("U09 admin paths run, open zero runtimes when skipped, and keep plain Error", async t => {
  const tracker = trackAllStores(t);

  const measure = measureAdmin(tracker);

  {
    const f = fixture();

    try {
      await measure(f, (env, stores) => runWithStores(stores, resolveDiscordAdmin(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [{ kind: "channel_rename", channel: "prep", name: "raid-prep" }])));
      const rankPlan = await measure(f, (env, stores) => runWithStores(stores, resolveDiscordAdmin(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [{ kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" }])));
      f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Rowan', 'Storm', 'warrior', 'arms', 'melee', 1)").run(MEMBER);
      await measure(f, (env, stores) => runWithStores(stores, resolveDiscordAdmin(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [{ kind: "member_roles", member: "Rowan", role: "tank", mode: "give" }])));
      const step = rankPlan.steps[0];
      assert.ok(step);
      await measure(f, (env, stores) => runWithStores(stores, validateCallerAdminStep(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), step, OFFICER, "officer")));
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'rank', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
      await measure(f, (_env, stores) => runWithStores(stores, approveDiscordAdminPlan({ message_id: REQUEST, requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW }, rankPlan)));
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'rank', ?, '2026-10-05')").run("500000000000000002", OFFICER, CHANNEL, NOW);
      f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'applying', ?, ?)").run("500000000000000002", OFFICER, CHANNEL, JSON.stringify(rankPlan), NOW, NOW);
      await measure(f, (_env, stores) => runWithStores(stores, settleFailed({ message_id: "500000000000000002", requester_id: OFFICER, operation: JSON.stringify(rankPlan), undo_of: null }, { result: "Stopped.", code: "blocked", now: NOW })));
      await measure(f, (_env, stores) => runWithStores(stores, failureResult("500000000000000099", "Stopped.", { undo: false })));

      const unrelatedProgram = processDiscordAdminJob({ id: "x", job_key: "x", kind: "other_kind", payload: "{}", state: "created", attempts: 0, lease: 0, error: null, result_ref: null, created_at: NOW, updated_at: NOW, finished_at: null }, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()));
      assert.ok(Exit.isExit(unrelatedProgram));

      const unrelated = await runWithoutOpening(unrelatedProgram);
      assert.equal(unrelated, false);

      await assert.rejects(
        () => runEffect(f.env.DB, settleFailed({ message_id: REQUEST, requester_id: OFFICER, operation: "{bad", undo_of: null }, { result: "x", code: "blocked", now: NOW })),
        SyntaxError,
      );

      f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('discord-admin:500000000000000077', 'discord-admin:500000000000000077', 'discord_admin_apply', ?, 'created', ?, ?)").run(JSON.stringify({ message_id: "500000000000000077" }), NOW, NOW);
      const missingJob = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: "discord-admin:500000000000000077" })));
      assert.ok(missingJob);
      f.database.prepare("UPDATE discord_admin_lock SET token = 'other', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
      await assert.rejects(
        () => runEffect(f.env, processDiscordAdminJob(missingJob, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))),
        error => error instanceof Error && error.message === "Another Discord admin request is running",
      );
      f.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
      f.database.prepare("UPDATE jobs SET state = 'created', attempts = 0 WHERE id = 'discord-admin:500000000000000077'").run();
      await assert.rejects(
        () => runEffect(f.env, processDiscordAdminJob(missingJob, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))),
        error => error instanceof Error && error.message === "Admin audit row is missing",
      );
    } finally { f.close(); }
  }

  {
    const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

    try {
      await f.mention();
      const job = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${REQUEST}` })));
      assert.ok(job);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      f.database.prepare("UPDATE bot_requests SET reply_id = '820000000000000099' WHERE message_id = ?").run(REQUEST);
      const logJob = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin-log:${REQUEST}` })));
      assert.ok(logJob);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(logJob, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      const skippedUndo = prepareDiscordUndo({}, { message_id: "500000000000000041", requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW, undo_reply_id: "820000000000000099" });
      assert.ok(Exit.isExit(skippedUndo));
      await measure(f, (_env, stores) => runWithStores(stores, skippedUndo));
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'undo', ?, '2026-10-05')").run("500000000000000050", OFFICER, CHANNEL, NOW);
      await measure(f, (env, stores) => runWithStores(stores, prepareDiscordUndo(env, { message_id: "500000000000000042", requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, undo_reply_id: "820000000000000099" })));
      await measure(f, (env, stores) => runWithStores(stores, prepareDiscordUndo(env, { message_id: "500000000000000050", requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW, undo_reply_id: "820000000000000099" })));
      f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES (?, ?, 'discord_admin_apply', ?, 'created', ?, ?)").run("discord-admin:500000000000000050", "discord-admin:500000000000000050", JSON.stringify({ message_id: "500000000000000050" }), NOW, NOW);
      const undoJob = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: "discord-admin:500000000000000050" })));
      assert.ok(undoJob);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(undoJob, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      const controlsJob = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin-controls:${REQUEST}` })));
      assert.ok(controlsJob);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(controlsJob, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
    } finally { f.close(); }
  }

  {
    const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" } });

    try {
      await f.mention();
      const job = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${REQUEST}` })));
      assert.ok(job);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "raider");
      await f.flush(NOW);
      const undoId = "500000000000000050";
      await f.mention(undoId, "undo that", { reply: f.replyOf(REQUEST) });
      const undoJob = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${undoId}` })));
      assert.ok(undoJob);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(undoJob, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");
    } finally { f.close(); }
  }

  {
    const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "Member", mode: "give" } }, PROD_VARS.DISCORD_RANK_ROLE_IDS, "absent");

    try {
      await f.mention();
      const job = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${REQUEST}` })));
      assert.ok(job);
      await measure(f, (env, stores) => runWithStores(stores, processDiscordAdminJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))));
      assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "member");
    } finally { f.close(); }
  }

  {
    const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

    try {
      await measure(f, (env, stores) => runWithStores(stores, runDiscordAdminMaintenance(env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))));
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reply_id) VALUES (?, ?, 'Officer', ?, 'old', ?, '2026-10-05', '820000000000000099')").run(REQUEST, OFFICER, CHANNEL, NOW);
      f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)").run(REQUEST, OFFICER, CHANNEL, JSON.stringify({ kind: "operations", steps: [] }), NOW, NOW);
      f.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES (?, ?, 0, 'change', 'applied', ?, 'Applied', ?)").run(`${REQUEST}:0:change`, REQUEST, `${REQUEST}.0`, NOW);
      await measure(f, (env, stores) => runWithStores(stores, runDiscordAdminMaintenance(env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))));
    } finally { f.close(); }
  }
});

test("U10 admin tool, read tool, and officer command paths run inside an open runtime and run", async t => {
  const tracker = trackAllStores(t);

  const measure = measureAdmin(tracker);

  {
    const f = fixture();

    try {
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'rename', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);

      const findTool = async (stores: EntryRun<BotOperation>, env: ReturnType<typeof fixture>["env"], requestId: string, name: string) => {
        const found = (effectToolsIn(stores, adminTools({ env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), requestId, requester: OFFICER, channelId: CHANNEL, now: NOW }))).find(item => item.definition.function.name === name);
        assert.ok(found);

        return found;
      };

      await measure(f, async (env, stores) => runPure((await findTool(stores, env, REQUEST, "channel_update")).run("{bad")));
      const firstRes = await measure(f, async (env, stores) => runPure((await findTool(stores, env, REQUEST, "channel_update")).run(JSON.stringify({ channelId: "820000000000000002", name: "raid-prep" }), { id: "call-1" })));
      assert.equal(JSON.parse(firstRes).ok, true);
      await measure(f, async (env, stores) => runPure((await findTool(stores, env, REQUEST, "channel_update")).run(JSON.stringify({ channelId: "820000000000000002", name: "raid-prep" }), { id: "call-1" })));

      f.state(`member_fields:${MEMBER}`, { user: { id: MEMBER, username: "Rowan" }, nick: null });
      const officerRole = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer;
      const raiderRole = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).raider;
      const rankRes = await measure(f, async (env, stores) => runPure((await findTool(stores, env, REQUEST, "member_roles")).run(JSON.stringify({ memberId: MEMBER, roleId: raiderRole, mode: "give" }), { id: "call-2" })));
      assert.equal(JSON.parse(rankRes).ok, true);
      const refusedRes = await measure(f, async (env, stores) => runPure((await findTool(stores, env, REQUEST, "member_roles")).run(JSON.stringify({ memberId: MEMBER, roleId: officerRole, mode: "give" }), { id: "call-3" })));
      assert.equal(JSON.parse(refusedRes).ok, false);

      const undoReq = "500000000000000050";
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'undo', ?, '2026-10-05')").run(undoReq, OFFICER, CHANNEL, NOW);
      const undoRes = await measure(f, async (env, stores) => runPure((await findTool(stores, env, undoReq, "undo")).run(JSON.stringify({ changeId: REQUEST }), { id: "call-undo" })));
      assert.equal(JSON.parse(undoRes).ok, true);
      await measure(f, async (env, stores) => runPure((await findTool(stores, env, undoReq, "undo")).run(JSON.stringify({ changeId: "not-a-snowflake" }))));

      const multiReq = "500000000000000060";
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'multi', ?, '2026-10-05')").run(multiReq, OFFICER, CHANNEL, NOW);
      const multiRun = await runInOpenRuntime(f.env, tracker, async stores => runPure((await findTool(stores, f.env, multiReq, "channel_update")).run(JSON.stringify({ channelId: "820000000000000002", name: "raid-ops", topic: "Bring consumes" }), { id: "call-multi" })));
      assert.equal(JSON.parse(multiRun).ok, true);
    } finally { f.close(); }
  }

  {
    const f = fixture();

    try {
      const readTool = async (stores: EntryRun<BotOperation>, env: ReturnType<typeof fixture>["env"], name: string, req = OFFICER) => {
        const found = (effectToolsIn(stores, discordReadTools(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), req))).find(item => item.definition.function.name === name);
        assert.ok(found);

        return found;
      };

      await measure(f, async (env, stores) => runPure((await readTool(stores, env, "list_channels")).run("{}")));
      await measure(f, async (env, stores) => runPure((await readTool(stores, env, "list_channels", MEMBER)).run("{}")));
      const findRes = await measure(f, async (env, stores) => runPure((await readTool(stores, env, "find_discord_member")).run(JSON.stringify({ name: "Rowan" }))));
      assert.equal(JSON.parse(findRes).members.length, 1);
      await measure(f, async (env, stores) => runPure((await readTool(stores, env, "recent_admin_changes")).run("{}")));
      await measure(f, async (env, stores) => runPure((await readTool(stores, env, "recent_admin_changes")).run(JSON.stringify({ limit: "bad" }))));
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'Change', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
      f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, result, completed_at, created_at, expires_at) VALUES (?, ?, ?, ?, 'failed', 'Failed', ?, ?, ?)").run(REQUEST, OFFICER, CHANNEL, JSON.stringify({ kind: "operations", steps: [] }), NOW, NOW, NOW);
      f.database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, 'c1', 0, 1, ?, ?)").run(REQUEST, JSON.stringify({ ok: false, changeId: REQUEST, applied: [], failedStep: "Set member rank", error: "Ranks come from the guild roster, and only the GM can give or take the Officer rank." }), NOW);
      f.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES ('a1', ?, 0, 'change', 'failed', 'op', '<@o> | Set member rank | Failed', ?)").run(REQUEST, NOW);
      const histRes = await measure(f, async (env, stores) => runPure((await readTool(stores, env, "recent_admin_changes")).run(JSON.stringify({ limit: 8 }))));
      assert.equal(JSON.parse(histRes).changes[0].failures.length, 1);
    } finally { f.close(); }
  }

  {
    const f = fixture();

    try {
      const trial = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).trial;
      await measure(f, (env, stores) => {
        const skipped = handleOfficerDiscordCommand({ id: "600000000000000001", actorId: OFFICER, token: "t", channelId: null, name: "discord", path: ["discord", "access"], values: new Map(), users: {} }, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW });
        assert.ok(Exit.isExit(skipped));

        return runWithStores(stores, skipped);
      });
      await measure(f, (env, stores) => runWithStores(stores, handleOfficerDiscordCommand({ id: "600000000000000002", actorId: MEMBER, token: "t", channelId: CHANNEL, name: "discord", path: ["discord", "access"], values: new Map(), users: {} }, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW })));
      const accessResp = await measure(f, (env, stores) => runWithStores(stores, handleOfficerDiscordCommand({ id: "600000000000000003", actorId: OFFICER, token: "t", channelId: CHANNEL, name: "discord", path: ["discord", "access"], values: new Map([["channel", "820000000000000001"], ["role", trial], ["level", "see"]]), users: {} }, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW })));
      assert.match(await accessResp.text(), /will make that change/u);
      const roleResp = await measure(f, (env, stores) => runWithStores(stores, handleOfficerDiscordCommand({ id: "600000000000000004", actorId: OFFICER, token: "t", channelId: CHANNEL, name: "discord", path: ["discord", "role-create"], values: new Map([["name", "NewRole"]]), users: {} }, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW })));
      assert.match(await roleResp.text(), /will make that change/u);
    } finally { f.close(); }
  }
});

test("handleRequest routes agent-tools and /officer discord interactions with runtime checks for authentication and permission decisions", async t => {
  const f = fixture();
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});

  const secret = "synthetic-run-token-secret-at-least-32-chars";
  const { publicKey, sign } = await createInteractionSigner("https://bot.test");
  const env: Env = { ...f.env, AGENT_RUN_TOKEN_SECRET: secret, DISCORD_PUBLIC_KEY: publicKey };
  const dmChannel = "820000000000000099";

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'hi', ?, '2026-10-05')").run(REQUEST, OFFICER, dmChannel, NOW);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'dm:1', 'running', 'w1', ?, ?)").run(REQUEST, new Date(Date.now() + 60_000).toISOString(), NOW);
  const memberReq = "500000000000000088";
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Member', ?, 'hi', ?, '2026-10-05')").run(memberReq, MEMBER, dmChannel, NOW);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'dm:2', 'running', 'w1', ?, ?)").run(memberReq, new Date(Date.parse(NOW) + 60_000).toISOString(), NOW);

  const exp = Math.floor(Date.parse(NOW) / 1_000) + 300;
  const officerToken = await signRunToken(secret, { v: 1, requester: OFFICER, guild: env.DISCORD_GUILD_ID, channel: dmChannel, dm: true, run: REQUEST, exp });
  const memberToken = await signRunToken(secret, { v: 1, requester: MEMBER, guild: env.DISCORD_GUILD_ID, channel: dmChannel, dm: true, run: memberReq, exp });

  const tracker = trackAllStores(t);
  const unauth = await handleRequest(new Request("https://bot.test/agent-tools/read/list_channels", { method: "POST", body: "{}" }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));
  assert.equal(unauth.status, 401);
  tracker.assertOpens(0, "through unauth");

  const denied = await handleRequest(new Request("https://bot.test/agent-tools/write/channel_update", { method: "POST", headers: { authorization: `Bearer ${memberToken}` }, body: JSON.stringify({ callId: "m1", arguments: "{}" }) }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));
  assert.equal(denied.status, 403);
  tracker.assertOpens(1, "through denied");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM discord_admin_requests").get()?.count, 0);

  const listRes = await handleRequest(new Request("https://bot.test/agent-tools/read/list_channels", { method: "POST", headers: { authorization: `Bearer ${officerToken}` }, body: JSON.stringify({ callId: "l1", arguments: "{}" }) }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));
  assert.equal(listRes.status, 200);
  tracker.assertOpens(2, "through listRes");

  const historyRes = await handleRequest(new Request("https://bot.test/agent-tools/read/recent_admin_changes", { method: "POST", headers: { authorization: `Bearer ${officerToken}` }, body: JSON.stringify({ callId: "h1", arguments: "{}" }) }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));
  assert.equal(historyRes.status, 200);
  tracker.assertOpens(3, "through historyRes");

  const writeRes = await handleRequest(new Request("https://bot.test/agent-tools/write/channel_update", { method: "POST", headers: { authorization: `Bearer ${officerToken}` }, body: JSON.stringify({ callId: "w1", arguments: JSON.stringify({ channelId: "820000000000000002", name: "raid-prep" }) }) }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));
  assert.equal(writeRes.status, 200);
  tracker.assertOpens(4, "through writeRes");

  const patches: string[] = [];

  const interactionTransport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (init?.method === "PATCH" && url.includes("/webhooks/")) {
      patches.push(String(init.body));

      return Response.json({});
    }

    return f.transport(input, init);
  };

  const dmPending: Promise<void>[] = [];

  const dmCmd = await handleRequest(await sign({
    id: "600000000000000090",
    type: 2,
    application_id: env.DISCORD_APPLICATION_ID,
    user: { id: OFFICER, username: "Officer" },
    token: "tok",
    data: { name: "officer", options: [{ name: "server", type: 2, options: [{ name: "role-create", type: 1, options: [{ name: "name", type: 3, value: "RoleA" }] }] }] },
  }), env, { waitUntil(work) { dmPending.push(work); } }, undefined, interactionTransport, () => new Date(NOW));

  assert.equal(dmCmd.status, 200);
  await Promise.all(dmPending);
  tracker.assertOpens(4, "through dmPending");
  assert.match(patches.join("\n"), /server channel/u);

  const pending: Promise<void>[] = [];

  const validCmd = await handleRequest(await sign({
    id: "600000000000000091",
    type: 2,
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: env.DISCORD_GUILD_ID,
    channel_id: CHANNEL,
    member: { user: { id: OFFICER, username: "Officer" } },
    token: "tok",
    data: { name: "officer", options: [{ name: "server", type: 2, options: [{ name: "role-create", type: 1, options: [{ name: "name", type: 3, value: "RoleB" }] }] }] },
  }), env, { waitUntil(work) { pending.push(work); } }, undefined, interactionTransport, () => new Date(NOW));

  assert.equal(validCmd.status, 200);
  await Promise.all(pending);
  tracker.assertOpens(5, "through pending");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM discord_admin_requests WHERE message_id = '600000000000000091'").get()?.["n"], 1);
});

test("a Discord admin change that loses its run lease returns the lease stop and leaves the step receipt unchanged", async t => {
  const f = fixture();
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});

  const secret = "synthetic-run-token-secret-at-least-32-chars";
  const env: Env = { ...f.env, AGENT_RUN_TOKEN_SECRET: secret };
  const dmChannel = "820000000000000099";

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'hi', ?, '2026-10-05')").run(REQUEST, OFFICER, dmChannel, NOW);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'dm:1', 'running', 'w1', ?, ?)").run(REQUEST, new Date(Date.now() + 60_000).toISOString(), NOW);
  const token = await signRunToken(secret, { v: 1, requester: OFFICER, guild: env.DISCORD_GUILD_ID, channel: dmChannel, dm: true, run: REQUEST, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });
  const receipts = () => JSON.stringify(f.database.prepare("SELECT * FROM discord_admin_steps ORDER BY 1, 2").all());

  const losing: typeof fetch = async (input, init) => {
    const response = await f.transport(input, init);
    f.database.prepare("UPDATE bot_runs SET state = 'done', lease_until = '2000-01-01T00:00:00.000Z' WHERE run_id = ?").run(REQUEST);

    return response;
  };

  const response = await handleRequest(new Request("https://bot.test/agent-tools/write/channel_update", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: "lost", arguments: JSON.stringify({ channelId: "820000000000000002", name: "raid-prep" }) }) }), env, { waitUntil() {} }, undefined, losing, () => new Date(NOW));

  assert.equal(response.status, 409);
  assert.equal(receipts(), JSON.stringify([{ message_id: REQUEST, step: 0, resource_id: null, state: "running", result: null }]));
});

test("undo of a created role fails closed when member pagination stalls and does not delete the role", async t => {
  const f = fixture();
  t.after(() => { f.close(); });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});

  const secret = "synthetic-run-token-secret-at-least-32-chars";
  const env: Env = { ...f.env, AGENT_RUN_TOKEN_SECRET: secret };
  const dmChannel = "820000000000000099";

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'create role', ?, '2026-10-05')").run(REQUEST, OFFICER, dmChannel, NOW);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'dm:1', 'running', 'w1', ?, ?)").run(REQUEST, new Date(Date.now() + 60_000).toISOString(), NOW);
  const undoReq = "500000000000000077";
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'undo role', ?, '2026-10-05')").run(undoReq, OFFICER, dmChannel, NOW);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'dm:2', 'running', 'w1', ?, ?)").run(undoReq, new Date(Date.now() + 60_000).toISOString(), NOW);

  const exp = Math.floor(Date.parse(NOW) / 1_000) + 300;
  const createToken = await signRunToken(secret, { v: 1, requester: OFFICER, guild: env.DISCORD_GUILD_ID, channel: dmChannel, dm: true, run: REQUEST, exp });
  const undoToken = await signRunToken(secret, { v: 1, requester: OFFICER, guild: env.DISCORD_GUILD_ID, channel: dmChannel, dm: true, run: undoReq, exp });

  const createRes = await handleRequest(new Request("https://bot.test/agent-tools/write/role_create", {
    method: "POST",
    headers: { authorization: `Bearer ${createToken}` },
    body: JSON.stringify({ callId: "rc1", arguments: JSON.stringify({ name: "TempRole" }) }),
  }), env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));

  assert.equal(createRes.status, 200);
  const created = JSON.parse(JSON.parse(await createRes.text()).text);
  assert.equal(created.ok, true);

  const stalledPage = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: String(800_000_000_000_000_000n + BigInt(index)), username: `m${index}` },
    roles: [],
  }));

  let deletedRole = false;

  const stalledTransport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("/members?limit=1000")) return Response.json(stalledPage);

    if (init?.method === "DELETE" && url.includes("/roles/")) deletedRole = true;

    return f.transport(input, init);
  };

  const undoRes = await handleRequest(new Request("https://bot.test/agent-tools/write/undo", {
    method: "POST",
    headers: { authorization: `Bearer ${undoToken}` },
    body: JSON.stringify({ callId: "u1", arguments: JSON.stringify({ changeId: REQUEST }) }),
  }), env, { waitUntil() {} }, undefined, stalledTransport, () => new Date(NOW));

  assert.equal(undoRes.status, 200);
  const undone = JSON.parse(JSON.parse(await undoRes.text()).text);
  assert.match(String(undone.result), /could not check all members/u);
  assert.equal(deletedRole, false);
});
