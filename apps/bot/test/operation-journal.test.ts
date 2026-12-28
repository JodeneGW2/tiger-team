import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DISCORD_POST_MARKER_PREFIX, withHiddenMarker } from "@tiger/core/discord";
import { PROD_VARS } from "../prod-vars.ts";
import { approveDiscordAdminPlan, processDiscordAdminJob, queueApply, runDiscordAdminMaintenance } from "../src/discord-admin.ts";
import { resolveDiscordAdmin } from "../src/discord-admin-plan.ts";
import { FencedWrite, beginSending, completeEntry, prepareEntry, readEntry, takeEntry } from "../src/operation-journal.ts";
import type { JournalWriter } from "../src/stores/operation-journal-store.ts";
import { run } from "./run-effect.ts";
import { CHANNEL, fixture, keepBatch, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { applyJob, botLogPosts, discordWrites, faultyTransport, journalRows, LATER, outboxRows } from "./discord-admin-faults.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";

const PREP = "820000000000000002";

const LOG = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;

const rename = { response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } };

const create = { response: { kind: "channel_create", name: "raid-notes", type: "text" } };

const renamesPrep = (method: string, url: string) => method === "PATCH" && url.includes(`/channels/${PREP}`);

const createsChannel = (method: string, url: string) => method === "POST" && url.endsWith("/channels");

type Fixture = ReturnType<typeof fixture>;

async function channelNames(f: Fixture): Promise<string[]> {
  return (await (await f.transport(`https://discord.com/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`)).json()).map((channel: { name: string }) => channel.name);
}

const requestRow = (f: Fixture, id: string = REQUEST) => f.database.prepare("SELECT state, result FROM discord_admin_requests WHERE message_id = ?").get(id);

test("a write saves its intent before the send and its result after it, with the fence, the operation ID and the audit reason", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    const sent = faultyTransport(f.transport);

    const seen: ReturnType<typeof journalRows> = [];

    const watching: typeof fetch = async (input, init) => {
      const [row] = journalRows(f);

      if ((init?.method ?? "GET") === "PATCH" && String(input).includes(`/channels/${PREP}`) && row !== undefined) seen.push(row);

      return sent.transport(input, init);
    };

    await applyJob(f, watching);
    const intent = seen[0];

    assert.equal(intent?.state, "sending", "the row is in the sending state when the call is made");
    assert.equal(intent?.operation_id, `${REQUEST}.0.0`);
    assert.ok(intent?.fence, "the fence is saved before the send");
    const saved = JSON.parse(intent?.snapshot ?? "{}");
    assert.equal(saved.before.name, "prep", "the before-state is saved before the send");
    assert.equal(saved.after.name, "raid-prep", "the expected after-state is saved before the send");

    const [row] = journalRows(f);
    assert.equal(row?.state, "applied");
    assert.equal(row?.done, 1);
    assert.equal(row?.fence, intent?.fence, "the same worker completed it");
    assert.deepEqual(sent.reasons, [`Tiger Team operation ${REQUEST}.0.0`], "the write names its operation in the Discord audit log");
    assert.equal(requestRow(f)?.state, "applied");
  } finally { f.close(); }
});

test("a crash before the send repeats the write once, from a prepared or a sending row", async () => {
  for (const state of ["sending", "prepared"]) {
    const f = fixture(rename);

    try {
      await f.mention();
      const lost = faultyTransport(f.transport, [{ when: renamesPrep, mode: "before" }]);

      await assert.rejects(applyJob(f, lost.transport), TypeError);
      assert.equal(discordWrites(f, "PATCH", `%/channels/${PREP}`), 0, "the call never reached Discord");
      assert.ok((await channelNames(f)).includes("prep"), "Discord did not take the rename");
      assert.equal(journalRows(f)[0]?.state, "sending");

      if (state === "prepared") f.database.prepare("UPDATE discord_admin_effects SET state = 'prepared'").run();
      const again = faultyTransport(f.transport);

      await applyJob(f, again.transport, LATER);
      assert.deepEqual((await channelNames(f)).filter(name => name.endsWith("prep")), ["raid-prep"], state);
      assert.equal(again.writes.filter(write => write.startsWith("PATCH")).length, 1, `${state}: one write after the restart`);
      assert.equal(journalRows(f)[0]?.state, "applied");
      assert.equal(requestRow(f)?.state, "applied");
    } finally { f.close(); }
  }
});

test("a crash after the update was sent and before the journal closed completes from the live value, with no second write", async () => {
  for (const mode of ["after", "bad_gateway", "timeout", "abort"] as const) {
    const f = fixture(rename);

    try {
      await f.mention();
      const lost = faultyTransport(f.transport, [{ when: renamesPrep, mode }]);

      const attempt = applyJob(f, lost.transport);

      if (mode === "timeout" || mode === "abort") await assert.rejects(attempt, /timed out|aborted/u);
      else await assert.rejects(attempt);
      assert.equal(outboxRows(f).length, 0);
      assert.deepEqual((await channelNames(f)).filter(name => name.endsWith("prep")), ["raid-prep"], "Discord took the rename");
      assert.equal(journalRows(f)[0]?.state, "sending", "the journal did not see the answer");
      assert.equal(requestRow(f)?.state, "applying");

      const again = faultyTransport(f.transport);

      await applyJob(f, again.transport, LATER);
      assert.deepEqual(again.writes.filter(write => write.startsWith("PATCH")), [], `${mode}: the live value is the expected one, so nothing is sent again`);
      assert.equal(discordWrites(f, "PATCH", `%/channels/${PREP}`), 1, "one rename in all");
      assert.equal(journalRows(f)[0]?.state, "applied");
      assert.equal(requestRow(f)?.state, "applied");
      assert.equal(outboxRows(f).length, 1);
    } finally { f.close(); }
  }
});

test("a worker that stops after the journal closed and before the step marker does not write again, and a completed key returns its saved result", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_create", name: "raid-notes", type: "text" }, { kind: "channel_rename", channel: "prep", name: "raid-prep" }] } });

  try {
    await f.mention();
    let crashed = false;
    const prepare = f.env.DB.prepare.bind(f.env.DB);

    const db = { ...f.env.DB, ...keepBatch(f.env.DB), prepare: (sql: string) => {
      if (!crashed && sql.includes("UPDATE discord_admin_steps SET state = 'done', resource_id")) {
        crashed = true;
        throw new TypeError("Synthetic stop");
      }

      return prepare(sql);
    } };

    await assert.rejects(applyJob(f, f.transport, NOW, REQUEST, { ...f.env, DB: db }), TypeError);
    assert.equal(journalRows(f)[0]?.state, "applied", "the create is journaled as applied");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.n, 0, "the step marker is missing");

    const again = faultyTransport(f.transport);

    await applyJob(f, again.transport, LATER);
    assert.equal(again.writes.filter(write => write.startsWith("POST")).length, 0, "the saved create result is used, so no second channel is made");
    assert.equal((await channelNames(f)).filter(name => name === "raid-notes").length, 1);
    assert.equal(requestRow(f)?.state, "applied");
    assert.deepEqual(outboxRows(f).map(row => [row.step, row.result]), [[0, "applied"], [1, "applied"]]);
  } finally { f.close(); }
});

test("a create whose response was lost is found again from the audit log by its operation ID, and is not made twice", async () => {
  for (const mode of ["after", "bad_gateway"] as const) {
    const f = fixture(create);

    try {
      await f.mention();
      const lost = faultyTransport(f.transport, [{ when: createsChannel, mode }]);

      await assert.rejects(applyJob(f, lost.transport));
      assert.equal((await channelNames(f)).filter(name => name === "raid-notes").length, 1, "Discord made the channel");
      assert.equal(journalRows(f)[0]?.state, "sending");

      const again = faultyTransport(f.transport);

      await applyJob(f, again.transport, LATER);
      assert.equal(again.writes.filter(write => write.startsWith("POST")).length, 0, `${mode}: no second create`);
      assert.equal((await channelNames(f)).filter(name => name === "raid-notes").length, 1);
      const made = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);
      assert.match(made, /^\d{17,20}$/u, "the step knows the channel that Discord made");
      assert.equal(JSON.parse(journalRows(f)[0]?.snapshot ?? "{}").target, made);
      assert.equal(journalRows(f)[0]?.state, "applied");
      assert.equal(requestRow(f)?.state, "applied");
      assert.match(outboxRows(f)[0]?.line ?? "", new RegExp(made, "u"), "the log line names the new channel");
    } finally { f.close(); }
  }
});

test("a lost create with no audit evidence ends uncertain and is never repeated, and a name is not evidence", async () => {
  const cases = [
    { name: "the bot cannot read the audit log", lost: "after" as const, setup: async (f: Fixture) => { f.fakeDb.prepare("INSERT INTO state(key, value) VALUES ('audit_log_denied', 'yes')").run(); } },
    { name: "the audit log has no entry for this operation, and another channel has the same name", lost: "before" as const, setup: async (f: Fixture) => {
      const made = await f.transport(`https://discord.com/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`, { method: "POST", headers: { "Content-Type": "application/json", "X-Audit-Log-Reason": "Someone%20else%20made%20it" }, body: JSON.stringify({ name: "raid-notes", type: 0 }) });
      assert.equal(made.status, 200);
    } },
  ];

  for (const item of cases) {
    const f = fixture(create);

    try {
      await f.mention();
      await item.setup(f);
      const lost = faultyTransport(f.transport, [{ when: createsChannel, mode: item.lost }]);

      await assert.rejects(applyJob(f, lost.transport));
      const creates = () => discordWrites(f, "POST", "%/channels");
      const before = creates();
      const again = faultyTransport(f.transport);

      await applyJob(f, again.transport, LATER);
      assert.equal(again.writes.filter(write => write.startsWith("POST")).length, 0, `${item.name}: no second create`);
      assert.equal(creates(), before, item.name);
      assert.equal(journalRows(f)[0]?.state, "uncertain", item.name);
      assert.equal(requestRow(f)?.state, "failed");
      assert.match(String(requestRow(f)?.result), /unknown result/u);
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.n, 0, "the step is not done: no resource was adopted");
      assert.deepEqual(outboxRows(f).map(row => [row.step, row.result]), [[0, "uncertain"]], item.name);
      assert.match(outboxRows(f)[0]?.line ?? "", /Uncertain/u);
    } finally { f.close(); }
  }
});

test("a worker that lost the fence cannot start, send or complete a write", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    const { promise: gate, resolve: release } = deferred();
    const { promise: held, resolve: reached } = deferred();
    const prepare = f.env.DB.prepare.bind(f.env.DB);

    const db = { ...f.env.DB, ...keepBatch(f.env.DB), prepare: (sql: string) => {
      const statement = prepare(sql);

      if (!sql.includes("UPDATE discord_admin_effects SET state = 'sending'")) return statement;

      return { ...statement, bind: (...values: Parameters<typeof statement.bind>) => ({ ...statement.bind(...values), run: async () => {
        reached();
        await gate;

        return statement.bind(...values).run();
      } }) };
    } };

    const a = faultyTransport(f.transport);
    const running = applyJob(f, a.transport, NOW, REQUEST, { ...f.env, DB: db });

    await held;
    const fenceOfA = journalRows(f)[0]?.fence;
    f.database.prepare("UPDATE discord_admin_lock SET token = 'worker-b', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
    f.database.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = ?").run(`discord-admin:${REQUEST}`);
    release();
    await assert.rejects(running, FencedWrite, "worker A stops and leaves the job open for the queue");
    assert.deepEqual(a.writes.filter(write => write.startsWith("PATCH")), [], "worker A sent nothing");
    assert.equal(journalRows(f)[0]?.state, "prepared");
    assert.equal(requestRow(f)?.state, "applying", "worker A settled nothing");

    f.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
    f.database.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", `discord-admin:${REQUEST}`);
    const b = faultyTransport(f.transport);

    await applyJob(f, b.transport, LATER);
    assert.equal(b.writes.filter(write => write.startsWith("PATCH")).length, 1);
    const [row] = journalRows(f);
    assert.equal(row?.state, "applied");
    assert.notEqual(row?.fence, fenceOfA, "the row belongs to worker B");
  } finally { f.close(); }
});

test("a worker that loses the fence just before the send reopens the row, so the next worker creates once and without a doubt", async () => {
  const f = fixture(create);

  try {
    await f.mention();
    const { promise: gate, resolve: release } = deferred();
    const { promise: held, resolve: reached } = deferred();
    let waiting = false;
    const prepare = f.env.DB.prepare.bind(f.env.DB);

    const db = { ...f.env.DB, ...keepBatch(f.env.DB), prepare: (sql: string) => {
      const statement = prepare(sql);

      if (waiting || !sql.includes("SELECT 1 AS held FROM discord_admin_lock")) return statement;
      waiting = true;

      return { ...statement, bind: (...values: Parameters<typeof statement.bind>) => ({ ...statement.bind(...values), first: async <T extends object>() => {
        reached();
        await gate;

        return statement.bind(...values).first<T>();
      } }) };
    } };

    const a = faultyTransport(f.transport);
    const running = applyJob(f, a.transport, NOW, REQUEST, { ...f.env, DB: db });

    await held;
    assert.equal(journalRows(f)[0]?.state, "sending", "worker A is past the sending mark and before the send");
    f.database.prepare("UPDATE discord_admin_lock SET token = 'worker-b', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
    f.database.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = ?").run(`discord-admin:${REQUEST}`);
    release();
    await assert.rejects(running, FencedWrite);
    assert.deepEqual(a.writes.filter(write => write.startsWith("POST")), [], "worker A sent nothing");
    assert.equal(journalRows(f)[0]?.state, "prepared", "the stopped send is not left as a doubt");

    f.database.prepare("UPDATE discord_admin_lock SET token = NULL, lease_until = 0 WHERE id = 1").run();
    const b = faultyTransport(f.transport);

    await applyJob(f, b.transport, LATER);
    assert.equal(b.writes.filter(write => write.startsWith("POST")).length, 1, "worker B creates the channel once");
    assert.equal(journalRows(f)[0]?.state, "applied");
    assert.equal(requestRow(f)?.state, "applied");
  } finally { f.close(); }
});

test("a rate-limited first send that lost the lock is not sent again, with a route limit and with a global limit", async () => {
  for (const global of [false, true]) {
    const f = fixture(rename);

    try {
      await f.mention();
      let sends = 0;

      const limited: typeof fetch = async (input, init) => {
        if (!renamesPrep(init?.method ?? "GET", String(input))) return f.transport(input, init);
        sends += 1;
        f.database.prepare("UPDATE discord_admin_lock SET token = 'worker-b', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);

        return Response.json({ message: "You are being rate limited.", retry_after: 0, global }, { status: 429, headers: global ? { "x-ratelimit-global": "true" } : {} });
      };

      await assert.rejects(applyJob(f, limited), FencedWrite);
      assert.equal(sends, 1, `${global ? "global" : "route"} limit: no second send`);
      assert.notEqual(journalRows(f)[0]?.state, "sending", "a limited send is settled, not left as a doubt");
    } finally { f.close(); }
  }
});

test("the journal refuses the late completion of a stale fence and keeps the new owner's row", async () => {
  const f = fixture(rename);

  try {
    const key = { message: REQUEST, step: 0, action: 0 };
    const worker = (token: string): JournalWriter => ({ token });
    const lock = (token: string) => f.database.prepare("UPDATE discord_admin_lock SET token = ?, lease_until = ? WHERE id = 1").run(token, Date.now() + 60_000);
    f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
    f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, NOW);

    lock("a");
    await run(f.env.DB, prepareEntry(key, { snapshot: "{}", writer: worker("a"), now: NOW }));
    await run(f.env.DB, beginSending(key, { writer: worker("a"), now: NOW }));
    lock("b");
    const open = await run(f.env.DB, readEntry(key));
    assert.ok(open);
    await run(f.env.DB, takeEntry(key, { from: open, to: "sending", writer: worker("b"), now: NOW }));

    await assert.rejects(run(f.env.DB, completeEntry(key, { snapshot: "{\"stale\":true}", fence: "a", now: NOW })), FencedWrite);
    await assert.rejects(run(f.env.DB, takeEntry(key, { from: open, to: "prepared", writer: worker("a"), now: NOW })), FencedWrite, "A cannot take the row back");
    await assert.rejects(run(f.env.DB, beginSending(key, { writer: worker("a"), now: NOW })), FencedWrite);
    const after = await run(f.env.DB, readEntry(key));
    assert.equal(after?.fence, "b");
    assert.equal(after?.state, "sending");
    assert.equal(after?.snapshot, "{}", "the stale snapshot was not written");
    await run(f.env.DB, completeEntry(key, { snapshot: "{\"owner\":\"b\"}", fence: "b", now: NOW }));
    assert.equal((await run(f.env.DB, readEntry(key)))?.state, "applied");
  } finally { f.close(); }
});

test("duplicate queue delivery of the apply job writes once, whether the copies come one after the other or at once", async () => {
  const f = fixture(create);

  try {
    await f.mention();
    const seen = faultyTransport(f.transport);

    const results = await Promise.allSettled([applyJob(f, seen.transport), applyJob(f, seen.transport), applyJob(f, seen.transport)]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1, "one copy runs; the others are asked to retry");
    await applyJob(f, seen.transport, NOW);
    await applyJob(f, seen.transport, LATER);
    assert.equal(seen.writes.filter(write => write.startsWith("POST") && write.endsWith("/channels")).length, 1, "one create");
    assert.equal((await channelNames(f)).filter(name => name === "raid-notes").length, 1);
    assert.equal(journalRows(f).length, 1);
    assert.equal(outboxRows(f).length, 1);
  } finally { f.close(); }
});

async function submit(f: Fixture, id: string, operations: Parameters<typeof resolveDiscordAdmin>[2]): Promise<void> {
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, ?)").run(id, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
  await run(f.env, approveDiscordAdminPlan({ message_id: id, requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW }, await run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), operations))));
  await run(f.env, queueApply(f.env, id, NOW));
}

test("concurrent requests that change the same channel are serialized: the second waits, then reads the first one's result", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    const second = "500000000000000002";
    await submit(f, second, [{ kind: "channel_rename", channel: "prep", name: "prep-final" }]);
    const { promise: gate, resolve: release } = deferred();
    const { promise: started, resolve: inFlight } = deferred();
    const order: string[] = [];

    const slow: typeof fetch = async (input, init) => {
      if (renamesPrep(init?.method ?? "GET", String(input))) {
        order.push(`write ${JSON.parse(String(init?.body)).name}`);
        inFlight();
        await gate;
      }

      return f.transport(input, init);
    };

    const first = applyJob(f, slow, NOW, REQUEST);
    await started;
    await assert.rejects(applyJob(f, slow, NOW, second), /Another Discord admin request is running/u);
    assert.deepEqual(order, ["write raid-prep"]);
    release();
    await first;
    await applyJob(f, slow, LATER, second);
    assert.deepEqual(order, ["write raid-prep", "write prep-final"], "the writes ran one after the other");
    assert.deepEqual((await channelNames(f)).filter(name => name.endsWith("prep") || name.includes("prep")), ["prep-final"]);
    assert.equal(journalRows(f, REQUEST)[0]?.state, "applied");
    assert.equal(journalRows(f, second)[0]?.state, "applied");
    assert.equal(JSON.parse(journalRows(f, second)[0]?.snapshot ?? "{}").before.name, "raid-prep", "the second write read the live value after the first");
  } finally { f.close(); }
});

test("a later step that fails leaves the earlier step applied, the failed row failed, and one log line for each", async () => {
  const f = fixture({ response: { operations: [{ kind: "channel_create", name: "raid-notes", type: "text" }, { kind: "channel_rename", channel: "prep", name: "raid-prep" }] } });

  try {
    await f.mention();
    const refusing: typeof fetch = async (input, init) => renamesPrep(init?.method ?? "GET", String(input)) ? new Response(JSON.stringify({ code: 50013 }), { status: 403 }) : f.transport(input, init);

    await applyJob(f, refusing);
    await f.flush();
    assert.equal(requestRow(f)?.state, "failed");
    assert.deepEqual(journalRows(f).map(row => [row.step, row.state]), [[0, "applied"], [1, "failed"]]);
    assert.deepEqual(outboxRows(f).map(row => [row.step, row.result]), [[0, "applied"], [1, "failed"]]);
    assert.ok((await channelNames(f)).includes("raid-notes"));
    assert.ok((await channelNames(f)).includes("prep"), "the rename did not happen");
    assert.match(outboxRows(f)[0]?.line ?? "", /Undo available/u);
    assert.match(outboxRows(f)[1]?.line ?? "", /Failed/u);
    const lines = botLogPosts(f, LOG);
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /Reply undo to reverse this/u);
    assert.doesNotMatch(lines[1] ?? "", /undo/iu);
  } finally { f.close(); }
});

test("an entry is saved in the same batch as its step, so a failed outbox write leaves the step open and a retry adds the entry without a second write", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    f.database.exec("CREATE TRIGGER outbox_down BEFORE INSERT ON audit_outbox BEGIN SELECT RAISE(ABORT, 'outbox down'); END");
    const first = faultyTransport(f.transport);

    await assert.rejects(applyJob(f, first.transport), /outbox down/u);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.n, 0, "the step marker rolled back with the entry");
    assert.equal(journalRows(f)[0]?.state, "applied", "the journal result is its own saved fact");
    f.database.exec("DROP TRIGGER outbox_down");
    const again = faultyTransport(f.transport);

    await applyJob(f, again.transport, LATER);
    assert.equal(again.writes.filter(write => write.startsWith("PATCH")).length, 0);
    assert.equal(outboxRows(f).length, 1);
    assert.equal(requestRow(f)?.state, "applied");
  } finally { f.close(); }
});

test("a #bot-log outage leaves the entry pending, and the post is retried once when Discord is back", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    f.fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, 'yes')").run(`post_failure:${LOG}`);

    for (let round = 0; round < 3; round += 1) await f.flush().catch(() => undefined);
    assert.equal(requestRow(f)?.state, "applied", "the change itself is not held back by the log");
    assert.equal(outboxRows(f)[0]?.delivered_at, null, "the entry is not delivered");
    assert.equal(botLogPosts(f, LOG).length, 0);
    const post = String(f.database.prepare("SELECT job_id FROM audit_outbox").get()?.job_id);
    assert.match(post, /^audit-log:/u);

    f.fakeDb.prepare("DELETE FROM state WHERE key = ?").run(`post_failure:${LOG}`);
    const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: post })));
    assert.ok(job);
    await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(LATER)));
    assert.equal(botLogPosts(f, LOG).length, 1, "exactly one line reached #bot-log");

    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    assert.ok(outboxRows(f)[0]?.delivered_at);
    await run(f.env, runDiscordAdminMaintenance(f.env, "2026-10-05T02:10:00.000Z", withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush("2026-10-05T02:10:00.000Z");
    assert.equal(botLogPosts(f, LOG).length, 1);
  } finally { f.close(); }
});

test("a post job that ran out of attempts is replaced by a new job on the next sweep", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    await f.flush();
    const [entry] = f.database.prepare("SELECT id, job_id, attempts FROM audit_outbox").all();
    assert.ok(entry);
    f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(String(entry["job_id"]));
    f.database.prepare("UPDATE audit_outbox SET delivered_at = NULL").run();
    const sent: string[] = [];
    Object.assign(f.env, { JOBS: { async send(job: { id: string }) { sent.push(job.id); } } });

    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    const next = f.database.prepare("SELECT job_id, attempts FROM audit_outbox").get();
    assert.equal(next?.["attempts"], 1);
    assert.equal(next?.["job_id"], `audit-log:${String(entry["id"])}:1`);
    assert.deepEqual(sent, [`audit-log:${String(entry["id"])}:1`]);
  } finally { f.close(); }
});

test("a posted line holds who, what, the result and the undo hint, and pings nobody; the saved line keeps the operation and targets", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    await f.flush();
    const [line] = botLogPosts(f, LOG);

    assert.ok(line);
    assert.match(line, new RegExp(`<@${OFFICER}>`, "u"));
    assert.match(line, new RegExp(`\\nRename channel\\nApplied: Discord settings saved\\.\\nOn: <#${PREP}>\\nReply undo to reverse this(\\n|$)`, "u"));
    assert.doesNotMatch(line, / \| |Code |Operation |Targets |Undo available|Undo not/u);
    assert.match(outboxRows(f)[0]?.line ?? "", new RegExp(` \\| Applied: Discord settings saved\\. \\| Code settings_saved \\| Operation ${REQUEST}\\.0 \\| Targets <#${PREP}> \\| Undo available`, "u"));
    const post = JSON.parse(String(f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ?").get(`/api/v10/channels/${LOG}/messages`)?.body));
    assert.deepEqual(post.allowed_mentions, { parse: [] });
  } finally { f.close(); }
});

test("an undo applies only while the live value is the saved one: after an outside edit it reports the conflict and changes nothing", async () => {
  const f = fixture(create);

  try {
    await f.mention();
    await f.flush();
    const made = String(f.database.prepare("SELECT resource_id FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.resource_id);

    assert.equal((await f.transport(`https://discord.com/api/v10/channels/${made}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "scouts" }) })).status, 200);
    const before = discordWrites(f, "DELETE", "%");
    await f.mention("500000000000000050", "undo my last change", { reply: f.replyOf(REQUEST) });
    await f.flush();
    const undone = f.database.prepare("SELECT state, result FROM discord_admin_requests WHERE message_id = ?").get("500000000000000050");

    assert.equal(undone?.["state"], "applied");
    assert.match(String(undone?.["result"]), /Nothing was undone/u);
    assert.match(String(undone?.["result"]), /changed after the request/u);
    assert.equal(discordWrites(f, "DELETE", "%"), before, "nothing was deleted");
    assert.ok((await channelNames(f)).includes("scouts"));
    assert.deepEqual(outboxRows(f, "500000000000000050").map(row => [row.kind, row.result]), [["undo", "skipped"]]);
  } finally { f.close(); }
});

test("an undo write names its own operation in the audit log and runs under the fence", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    await f.flush();
    const seen = faultyTransport(f.transport);
    const undoId = "500000000000000050";

    await f.mention(undoId, "undo that", { reply: f.replyOf(REQUEST) });
    await applyJob(f, seen.transport, NOW, undoId);
    assert.deepEqual(seen.reasons, [`Tiger Team operation ${undoId}.0.0`]);
    assert.ok((await channelNames(f)).includes("prep"), "the rename was undone");
    assert.deepEqual(outboxRows(f, undoId).map(row => [row.kind, row.result]), [["undo", "applied"]]);
    assert.match(outboxRows(f, undoId)[0]?.line ?? "", /Undo not available/u);
  } finally { f.close(); }
});

test("a timeout that was sent and lost keeps its first expiry: the retry does not extend it", async () => {
  const f = fixture({ response: { operations: [{ kind: "member_timeout", member: "Rowan", minutes: 10 }] } });

  try {
    await f.mention();
    const lost = faultyTransport(f.transport, [{ when: (method, url) => method === "PATCH" && url.includes(`/members/${MEMBER}`), mode: "after" }]);

    await assert.rejects(applyJob(f, lost.transport));
    const first = JSON.parse(String(f.fakeDb.prepare("SELECT value FROM state WHERE key = ?").get(`member_fields:${MEMBER}`)?.value)).communication_disabled_until;
    assert.equal(first, "2026-10-05T02:10:00.000Z");
    const again = faultyTransport(f.transport);

    await applyJob(f, again.transport, LATER);
    assert.deepEqual(again.writes.filter(write => write.startsWith("PATCH")), [], "no second timeout write");
    assert.equal(JSON.parse(String(f.fakeDb.prepare("SELECT value FROM state WHERE key = ?").get(`member_fields:${MEMBER}`)?.value)).communication_disabled_until, first);
    assert.equal(requestRow(f)?.state, "applied");
  } finally { f.close(); }
});

test("a request that runs out of queue attempts closes its open rows as uncertain and logs the uncertain step", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    const lost = faultyTransport(f.transport, [{ when: renamesPrep, mode: "after" }]);

    await assert.rejects(applyJob(f, lost.transport));
    f.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(`discord-admin:${REQUEST}`);
    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    assert.equal(requestRow(f)?.state, "failed");
    assert.equal(journalRows(f)[0]?.state, "uncertain");
    assert.deepEqual(outboxRows(f).map(row => [row.step, row.result]), [[0, "uncertain"]]);
  } finally { f.close(); }
});

test("a running step with no journal row never sent anything, so the create goes ahead", async () => {
  const f = fixture({ response: { operations: [{ kind: "role_create", name: "Created once" }] } });

  try {
    await f.mention();
    f.database.prepare("INSERT INTO discord_admin_steps(message_id, step, state) VALUES (?, 0, 'running')").run(REQUEST);
    const seen = faultyTransport(f.transport);

    await applyJob(f, seen.transport);
    assert.equal(seen.writes.filter(write => write.startsWith("POST")).length, 1);
    assert.equal(requestRow(f)?.state, "applied");
  } finally { f.close(); }
});

const PRIVATE_ROLE = "Quiet Project Phoenix";

async function roleList(f: Fixture): Promise<{ readonly id: string; readonly name: string; readonly position: number }[]> {
  return (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/roles`)).json();
}

test("a recovered create that someone changed in a field it did not request is kept, and undo is not available for it", async () => {
  const f = fixture(create);

  try {
    await f.mention();
    const lost = faultyTransport(f.transport, [{ when: createsChannel, mode: "after" }]);

    await assert.rejects(applyJob(f, lost.transport));
    const channels: { id: string; name: string }[] = await (await f.transport(`https://discord.com/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`)).json();
    const made = channels.find(channel => channel.name === "raid-notes")?.id ?? "";

    assert.equal((await f.transport(`https://discord.com/api/v10/channels/${made}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic: "Written by an officer" }) })).status, 200);
    await applyJob(f, f.transport, LATER);
    assert.equal(requestRow(f)?.state, "applied");
    assert.equal(JSON.parse(journalRows(f)[0]?.snapshot ?? "{}").kind, "irreversible", "the outside topic is not saved as the bot's own state");
    assert.match(String(requestRow(f)?.result), /Undo is not available/u);
    assert.match(outboxRows(f)[0]?.line ?? "", /Undo not available/u);
    assert.match(outboxRows(f)[0]?.line ?? "", /Code created_no_undo/u);

    await f.mention("500000000000000050", "undo my last change", { reply: f.replyOf(REQUEST) });
    await f.flush(LATER);
    assert.equal(discordWrites(f, "DELETE", "%"), 0, "undo deletes nothing");
    assert.equal((await (await f.transport(`https://discord.com/api/v10/channels/${made}`)).json()).topic, "Written by an officer");
  } finally { f.close(); }
});

test("a recovered create that nobody changed still undoes by delete, and so does a recovered role with the default settings", async () => {
  for (const item of [{ operation: create, lost: createsChannel, deleted: /Deleted the new channel/u }, { operation: { response: { kind: "role_create", name: "Scouts" } }, lost: (method: string, url: string) => method === "POST" && url.endsWith("/roles"), deleted: /Deleted the new role/u }]) {
    const f = fixture(item.operation);

    try {
      await f.mention();
      await assert.rejects(applyJob(f, faultyTransport(f.transport, [{ when: item.lost, mode: "after" }]).transport));
      await applyJob(f, f.transport, LATER);
      const saved = JSON.parse(journalRows(f)[0]?.snapshot ?? "{}");
      assert.equal(saved.kind, "create");

      if (item.operation === create) assert.equal(saved.after.name, "raid-notes");
      assert.match(outboxRows(f)[0]?.line ?? "", /Undo available/u);
      await f.mention("500000000000000050", "undo my last change", { reply: f.replyOf(REQUEST) });
      await f.flush(LATER);
      assert.match(String(requestRow(f, "500000000000000050")?.result), item.deleted);
      assert.equal(discordWrites(f, "DELETE", "%"), 1);

      if (item.operation === create) assert.ok(!(await channelNames(f)).includes("raid-notes"));
    } finally { f.close(); }
  }
});

test("a recovered role create whose settings changed outside the request is kept, and undo is not available", async () => {
  const f = fixture({ response: { kind: "role_create", name: "Scouts" } });

  try {
    await f.mention();
    await assert.rejects(applyJob(f, faultyTransport(f.transport, [{ when: (method, url) => method === "POST" && url.endsWith("/roles"), mode: "after" }]).transport));
    const made = (await roleList(f)).find(role => role.name === "Scouts")?.id ?? "";

    assert.equal((await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/roles/${made}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ color: 255, permissions: "8" }) })).status, 200);
    await applyJob(f, f.transport, LATER);
    assert.equal(JSON.parse(journalRows(f)[0]?.snapshot ?? "{}").kind, "irreversible");
    assert.match(outboxRows(f)[0]?.line ?? "", /Undo not available/u);
  } finally { f.close(); }
});

function roleFixture() {
  const f = fixture({ response: { kind: "role_update", role: "Visitor", mentionable: true } });

  const rename = async (name: string, position: number) => f.state("admin_roles", (await roleList(f)).map(role => role.name === "Visitor" || role.name === PRIVATE_ROLE ? { ...role, name, position } : role));

  return { f, rename };
}

const quiet = (lines: readonly string[]) => assert.ok(lines.every(line => !line.includes("Phoenix")), lines.join("\n"));

test("a failed change keeps the role name out of the #bot-log line, and gives a fixed code", async () => {
  const { f, rename } = roleFixture();

  try {
    await f.mention();
    await rename(PRIVATE_ROLE, 101);
    await f.flush();
    assert.equal(requestRow(f)?.state, "failed");
    assert.ok(String(requestRow(f)?.result).includes(PRIVATE_ROLE), "the reply to the officer still explains the failure");
    quiet(outboxRows(f).map(row => row.line));
    quiet(botLogPosts(f, LOG));
    assert.match(outboxRows(f)[0]?.line ?? "", /Failed: .*\| Code blocked \|/u);
  } finally { f.close(); }
});

test("an undo that fails on a role hierarchy check keeps the role name out of the #bot-log line", async () => {
  const { f, rename } = roleFixture();

  try {
    await f.mention();
    await f.flush();
    await rename(PRIVATE_ROLE, 101);
    await f.mention("500000000000000061", "undo that", { reply: f.replyOf(REQUEST) });
    await f.flush();
    assert.deepEqual(outboxRows(f, "500000000000000061").map(row => [row.kind, row.result]), [["undo", "skipped"]]);
    assert.ok(String(requestRow(f, "500000000000000061")?.result).includes(PRIVATE_ROLE), "the reply to the officer still explains the skip");
    quiet(outboxRows(f, "500000000000000061").map(row => row.line));
    quiet(botLogPosts(f, LOG));
    assert.match(outboxRows(f, "500000000000000061")[0]?.line ?? "", /Undo skipped: .*\| Code blocked \|/u);
  } finally { f.close(); }
});

test("a request that finished before the outbox still posts its one summary line", async () => {
  const f = fixture(rename);

  try {
    await f.mention();
    await f.flush();
    f.database.prepare("DELETE FROM audit_outbox").run();
    f.database.prepare("UPDATE discord_admin_requests SET log_job_id = NULL").run();
    f.database.prepare("DELETE FROM jobs WHERE id LIKE 'discord-admin-log:%' OR id LIKE 'audit-log:%'").run();
    const before = botLogPosts(f, LOG).length;
    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(LATER);
    const lines = botLogPosts(f, LOG);

    assert.equal(lines.length, before + 1);
    assert.match(lines.at(-1) ?? "", /Applied: Discord settings saved\./u);
    assert.ok(!(lines.at(-1) ?? "").includes("Operation "), "the old line has no operation ID");
  } finally { f.close(); }
});

test("the log job of a request from a DM finishes on its first attempt, and its #bot-log line has no link", async () => {
  for (const outbox of [true, false]) {
    const f = fixture(rename);

    try {
      await f.mention();
      await applyJob(f, f.transport);
      f.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(CHANNEL, OFFICER, NOW);

      if (!outbox) f.database.prepare("DELETE FROM audit_outbox").run();
      const id = `discord-admin-log:${REQUEST}`;
      const readJob = () => run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
      const job = await readJob();
      assert.ok(job);

      await run(f.env, processDiscordAdminJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

      const finished = await readJob();
      assert.equal(finished?.state, "done");
      assert.equal(finished?.attempts, 1);
      await f.flush();
      const lines = botLogPosts(f, LOG);
      assert.equal(lines.length, 1);
      assert.doesNotMatch(lines[0] ?? "", /discord\.com\/channels/u);
    } finally { f.close(); }
  }
});

test("a request from before the outbox logs a fixed phrase for its result, not the stored reply", async () => {
  const { f, rename: renameRole } = roleFixture();

  try {
    await f.mention();
    await renameRole(PRIVATE_ROLE, 101);
    await f.flush();
    assert.ok(String(requestRow(f)?.result).includes(PRIVATE_ROLE));
    f.database.prepare("DELETE FROM audit_outbox").run();
    f.database.prepare("UPDATE discord_admin_requests SET log_job_id = NULL").run();
    f.database.prepare("DELETE FROM jobs WHERE id LIKE 'discord-admin-log:%' OR id LIKE 'audit-log:%'").run();
    const before = botLogPosts(f, LOG).length;

    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(LATER);
    const lines = botLogPosts(f, LOG).slice(before);

    assert.equal(lines.length, 1);
    quiet(lines);
    assert.match(lines[0] ?? "", /Failed: See the reply in the request thread\./u);
  } finally { f.close(); }
});

const MIGRATION_183 = readFileSync(new URL("../../../packages/core/migrations/183_backfill_audit_outbox.sql", import.meta.url), "utf8");

async function seedLegacyRequest(f: Fixture): Promise<{ readonly logId: string; readonly postId: string }> {
  await f.mention();
  await f.flush();
  const logId = `discord-admin-log:${REQUEST}`;
  const postId = `${logId}:post`;

  f.database.prepare("DELETE FROM audit_outbox").run();
  f.database.prepare("DELETE FROM jobs WHERE id LIKE 'discord-admin-log:%' OR id LIKE 'audit-log:%'").run();
  f.database.prepare("DELETE FROM post_once_attempts").run();
  f.database.prepare("UPDATE discord_admin_requests SET log_job_id = ? WHERE message_id = ?").run(logId, REQUEST);
  f.fakeDb.prepare("DELETE FROM calls WHERE path = ?").run(`/api/v10/channels/${LOG}/messages`);

  return { logId, postId };
}

test("migration 183 does not queue a second #bot-log post when a running parent log job already queued its legacy summary", async () => {
  const f = fixture(rename);

  try {
    const { logId, postId } = await seedLegacyRequest(f);
    f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'discord_admin_log', ?, 'running', 1, ?, ?)")
      .run(logId, logId, JSON.stringify({ message_id: REQUEST }), NOW, NOW);
    f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'created', 0, ?, ?)")
      .run(postId, postId, JSON.stringify({ channel_id: LOG, message: { content: "legacy summary", allowed_mentions: { parse: [] } } }), NOW, NOW);

    f.database.exec(MIGRATION_183);
    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(LATER);

    const postJob = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
    assert.ok(postJob);
    await run(f.env, processRaidCommandJob(postJob, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(LATER)));

    const parentJob = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: logId })));
    assert.ok(parentJob);
    await run(f.env, processDiscordAdminJob(parentJob, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(LATER)));
    await f.flush(LATER);

    assert.equal(botLogPosts(f, LOG).length, 1, "only one #bot-log post is sent when the legacy summary is already queued");
    assert.equal(outboxRows(f, REQUEST).length, 0);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM jobs WHERE id LIKE 'audit-log:%'").get()?.["n"], 0);
    const finishedPost = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
    assert.equal(finishedPost?.state, "done");
    assert.ok(finishedPost?.result_ref);
  } finally { f.close(); }
});

test("migration 183 keeps a mid-flight running parent log job on one legacy summary key in both commit and crash paths", async () => {
  for (const outcome of ["queued_after_migration", "crashed_before_queue"] as const) {
    const f = fixture(rename);

    try {
      const { logId, postId } = await seedLegacyRequest(f);
      f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'discord_admin_log', ?, 'running', 1, ?, ?)")
        .run(logId, logId, JSON.stringify({ message_id: REQUEST }), NOW, NOW);

      f.database.exec(MIGRATION_183);

      if (outcome === "queued_after_migration") {
        f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'created', 0, ?, ?)")
          .run(postId, postId, JSON.stringify({ channel_id: LOG, message: { content: "legacy summary", allowed_mentions: { parse: [] } } }), NOW, NOW);
        f.database.prepare("UPDATE jobs SET state = 'done', finished_at = ?, updated_at = ? WHERE id = ?").run(NOW, NOW, logId);
        await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
        await f.flush(LATER);
        const postJob = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
        assert.ok(postJob);
        await run(f.env, processRaidCommandJob(postJob, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(LATER)));
      } else {
        await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
        await f.flush(LATER);
      }

      assert.equal(botLogPosts(f, LOG).length, 1, `${outcome}: exactly one #bot-log post is sent`);
      assert.equal(outboxRows(f, REQUEST).length, 0, `${outcome}: migration 183 leaves a claimed parent log job out of audit_outbox`);
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM jobs WHERE id LIKE 'audit-log:%'").get()?.["n"], 0, outcome);
      const finishedPost = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
      assert.equal(finishedPost?.state, "done", outcome);
      assert.ok(finishedPost?.result_ref, outcome);
    } finally { f.close(); }
  }
});

function seedFailedSummary(f: Fixture, logId: string, postId: string, error: string) {
  f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at) VALUES (?, ?, 'discord_admin_log', ?, 'done', 1, ?, ?, ?)")
    .run(logId, logId, JSON.stringify({ message_id: REQUEST }), NOW, NOW, NOW);
  f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, error, created_at, updated_at, finished_at) VALUES (?, ?, 'raid_command_post', ?, 'failed', 1, NULL, ?, ?, ?, ?)")
    .run(postId, postId, JSON.stringify({ channel_id: LOG, message: { content: "legacy summary", allowed_mentions: { parse: [] } } }), error, NOW, NOW, NOW);
}

test("migration 183 does not mark a failed unreceipted legacy summary delivered, and maintenance reopens it on the same key", async () => {
  const f = fixture(rename);

  try {
    const { logId, postId } = await seedLegacyRequest(f);
    seedFailedSummary(f, logId, postId, "Synthetic failure");

    f.database.exec(MIGRATION_183);
    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(LATER);

    assert.equal(botLogPosts(f, LOG).length, 1, "failed unreceipted legacy summary is reopened and delivered once");
    assert.equal(outboxRows(f, REQUEST).length, 0);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM jobs WHERE id LIKE 'audit-log:%'").get()?.["n"], 0);
    const finishedPost = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
    assert.equal(finishedPost?.state, "done");
    assert.ok(finishedPost?.result_ref);
  } finally { f.close(); }
});

test("reopening a failed unreceipted legacy summary recovers an existing marked #bot-log post without duplicating it", async () => {
  const f = fixture(rename);

  try {
    const { logId, postId } = await seedLegacyRequest(f);
    const marked = withHiddenMarker({ content: "legacy summary", allowed_mentions: { parse: [] } }, `${DISCORD_POST_MARKER_PREFIX}${postId}`);

    const seedResponse = await f.transport(`https://discord.com/api/v10/channels/${LOG}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(marked),
    });

    assert.equal(seedResponse.status, 200);
    const seeded = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await seedResponse.json());

    seedFailedSummary(f, logId, postId, "Synthetic lost response");
    f.database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES (?, '*', 'legacy', ?)").run(postId, NOW);

    f.database.exec(MIGRATION_183);
    await run(f.env, runDiscordAdminMaintenance(f.env, LATER, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    await f.flush(LATER);

    assert.equal(botLogPosts(f, LOG).length, 1, "existing marked legacy summary is recovered without a second post");
    const recovered = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: postId })));
    assert.equal(recovered?.state, "done");
    assert.equal(recovered?.result_ref, `${LOG}:${seeded.id}`);
  } finally { f.close(); }
});
