import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Temporal } from "@js-temporal/polyfill";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { awayConfirm, awayCreate, awayRemove } from "../src/domain/member-commands.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { SqliteD1, openMigratedDatabase, requireRow, selectRow } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runAwayConfirm, runAwayFile } from "../src/away-file-action.ts";
import { runBotLog, type BotLogEnv } from "../src/bot-log.ts";
import { run, type WithDb } from "./run-effect.ts";

const NOW = "2026-12-16T16:00:00.000Z";

const LATER = "2026-12-16T16:05:00.000Z";

const MUCH_LATER = "2026-12-25T16:00:00.000Z";

const OLD = "2026-12-01T16:00:00.000Z";

const MEMBER = "410000000000000001";

const OTHER = "410000000000000002";

const BLANK_NAME_MEMBER = "410000000000000003";

const LOG_CHANNEL = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;

const MIGRATIONS_DIR = fileURLToPath(new URL("../../../packages/core/migrations/", import.meta.url));

const MIGRATION_169 = "169_post_once_attempts.sql";

const MIGRATION_175 = "175_away_log_intent.sql";

const countSchema = Schema.Struct({ count: Schema.Finite });

const logEntrySchema = Schema.Struct({ key: Schema.String, line: Schema.String, batch: Schema.NullOr(Schema.String) });

const intentEntrySchema = Schema.Struct({
  action_id: Schema.String,
  member_id: Schema.String,
  from_date: Schema.String,
  to_date: Schema.String,
  reason_class: Schema.String,
  created_at: Schema.String,
});

const payloadSchema = Schema.Struct({
  channel_id: Schema.String,
  message: Schema.Struct({
    content: Schema.String,
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
  }),
});

function createFixture(database: DatabaseSync, d1: D1Database) {
  const insertMember = database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)",
  );

  insertMember.run(MEMBER, "*Kael_Stone*  [GM]", OLD);
  insertMember.run(OTHER, "Bryn`Shade", OLD);
  insertMember.run(BLANK_NAME_MEMBER, "   ", OLD);

  const sent: string[] = [];

  const env: WithDb<BotLogEnv> = {
    DB: d1,
    DISCORD_BOT_LOG_CHANNEL_ID: LOG_CHANNEL,
    JOBS: {
      async send(input) {
        sent.push(input.id);
      },
    },
  };

  const botLogs = () => Schema.decodeUnknownSync(Schema.Array(logEntrySchema))(database.prepare("SELECT key, line, batch FROM bot_log_events ORDER BY key").all());

  const intents = () => {
    const hasTable = selectRow(
      database,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'away_log_intents'",
      [],
      Schema.Struct({ name: Schema.String }),
    );

    assert.ok(hasTable !== undefined, "away_log_intents table must exist");

    return Schema.decodeUnknownSync(Schema.Array(intentEntrySchema))(database.prepare("SELECT action_id, member_id, from_date, to_date, reason_class, created_at FROM away_log_intents ORDER BY created_at, action_id").all());
  };

  const absenceCount = (memberId = MEMBER) =>
    requireRow(database, "SELECT COUNT(*) AS count FROM absences WHERE member_id = ?", [memberId], countSchema).count;

  const jobs = () => database.prepare("SELECT id, payload FROM jobs WHERE id LIKE 'bot-log:%' ORDER BY id").all().map(row => ({
    id: String(row["id"]),
    ...Schema.decodeUnknownSync(payloadSchema)(JSON.parse(String(row["payload"]))),
  }));

  const createDraft = async (
    memberId: string,
    fromDate: string,
    toDate: string,
    reasonClass: "work" | "family" | "travel" | "other",
    now = NOW,
  ) => {
    const created = await run(d1, awayCreate({ member_id: memberId }, { fromDate, toDate, reasonClass, now }));

    assert.equal(created.outcome, "created");
    assert.ok(created.draft !== undefined);

    return created.draft;
  };

  const confirmWithoutImmediateLog = async (
    memberId: string,
    fromDate: string,
    toDate: string,
    reasonClass: "work" | "family" | "travel" | "other",
    now = NOW,
  ) => {
    const draft = await createDraft(memberId, fromDate, toDate, reasonClass, now);
    const confirmed = await run(d1, awayConfirm({ member_id: memberId }, { id: draft.id, now }));

    return { draftId: draft.id, confirmed };
  };

  return {
    database,
    d1,
    env,
    sent,
    botLogs,
    intents,
    absenceCount,
    jobs,
    createDraft,
    confirmWithoutImmediateLog,
    close: () => database.close(),
  };
}

interface LegacyConfirmResult {
  readonly outcome: "confirmed" | "already_confirmed" | "unknown";
  readonly insertChanges: number;
  readonly withdrawnSignups: number;
  readonly removalToken: string;
}

async function confirmAwayAs4711e306(
  d1: D1Database,
  memberId: string,
  draftId: string,
  fromDate: string,
  toDate: string,
  now: string,
  removalToken: string,
  revision = 0,
): Promise<LegacyConfirmResult> {
  if (d1.batch === undefined) throw new Error("D1 batch is required");

  const from = Temporal.PlainDate.from(fromDate).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: "00:00" }).toInstant().toString();
  const until = Temporal.PlainDate.from(toDate).add({ days: 1 }).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: "00:00" }).toInstant().toString();

  const results = await d1.batch([
    d1.prepare(`
      UPDATE member_command_actions SET consumed_at = ?
      WHERE id = ? AND actor_id = ? AND action = 'away' AND revision = ?
        AND consumed_at IS NULL AND expires_at > ?
        AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve'))
    `).bind(now, draftId, memberId, revision, now, memberId),
    d1.prepare(`
      INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token)
      SELECT ?, json_extract(a.payload, '$.fromDate'), json_extract(a.payload, '$.toDate'), json_extract(a.payload, '$.reasonClass'), ?, a.id, ?
      FROM member_command_actions AS a
      INNER JOIN members AS m ON m.id = a.actor_id
      WHERE a.id = ? AND a.actor_id = ? AND a.action = 'away' AND a.revision = ? AND a.consumed_at = ? AND a.expires_at > ?
        AND m.left_at IS NULL AND m.rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve')
        AND NOT EXISTS (
          SELECT 1 FROM absences AS twin
          WHERE twin.member_id = a.actor_id AND twin.from_date = json_extract(a.payload, '$.fromDate') AND twin.to_date = json_extract(a.payload, '$.toDate')
        )
    `).bind(memberId, now, removalToken, draftId, memberId, revision, now, now),
    d1.prepare(`
      UPDATE signups SET state = 'out', updated_at = ?
      WHERE member_id = ? AND state <> 'out'
        AND raid_id IN (
          SELECT id FROM raids
          WHERE starts_at >= ? AND starts_at < ? AND starts_at > ? AND status <> 'cancelled'
        )
        AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve'))
    `).bind(now, memberId, from, until, now, memberId),
  ]);

  const actionResult = results[0];
  const insertResult = results[1];
  const insertChanges = insertResult?.meta.changes ?? 0;

  if (actionResult === undefined || actionResult.meta.changes !== 1) {
    return { outcome: "unknown", insertChanges, withdrawnSignups: 0, removalToken };
  }

  if (insertResult === undefined || insertChanges !== 1) {
    const twin = await d1.prepare("SELECT 1 AS found FROM absences WHERE member_id = ? AND from_date = ? AND to_date = ?")
      .bind(memberId, fromDate, toDate).first<{ readonly found: number }>();

    return { outcome: twin === null ? "unknown" : "already_confirmed", insertChanges, withdrawnSignups: 0, removalToken };
  }

  return { outcome: "confirmed", insertChanges, withdrawnSignups: results[2]?.meta.changes ?? 0, removalToken };
}

function openFixture() {
  const { database, d1 } = openMigratedDatabase();

  return createFixture(database, d1);
}

function openDatabaseBefore175() {
  const database = new DatabaseSync(":memory:");

  database.exec("PRAGMA foreign_keys = ON");

  const files = readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith(".sql") && file < MIGRATION_175).sort();

  assert.ok(files.includes("174_roster_proposal_card_intent.sql"), "migration 174 must exist before 175");

  for (const file of files) {
    database.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  return createFixture(database, new SqliteD1(database));
}

test("normal away filing and confirmation clear pending intent and ignore non-action absences", async t => {
  const f = openFixture();

  t.after(() => f.close());

  f.database.prepare(
    "INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-21T02:00:00.000Z', '2026-12-21T05:00:00.000Z', 'Synthetic Raid', 20, 'planned')",
  ).run();
  f.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, NULL, 'in', ?)",
  ).run(MEMBER, OLD);

  const filed = await run({ DB: f.d1 }, runAwayFile({ memberId: MEMBER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

  assert.equal(filed.kind, "applied");
  assert.equal(filed.decision.outcome, "saved");
  assert.equal(filed.decision.botLog, "recorded");
  assert.equal(filed.decision.withdrawnSignups, 1);

  const duplicate = await run({ DB: f.d1 }, runAwayFile({ memberId: MEMBER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

  assert.equal(duplicate.kind, "applied");
  assert.equal(duplicate.decision.outcome, "unchanged");

  const draft = await f.createDraft(OTHER, "2026-12-22", "2026-12-22", "family", NOW);

  const confirmed = await run({ DB: f.d1 }, runAwayConfirm({ memberId: OTHER, draftId: draft.id, now: NOW }));

  assert.equal(confirmed.kind, "applied");
  assert.equal(confirmed.decision.outcome, "saved");
  assert.equal(confirmed.decision.botLog, "recorded");

  f.database.prepare(
    "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, '2027-01-05', '2027-01-05', 'other', ?, NULL, 'legacy-tok-1')",
  ).run(MEMBER, NOW);

  const foreignDraft = await f.createDraft(OTHER, "2027-01-06", "2027-01-06", "travel", NOW);

  f.database.prepare(
    "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, '2027-01-06', '2027-01-06', 'travel', ?, ?, 'mismatch-tok-1')",
  ).run(MEMBER, NOW, foreignDraft.id);

  const preloggedDraft = await f.createDraft(OTHER, "2027-01-07", "2027-01-07", "other", NOW);

  f.database.prepare("INSERT INTO bot_log_events (key, line, created_at) VALUES (?, '• existing first line', ?)").run(
    `away:${preloggedDraft.id}`,
    NOW,
  );

  const prelogged = await run(f.d1, awayConfirm({ member_id: OTHER }, { id: preloggedDraft.id, now: NOW }));

  assert.equal(prelogged.outcome, "confirmed");
  assert.deepEqual(f.intents(), []);

  await run(f.env, runBotLog(f.env, NOW));
  await run(f.env, runBotLog(f.env, LATER));

  const expected = [
    { key: `away:${draft.id}`, line: "• Bryn\\`Shade away Dec 22 (family)" },
    { key: `away:${filed.decision.draftId}`, line: "• \\*Kael\\_Stone\\* \\[GM\\] away Dec 20–21 (work)" },
    { key: `away:${preloggedDraft.id}`, line: "• existing first line" },
  ].sort((left, right) => left.key.localeCompare(right.key));

  assert.deepEqual(
    f.botLogs().map(({ key, line }) => ({ key, line })),
    expected,
  );
  assert.equal(f.jobs().length, 1);
  assert.deepEqual(f.intents(), []);
});

test("interrupted commit and failed immediate log recover with escaped format and do not replay after pruning", async t => {
  const f = openFixture();

  t.after(() => f.close());

  const interrupted = await f.confirmWithoutImmediateLog(MEMBER, "2026-12-30", "2027-01-02", "travel", NOW);

  assert.equal(interrupted.confirmed.outcome, "confirmed");

  const blankMember = await f.confirmWithoutImmediateLog(BLANK_NAME_MEMBER, "2026-12-23", "2026-12-23", "other", NOW);

  assert.equal(blankMember.confirmed.outcome, "confirmed");

  f.database.exec("CREATE TRIGGER fail_immediate_log BEFORE INSERT ON bot_log_events BEGIN SELECT RAISE(ABORT, 'Synthetic bot_log_events insert failure.'); END");

  const failedImmediate = await run({ DB: f.d1 }, runAwayFile({ memberId: OTHER, from: "2026-12-24", to: "2026-12-25", reason: "work", source: "chat", now: NOW }));

  f.database.exec("DROP TRIGGER fail_immediate_log");
  assert.equal(failedImmediate.kind, "applied");
  assert.equal(failedImmediate.decision.outcome, "saved");
  assert.equal(failedImmediate.decision.botLog, "failed");
  assert.equal(f.absenceCount(OTHER), 1);
  assert.deepEqual(f.botLogs(), []);

  await run(f.env, runBotLog(f.env, LATER));

  const expected = [
    { key: `away:${blankMember.draftId}`, line: `• ${BLANK_NAME_MEMBER} away Dec 23 (other)` },
    { key: `away:${failedImmediate.decision.draftId}`, line: "• Bryn\\`Shade away Dec 24–25 (work)" },
    { key: `away:${interrupted.draftId}`, line: "• \\*Kael\\_Stone\\* \\[GM\\] away Dec 30–Jan 2 (travel)" },
  ].sort((left, right) => left.key.localeCompare(right.key));

  assert.deepEqual(
    f.botLogs().map(({ key, line }) => ({ key, line })),
    expected,
  );
  assert.deepEqual(f.intents(), []);
  assert.equal(f.jobs().length, 1);

  f.database.prepare("UPDATE jobs SET state = 'done'").run();
  await run(f.env, runBotLog(f.env, MUCH_LATER));
  await run(f.env, runBotLog(f.env, MUCH_LATER));

  assert.deepEqual(f.botLogs(), []);
  assert.deepEqual(f.intents(), []);
  assert.equal(f.jobs().length, 1);
});

test("newly saved notice removed before recovery keeps pending evidence and logs once", async t => {
  const f = openFixture();

  t.after(() => f.close());

  const saved = await f.confirmWithoutImmediateLog(MEMBER, "2026-12-28", "2026-12-29", "family", NOW);

  assert.equal(saved.confirmed.outcome, "confirmed");
  assert.ok(saved.confirmed.absence !== undefined);

  const removed = await run(f.d1, awayRemove({ member_id: MEMBER }, { removalToken: saved.confirmed.absence.removalToken }));

  assert.equal(removed, "removed");
  assert.equal(f.absenceCount(MEMBER), 0);
  assert.equal(f.intents().length, 1);

  await run(f.env, runBotLog(f.env, LATER));
  await run(f.env, runBotLog(f.env, "2026-12-16T16:10:00.000Z"));

  assert.deepEqual(
    f.botLogs().map(({ key, line }) => ({ key, line })),
    [{ key: `away:${saved.draftId}`, line: "• \\*Kael\\_Stone\\* \\[GM\\] away Dec 28–29 (family)" }],
  );
  assert.deepEqual(f.intents(), []);
});

test("failed recovery insert retries cleanly and stale intent with existing key clears before pruning", async t => {
  const f = openFixture();

  t.after(() => f.close());

  const saved = await f.confirmWithoutImmediateLog(MEMBER, "2026-12-26", "2026-12-26", "work", NOW);

  assert.equal(saved.confirmed.outcome, "confirmed");

  f.database.prepare("INSERT INTO bot_log_events (key, line, created_at) VALUES (?, '• unrelated', ?)").run(
    `AWAY:${saved.draftId}`,
    NOW,
  );
  assert.equal(f.intents().length, 1);

  f.database.exec(
    "CREATE TRIGGER reject_away_recovery BEFORE INSERT ON bot_log_events WHEN substr(NEW.key, 1, 5) = 'away:' BEGIN SELECT RAISE(ABORT, 'log unavailable'); END",
  );

  await assert.rejects(run(f.env, runBotLog(f.env, LATER)), /log unavailable/u);
  assert.equal(f.intents().length, 1);
  assert.equal(f.botLogs().filter(entry => entry.key === `away:${saved.draftId}`).length, 0);

  f.database.exec("DROP TRIGGER reject_away_recovery");

  await run(f.env, runBotLog(f.env, LATER));
  await run(f.env, runBotLog(f.env, "2026-12-16T16:10:00.000Z"));

  assert.deepEqual(
    f.botLogs().flatMap(entry => (entry.key === `away:${saved.draftId}` ? [{ key: entry.key, line: entry.line }] : [])),
    [{ key: `away:${saved.draftId}`, line: "• \\*Kael\\_Stone\\* \\[GM\\] away Dec 26 (work)" }],
  );
  assert.deepEqual(f.intents(), []);

  const staleId = "stale-action-0001";
  const oldBatch = "bot-log:100";

  f.database.prepare(
    "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', '{}', 'done', 1, ?, ?)",
  ).run(oldBatch, oldBatch, OLD, OLD);
  f.database.prepare(
    "INSERT INTO bot_log_events (key, line, created_at, batch) VALUES (?, '• preserved line', ?, ?)",
  ).run(`away:${staleId}`, OLD, oldBatch);
  f.database.prepare(
    "INSERT INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, '2026-12-10', '2026-12-10', 'other', ?)",
  ).run(staleId, MEMBER, OLD);

  const liveId = "live-action-0001";

  f.database.prepare(
    "INSERT INTO bot_log_events (key, line, created_at) VALUES (?, '• original live line', ?)",
  ).run(`away:${liveId}`, NOW);
  f.database.prepare(
    "INSERT INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, '2026-12-11', '2026-12-11', 'other', ?)",
  ).run(liveId, MEMBER, NOW);

  await run(f.env, runBotLog(f.env, MUCH_LATER));

  assert.deepEqual(f.intents(), []);
  assert.equal(f.botLogs().filter(entry => entry.key === `away:${staleId}`).length, 0);
  assert.deepEqual(
    f.botLogs().flatMap(entry => (entry.key === `away:${liveId}` ? [entry.line] : [])),
    ["• original live line"],
  );
});

test("recovery processes a bounded batch per tick and drains across ticks without duplicates", async t => {
  const f = openFixture();

  t.after(() => f.close());

  const total = 52;

  for (let index = 0; index < total; index += 1) {
    const day = Temporal.PlainDate.from("2027-02-01").add({ days: index }).toString();
    const createdAt = new Date(Date.parse(NOW) + index * 1_000).toISOString();
    const saved = await f.confirmWithoutImmediateLog(MEMBER, day, day, "work", createdAt);

    assert.equal(saved.confirmed.outcome, "confirmed");
  }

  assert.equal(f.intents().length, total);

  await run(f.env, runBotLog(f.env, "2026-12-16T16:05:00.000Z"));

  const firstRecovered = f.botLogs().length;

  assert.ok(firstRecovered > 0 && firstRecovered < total, `expected bounded recovery, got ${firstRecovered} of ${total}`);
  assert.equal(f.intents().length, total - firstRecovered);
  await run(f.env, runBotLog(f.env, "2026-12-16T16:06:00.000Z"));

  await run(f.env, runBotLog(f.env, "2026-12-16T16:10:00.000Z"));
  await run(f.env, runBotLog(f.env, "2026-12-16T16:15:00.000Z"));

  assert.equal(f.botLogs().length, total);
  const queued = f.jobs().flatMap(job => job.message.content.split("\n"));

  assert.deepEqual(queued.sort(), f.botLogs().map(row => row.line).sort());
  assert.deepEqual(f.intents(), []);
});

test("rolled-back awayConfirm batch leaves no pending intent", async t => {
  const f = openFixture();

  t.after(() => f.close());

  f.database.prepare(
    "INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-21T02:00:00.000Z', '2026-12-21T05:00:00.000Z', 'Synthetic Raid', 20, 'planned')",
  ).run();
  f.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, NULL, 'in', ?)",
  ).run(MEMBER, OLD);

  const created = await f.createDraft(MEMBER, "2026-12-20", "2026-12-21", "work", NOW);

  f.database.exec("CREATE TRIGGER abort_signup_withdraw BEFORE UPDATE ON signups BEGIN SELECT RAISE(ABORT, 'withdraw failed'); END");

  await assert.rejects(run(f.d1, awayConfirm({ member_id: MEMBER }, { id: created.id, now: NOW })), /withdraw failed/u);
  assert.equal(f.absenceCount(MEMBER), 0);
  assert.deepEqual(f.intents(), []);
});

test("applying migration 175 does not backfill old active or removed notices and direct log insert still clears new intent", async t => {
  const f = openDatabaseBefore175();

  t.after(() => f.close());

  const oldActiveDraft = await f.createDraft(MEMBER, "2026-12-18", "2026-12-18", "work", OLD);
  const oldRemovedDraft = await f.createDraft(MEMBER, "2026-12-19", "2026-12-19", "travel", OLD);

  const oldActive = await confirmAwayAs4711e306(f.d1, MEMBER, oldActiveDraft.id, "2026-12-18", "2026-12-18", OLD, "pre-175-active");
  const oldRemoved = await confirmAwayAs4711e306(f.d1, MEMBER, oldRemovedDraft.id, "2026-12-19", "2026-12-19", OLD, "pre-175-removed");

  assert.equal(oldActive.outcome, "confirmed");
  assert.equal(oldRemoved.outcome, "confirmed");

  assert.equal(
    await run(f.d1, awayRemove({ member_id: MEMBER }, { removalToken: oldRemoved.removalToken })),
    "removed",
  );

  f.database.exec(readFileSync(join(MIGRATIONS_DIR, MIGRATION_175), "utf8"));

  assert.deepEqual(f.intents(), []);

  assert.equal(
    await run(f.d1, awayRemove({ member_id: MEMBER }, { removalToken: oldActive.removalToken })),
    "removed",
  );
  assert.deepEqual(f.intents(), []);

  await run(f.env, runBotLog(f.env, NOW));
  assert.deepEqual(f.botLogs(), []);

  for (const file of readdirSync(MIGRATIONS_DIR).filter(name => name.endsWith(".sql") && name > MIGRATION_175).sort()) {
    f.database.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  const direct = await f.confirmWithoutImmediateLog(OTHER, "2026-12-27", "2026-12-27", "family", NOW);

  assert.equal(direct.confirmed.outcome, "confirmed");
  assert.equal(f.intents().length, 1);

  f.database.prepare("INSERT OR IGNORE INTO bot_log_events (key, line, created_at) VALUES (?, '• direct', ?)").run(
    `away:${direct.draftId}`,
    NOW,
  );
  assert.deepEqual(f.intents(), []);

  const noChannelSaved = await f.confirmWithoutImmediateLog(OTHER, "2026-12-28", "2026-12-28", "other", NOW);

  assert.equal(noChannelSaved.confirmed.outcome, "confirmed");
  await run(f.d1, runBotLog({}, LATER));

  assert.deepEqual(f.intents(), []);
  assert.deepEqual(
    f.botLogs().filter(entry => entry.key === `away:${noChannelSaved.draftId}`),
    [{ key: `away:${noChannelSaved.draftId}`, line: "• Bryn\\`Shade away Dec 28 (other)", batch: null }],
  );
});

test("4711e306 away confirm reports confirmed for a new notice after applying migrations 169 through latest", async t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());
  database.exec("PRAGMA foreign_keys = ON");

  const files = readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith(".sql")).sort();
  const lastMigration = files.at(-1);

  assert.ok(files.includes("168_channel_post_recovery.sql"), "migration 168 must exist");
  assert.ok(files.includes(MIGRATION_175), "migration 175 must exist");
  assert.ok(lastMigration !== undefined && lastMigration >= "179_reminder_cancel_call.sql", "migrations through 179 must exist");

  for (const file of files.filter(name => name < MIGRATION_169)) {
    database.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  const f = createFixture(database, new SqliteD1(database));

  database.prepare(
    "INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-21T02:00:00.000Z', '2026-12-21T05:00:00.000Z', 'Synthetic Raid', 20, 'planned')",
  ).run();
  database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, NULL, 'in', ?)",
  ).run(MEMBER, OLD);

  for (const file of files.filter(name => name >= MIGRATION_169)) {
    database.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  const firstDraft = await f.createDraft(MEMBER, "2026-12-20", "2026-12-21", "work", NOW);

  const first = await confirmAwayAs4711e306(f.d1, MEMBER, firstDraft.id, "2026-12-20", "2026-12-21", NOW, "legacy-rollout-tok-1");

  assert.equal(first.outcome, "confirmed", `new away notice must not be reported as already_confirmed (insertChanges=${first.insertChanges})`);
  assert.equal(first.insertChanges, 1, "absence insert must report one D1 change for the 4711e306 Worker");
  assert.equal(first.withdrawnSignups, 1);
  assert.equal(f.absenceCount(MEMBER), 1);
  assert.deepEqual(f.intents(), []);

  const secondDraft = await f.createDraft(MEMBER, "2026-12-20", "2026-12-21", "family", NOW);

  const duplicate = await confirmAwayAs4711e306(f.d1, MEMBER, secondDraft.id, "2026-12-20", "2026-12-21", NOW, "legacy-rollout-tok-2");

  assert.equal(duplicate.insertChanges, 0);
  assert.equal(duplicate.outcome, "already_confirmed");
  assert.equal(f.absenceCount(MEMBER), 1);
});

test("new awayConfirm records one intent atomically and stays idempotent on retry", async t => {
  const f = openFixture();

  t.after(() => f.close());

  const firstDraft = await f.createDraft(MEMBER, "2026-12-20", "2026-12-21", "work", NOW);

  const saved = await run(f.d1, awayConfirm({ member_id: MEMBER }, { id: firstDraft.id, now: NOW }));

  assert.equal(saved.outcome, "confirmed");
  assert.equal(saved.withdrawnSignups, 0);
  assert.deepEqual(f.intents(), [{
    action_id: firstDraft.id,
    member_id: MEMBER,
    from_date: "2026-12-20",
    to_date: "2026-12-21",
    reason_class: "work",
    created_at: NOW,
  }]);

  const retrySame = await run(f.d1, awayConfirm({ member_id: MEMBER }, { id: firstDraft.id, now: NOW }));

  assert.equal(retrySame.outcome, "already_confirmed");
  assert.equal(f.intents().length, 1);

  const duplicateDraft = await f.createDraft(MEMBER, "2026-12-20", "2026-12-21", "family", NOW);

  const retryDuplicate = await run(f.d1, awayConfirm({ member_id: MEMBER }, { id: duplicateDraft.id, now: NOW }));

  assert.equal(retryDuplicate.outcome, "already_confirmed");
  assert.equal(f.intents().length, 1);
  assert.equal(f.intents()[0]?.action_id, firstDraft.id);

  f.database.prepare("INSERT OR IGNORE INTO bot_log_events (key, line, created_at) VALUES (?, '• logged', ?)").run(
    `away:${firstDraft.id}`,
    NOW,
  );
  assert.deepEqual(f.intents(), []);

  const retryAfterClear = await run(f.d1, awayConfirm({ member_id: MEMBER }, { id: firstDraft.id, now: NOW }));

  assert.equal(retryAfterClear.outcome, "already_confirmed");
  assert.deepEqual(f.intents(), []);

  const atomicDraft = await f.createDraft(OTHER, "2026-12-22", "2026-12-22", "travel", NOW);

  f.database.exec(
    "CREATE TRIGGER abort_away_intent_insert BEFORE INSERT ON away_log_intents BEGIN SELECT RAISE(ABORT, 'intent write failed'); END",
  );

  await assert.rejects(run(f.d1, awayConfirm({ member_id: OTHER }, { id: atomicDraft.id, now: NOW })), /intent write failed/u);
  assert.equal(f.absenceCount(OTHER), 0);
  assert.deepEqual(f.intents(), []);
  assert.equal(
    selectRow(f.database, "SELECT consumed_at FROM member_command_actions WHERE id = ?", [atomicDraft.id], Schema.Struct({ consumed_at: Schema.NullOr(Schema.String) }))?.consumed_at,
    null,
  );

  f.database.exec("DROP TRIGGER abort_away_intent_insert");
  f.database.prepare(
    "INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-23T01:00:00.000Z', '2026-12-23T04:00:00.000Z', 'Synthetic Raid A', 20, 'planned'), (2, '2026-12-23T02:00:00.000Z', '2026-12-23T05:00:00.000Z', 'Synthetic Raid B', 20, 'planned')",
  ).run();
  f.database.prepare(
    "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, NULL, 'in', ?), (2, ?, NULL, 'tentative', ?)",
  ).run(OTHER, OLD, OTHER, OLD);

  const atomicSaved = await run(f.d1, awayConfirm({ member_id: OTHER }, { id: atomicDraft.id, now: NOW }));

  assert.equal(atomicSaved.outcome, "confirmed");
  assert.equal(atomicSaved.withdrawnSignups, 2);
  assert.equal(f.intents().length, 1);
  assert.equal(f.intents()[0]?.action_id, atomicDraft.id);
});
