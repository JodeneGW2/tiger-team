import assert from "node:assert/strict";
import { test } from "node:test";
import { PROD_VARS } from "../prod-vars.ts";
import { FencedWrite } from "../src/operation-journal.ts";
import { fixture, keepBatch, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { applyJob, botLogPosts, discordWrites, faultyTransport, journalRows, LATER, outboxRows } from "./discord-admin-faults.ts";
import type { D1Database } from "@tiger/core/d1-types";

type Fixture = ReturnType<typeof fixture>;

const LOG = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;

const PREP = "820000000000000002";

const UNDO = "500000000000000050";

const createsChannel = (method: string, url: string) => method === "POST" && url.endsWith("/channels");

const renamesPrep = (method: string, url: string) => method === "PATCH" && url.includes(`/channels/${PREP}`);

const requestRow = (f: Fixture, id: string = REQUEST) => f.database.prepare("SELECT state, result FROM discord_admin_requests WHERE message_id = ?").get(id);

async function channels(f: Fixture): Promise<{ id: string; name: string }[]> {
  return (await f.transport(`https://discord.com/api/v10/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`)).json();
}

function beforeBatch(db: D1Database, hook: () => void): D1Database {
  return { ...db, prepare: sql => db.prepare(sql), batch: async statements => {
    hook();

    return db.batch?.(statements) ?? [];
  } };
}

function takeLock(f: Fixture): void {
  f.database.prepare("UPDATE discord_admin_lock SET token = 'worker-b', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);
}

test("finding 1: a create that was renamed before recovery is adopted without a saved after-state, and its undo never deletes it", async () => {
  const f = fixture({ response: { kind: "channel_create", name: "raid-notes", type: "text" } });

  try {
    await f.mention();
    await assert.rejects(applyJob(f, faultyTransport(f.transport, [{ when: createsChannel, mode: "after" }]).transport));
    const intent = JSON.parse(journalRows(f)[0]?.snapshot ?? "{}");
    assert.equal(intent.after.name, "raid-notes", "the intent holds the requested name, not null");
    assert.equal(intent.after.type, 0);
    const made = (await channels(f)).find(channel => channel.name === "raid-notes");
    assert.ok(made);

    assert.equal((await f.transport(`https://discord.com/api/v10/channels/${made.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "scouts" }) })).status, 200);
    const again = faultyTransport(f.transport);

    await applyJob(f, again.transport, LATER);
    assert.deepEqual(again.writes.filter(write => write.startsWith("POST")), [], "no second create");
    assert.equal(requestRow(f)?.["state"], "applied", "the create did happen, so the step is done");
    const [row] = journalRows(f);
    assert.equal(row?.state, "applied");
    const saved = JSON.parse(row?.snapshot ?? "{}");
    assert.equal(saved.kind, "irreversible", "the original state is not known, so the step cannot be undone");
    assert.notEqual(saved.after.name, "scouts", "the live name is not saved as the after-state");
    assert.match(outboxRows(f)[0]?.line ?? "", /Undo not available/u);

    const deletes = discordWrites(f, "DELETE", "%");
    await f.mention(UNDO, "undo my last change", { reply: f.replyOf(REQUEST) });
    await f.flush();
    assert.equal(discordWrites(f, "DELETE", "%"), deletes, "undo deleted nothing");
    assert.ok((await channels(f)).some(channel => channel.id === made.id && channel.name === "scouts"), "the renamed channel still exists");
    assert.match(String(requestRow(f, UNDO)?.["result"]), /cannot be undone/u);
  } finally { f.close(); }
});

const promote = { response: { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" } };

const rank = (f: Fixture) => f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"];

test("finding 2: a worker that lost the lock before the roster batch changes no member and completes no row", async () => {
  const f = fixture(promote);

  try {
    await f.mention();
    const stale = { ...f.env, DB: beforeBatch(f.env.DB, () => takeLock(f)) };

    await assert.rejects(applyJob(f, f.transport, NOW, REQUEST, stale), FencedWrite);
    assert.equal(rank(f), "trial", "the stale worker did not change the roster");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.["n"], 0, "no step is marked done");
    assert.ok(journalRows(f).every(row => row.state !== "applied" && row.done === 0), "no journal row is applied");
    assert.equal(outboxRows(f).length, 0);
    assert.equal(requestRow(f)?.["state"], "applying", "the request stays open for the next worker");
  } finally { f.close(); }
});

test("finding 2: a worker that lost the lock cannot save the owner intent", async () => {
  const f = fixture(promote);

  try {
    await f.mention();

    const db: D1Database = { ...f.env.DB, ...keepBatch(f.env.DB), prepare: sql => {
      if (sql.includes("INSERT") && sql.includes("INTO discord_admin_effects")) takeLock(f);

      return f.env.DB.prepare(sql);
    } };

    await assert.rejects(applyJob(f, f.transport, NOW, REQUEST, { ...f.env, DB: db }), FencedWrite);
    assert.equal(journalRows(f).length, 0, "no journal row was inserted");
    assert.equal(rank(f), "trial");
  } finally { f.close(); }
});

test("a rank history trigger does not change the result of a promotion or its undo", async () => {
  const f = fixture(promote);

  try {
    f.database.exec(`
      CREATE TABLE rank_history (rank TEXT);
      CREATE TRIGGER save_rank AFTER UPDATE OF rank ON members
      BEGIN INSERT INTO rank_history VALUES (NEW.rank); END;
    `);
    await f.mention();
    await applyJob(f);
    assert.equal(requestRow(f)?.["state"], "applied");
    await f.mention(UNDO, "undo my last change", { reply: f.replyOf(REQUEST) });
    await f.flush();
    assert.equal(rank(f), "trial");
    assert.deepEqual(f.database.prepare("SELECT rank FROM rank_history ORDER BY rowid").all().map(row => row["rank"]), ["raider", "trial"]);
    assert.equal(requestRow(f, UNDO)?.["state"], "applied");
    assert.doesNotMatch(String(requestRow(f, UNDO)?.["result"]), /Skipped this step/u);
  } finally { f.close(); }
});

test("finding 2: a worker that holds the lock still changes the roster and completes the rows in one batch", async () => {
  const f = fixture(promote);

  try {
    await f.mention();
    await applyJob(f);
    assert.equal(rank(f), "raider");
    assert.deepEqual(journalRows(f).map(row => [row.state, row.done]), [["applied", 1]]);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.["n"], 1);
    assert.equal(requestRow(f)?.["state"], "applied");
  } finally { f.close(); }
});

test("finding 2: a worker whose journal row another worker took over marks no step and saves no audit entry", async () => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

  try {
    await f.mention();

    const db: D1Database = { ...f.env.DB, ...keepBatch(f.env.DB), prepare: sql => {
      if (sql.includes("UPDATE discord_admin_steps SET state = 'done', resource_id")) f.database.prepare("UPDATE discord_admin_effects SET state = 'sending', done = 0, fence = 'worker-b'").run();

      return f.env.DB.prepare(sql);
    } };

    await assert.rejects(applyJob(f, f.transport, NOW, REQUEST, { ...f.env, DB: db }), FencedWrite);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_steps WHERE state = 'done'").get()?.["n"], 0, "the stale worker marked no step");
    assert.equal(outboxRows(f).length, 0, "the stale worker saved no audit entry");
    assert.notEqual(requestRow(f)?.["state"], "applied");
  } finally { f.close(); }
});

test("finding 3: a #bot-log line holds the operation type, the target IDs and the result, and no private text", async () => {
  const secrets = ["SECRET-TOPIC-8841", "SECRET-NICK-5530", "SECRET-DESCRIPTION-2207", "SECRET-ROLE-NAME-6619", "SECRET-GUILD-NAME-3314"];

  const f = fixture({ response: { operations: [
    { kind: "channel_topic", channel: "prep", topic: secrets[0] },
    { kind: "member_nickname", member: "Rowan", nickname: secrets[1] },
    { kind: "guild_settings", description: secrets[2], name: secrets[4] },
    { kind: "role_create", name: secrets[3], color: 255 },
  ] } });

  try {
    await f.mention();
    await f.flush();
    assert.equal(requestRow(f)?.["state"], "applied");
    const lines = [...outboxRows(f).map(row => row.line), ...botLogPosts(f, LOG)];
    assert.equal(outboxRows(f).length, 4);

    for (const secret of secrets) assert.ok(!lines.some(line => line.includes(secret)), `${secret} is not in the log`);
    const first = outboxRows(f)[0]?.line ?? "";
    assert.match(first, new RegExp(`<@${OFFICER}>`, "u"));
    assert.match(first, /channel topic/iu, "the line names the operation type");
    assert.match(first, new RegExp(PREP, "u"), "the line names the target ID");
    assert.match(first, /Applied/u);
    assert.match(first, /Undo available/u);
    assert.match(outboxRows(f)[1]?.line ?? "", new RegExp(MEMBER, "u"));
  } finally { f.close(); }
});

test("finding 4: a timeout before Discord applied the write is read from the live value and sent once", async () => {
  const f = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

  try {
    await f.mention();

    const live = async (input: string | URL | Request, init?: RequestInit) => {
      if (renamesPrep(init?.method ?? "GET", String(input))) throw new DOMException("The operation timed out.", "TimeoutError");

      return f.transport(input, init);
    };

    await assert.rejects(applyJob(f, live), /timed out/u);
    const again = faultyTransport(f.transport);

    await applyJob(f, again.transport, LATER);
    assert.equal(again.writes.filter(write => write.startsWith("PATCH")).length, 1, "the old value was found, so the write is sent once");
    assert.equal(requestRow(f)?.["state"], "applied");
  } finally { f.close(); }
});
