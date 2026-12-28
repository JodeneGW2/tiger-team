import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import { runRosterReminders } from "../src/roster-reminders.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { queueChannelMessage } from "../src/raid-post-queue.ts";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { resolveCommandRaids } from "../src/domain/raid-commands.ts";
import { setProfileSettings } from "../src/domain/member-commands.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId, verifyCommandId, type CommandComponentInput } from "../src/command-context.ts";
import { raidCheckReport } from "../src/raid-check.ts";
import { MAX_ATTEMPTS, REMINDER_HOUR_LOCAL, prepareNudgeComponent, reminderMessage, reminderOpensAt, runSignupReminders } from "../src/signup-reminders.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { characterTools } from "../src/agent-parity-characters.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

const BOT = "test-bot-token";

const SEPTEMBER = { start: "2026-09-21T01:00:00.000Z", end: "2026-09-21T03:00:00.000Z", opens: "2026-09-19T23:00:00.000Z" };

const id = (digit: number) => `30000000000000000${digit}`;

const RAIDERS = { raider: id(1), signed: id(2), withdrew: id(3), away: id(4), optedOut: id(5), plain: id(6), left: id(7), officer: id(8), late: id(9) } as const;

function seedMember(database: DatabaseSync, memberId: string, rank: string, extra: { left?: boolean; reminders?: 0 | 1 } = {}): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, signup_reminders) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z', ?, ?)")
    .run(memberId, `Member ${memberId.slice(-1)}`, rank, extra.left === true ? "2026-09-01T00:00:00Z" : null, extra.reminders ?? 1);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'Warrior', 'Protection', 'tank', 1)")
    .run(Number(memberId.slice(-1)), memberId, `First${memberId.slice(-1)}`, `Last${memberId.slice(-1)}`);
}

function seedRaid(database: DatabaseSync, raidId: number, start: string, end: string, status = "planned"): void {
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 20, ?)").run(raidId, start, end, status);
}

interface Fetched {
  readonly recipients: string[];
  readonly messages: { readonly channel: string; readonly body: typeof messageBody.Type }[];
}

const messageBody = Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) })) });

function discord(fail: Readonly<Record<string, { readonly status: number; readonly code: number }>> = {}) {
  const seen: Fetched = { recipients: [], messages: [] };
  let nextMessageId = 900000000000000001n;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "GET") {
      const channelMatch = /\/channels\/(\d+)$/u.exec(url);

      if (channelMatch !== null) return Response.json({ id: channelMatch[1], type: 1 });

      return Response.json([]);
    }

    const body: unknown = init?.body === undefined ? null : JSON.parse(String(init.body));

    if (url.endsWith("/users/@me/channels")) {
      const recipient = Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String }))(body).recipient_id;

      seen.recipients.push(recipient);

      return Response.json({ id: `8${recipient.slice(1)}` });
    }

    const channel = /\/channels\/(\d+)\/messages$/u.exec(url)?.[1] ?? "";
    const recipient = `3${channel.slice(1)}`;
    const failure = fail[recipient];

    if (failure !== undefined) return Response.json({ message: "no", code: failure.code }, { status: failure.status });
    seen.messages.push({ channel, body: Schema.decodeUnknownSync(messageBody)(body) });
    const id = String(nextMessageId++);

    return Response.json({ id, channel_id: channel, author: { id: "100000000000000001" } });
  };

  return { seen, transport };
}

function setup(optional = true) {
  const opened = openMigratedDatabase();
  const { database } = opened;

  seedMember(database, RAIDERS.raider, "raider");
  seedMember(database, RAIDERS.signed, "raider");
  seedMember(database, RAIDERS.withdrew, "trial");
  seedMember(database, RAIDERS.away, "founding");
  seedMember(database, RAIDERS.optedOut, "reserve", { reminders: 0 });
  seedMember(database, RAIDERS.plain, "member", { reminders: 0 });
  seedMember(database, RAIDERS.left, "raider", { left: true });
  seedMember(database, RAIDERS.officer, "officer");
  seedRaid(database, 1, SEPTEMBER.start, SEPTEMBER.end);

  if (optional) database.exec("UPDATE raids SET is_optional = 1");
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 2, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.signed);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 3, 'out', '2026-09-10T00:00:00Z')").run(RAIDERS.withdrew);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, '2026-09-18', '2026-09-22', 'travel', '2026-09-01T00:00:00Z')").run(RAIDERS.away);

  const db: D1Database = opened.d1;

  return { ...opened, env: { DB: db, DISCORD_BOT_TOKEN: BOT, FORM_SECRET: SECRET } };
}

const ledger = (database: DatabaseSync) => database.prepare("SELECT member_id, state, attempts FROM signup_nudges ORDER BY member_id").all().map(row => ({ ...row }));

test("only signed-up active raiders and Members with no confirmed/away response, no away notice and reminders on get an optional raid DM", async () => {
  const { database, env } = setup();
  const { seen, transport } = discord();

  database.prepare("UPDATE members SET signup_reminders = 1 WHERE id = ?").run(RAIDERS.plain);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 6, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.plain);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'late', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 4, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.away);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 5, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.optedOut);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 7, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.left);
  await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.deepEqual([...seen.recipients].sort(), [RAIDERS.signed, RAIDERS.plain, RAIDERS.officer], "signed-up raider, Member and officer; not unsigned, withdrew, away, opted out or left");
  assert.deepEqual(ledger(database).map(row => row["state"]), ["sent", "sent", "sent"]);
  database.close();
});

test("official raid reminders reach signed-up unconfirmed raid-rank members once with Confirm and Away buttons", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.exec("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1");
  database.exec("UPDATE members SET crew = 'onyx', signup_reminders = 1");
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(RAIDERS.optedOut);
  database.prepare("UPDATE members SET crew = 'amber' WHERE id = ?").run(RAIDERS.officer);

  for (const [member, state] of [[RAIDERS.raider, "reserve"], [RAIDERS.away, "in"], [RAIDERS.optedOut, "in"], [RAIDERS.plain, "in"]] as const) {
    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, ?, ?)").run(member, Number(member.slice(-1)), state, SEPTEMBER.opens);
  }

  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', ?)").run(RAIDERS.signed, SEPTEMBER.opens);

  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T00:59:59Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 1);
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T01:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.deepEqual(seen.recipients, [RAIDERS.signed]);
  assert.match(seen.messages[0]?.body.content ?? "", /Can you make it\? Choose \*\*Confirm\*\* or \*\*Away for this raid\*\*/u);
  assert.deepEqual(seen.messages[0]?.body.components[0]?.components.map(button => button.label), ["Confirm", "Away for this raid"]);
});

test("the DM is short, names the raid with Discord timestamps, and has the two buttons with signed ids", async () => {
  const { env } = setup();
  const { seen, transport } = discord();

  await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const message = seen.messages[0]?.body;
  const start = Date.parse(SEPTEMBER.start) / 1_000;

  assert.ok(message !== undefined);
  assert.ok(message.content.length < 300, "short");
  assert.match(message.content, new RegExp(`<t:${start}:F> \\(<t:${start}:R>\\)`, "u"));
  assert.match(message.content, /Hyjal Summit/u);
  assert.match(message.content, /You're signed up/u);
  assert.doesNotMatch(message.content, /I don't have you down/u);
  assert.deepEqual(message.components[0]?.components.map(button => button.label), ["Confirm", "I'm out"]);
  const verified = await Promise.all((message.components[0]?.components ?? []).map(button => verifyCommandId(button.custom_id, SECRET)));

  assert.deepEqual(verified, [{ scope: "nudge", action: "in", reference: "1" }, { scope: "nudge", action: "out", reference: "1" }]);
});

test("a member gets one DM for a raid, however often the cron runs", async () => {
  const { database, env } = setup();
  const { seen, transport } = discord();

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  await run(env, runSignupReminders(env, "2026-09-19T22:55:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(seen.messages.length, 0, "not before 6 pm Central the day before the cutoff");
  assert.equal(await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);

  for (const now of ["2026-09-19T23:05:00.000Z", "2026-09-20T12:00:00.000Z", "2026-09-21T00:55:00.000Z"]) assert.equal(await run(env, runSignupReminders(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0, now);
  assert.equal(seen.messages.length, 2);

  database.prepare("DELETE FROM signup_nudges WHERE member_id = ?").run(RAIDERS.officer);
  database.prepare("INSERT INTO signup_nudges (raid_id, member_id, state, attempts, created_at, updated_at) VALUES (1, ?, 'sending', 1, ?, ?)").run(RAIDERS.officer, SEPTEMBER.opens, SEPTEMBER.opens);
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T12:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.equal(await run(env, runSignupReminders(env, SEPTEMBER.start, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0, "none at the cutoff");
  database.close();
});

test("a member who confirms or withdraws before the next tick gets no DM, and a cancelled raid sends none", async () => {
  const { database, env } = setup();
  const { seen, transport } = discord();

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?)").run(RAIDERS.raider, "2026-09-19T20:00:00Z");
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', ?)").run(RAIDERS.officer, "2026-09-19T20:00:00Z");
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', ?)").run(RAIDERS.raider, "2026-09-19T20:00:00Z");
  database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND member_id = ?").run(RAIDERS.signed);
  await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.deepEqual(seen.recipients, [RAIDERS.officer]);
  database.prepare("UPDATE raids SET status = 'cancelled'").run();
  database.prepare("DELETE FROM signup_nudges").run();
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T12:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  database.close();
});

test("the reminder time follows the local clock across both clock changes", async () => {
  const { database, d1 } = setup();
  seedRaid(database, 2, "2026-11-02T02:00:00.000Z", "2026-11-02T04:00:00.000Z");
  seedRaid(database, 3, "2026-03-09T01:00:00.000Z", "2026-03-09T03:00:00.000Z");
  database.exec("UPDATE raids SET is_optional = 1");
  const opens = async (raid: number) => new Date(reminderOpensAt((await run(d1, resolveCommandRaids(String(raid), "2026-01-01T00:00:00Z")))[0] ?? (() => { throw new Error("missing raid"); })()) ?? "").toISOString();

  assert.equal(await opens(1), SEPTEMBER.opens, "6 pm CDT is 23:00 UTC");
  assert.equal(await opens(2), "2026-10-31T23:00:00.000Z", "Saturday 31 Oct, 6 pm CDT");
  assert.equal(await opens(3), "2026-03-08T00:00:00.000Z", "Saturday 7 Mar, 6 pm CST is 00:00 UTC");
  assert.equal(REMINDER_HOUR_LOCAL, 18);

  seedRaid(database, 4, "2026-11-05T02:00:00.000Z", "2026-11-05T04:00:00.000Z");
  database.exec("UPDATE raids SET is_optional = 1 WHERE id = 4");
  assert.equal(await opens(4), "2026-10-31T23:00:00.000Z", "same reminder time as the Sunday raid that shares the cutoff");

  for (const raidId of [2, 4]) {
    for (const member of [RAIDERS.raider, RAIDERS.signed, RAIDERS.withdrew, RAIDERS.away, RAIDERS.officer]) {
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, 'in', '2026-10-20T00:00:00Z')").run(raidId, member, Number(member.slice(-1)));
    }
  }

  const { seen, transport } = discord();
  const env = { DB: d1, DISCORD_BOT_TOKEN: BOT, FORM_SECRET: SECRET };

  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id IN (1, 3)").run();
  await run(env, runSignupReminders(env, "2026-10-31T22:55:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(seen.messages.length, 0, "5 minutes early");
  await run(env, runSignupReminders(env, "2026-10-31T23:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(seen.messages.length, 10, "two raids with the same cutoff; five signed-up active raiders for each");
  database.close();
});

test("a DM that is refused is logged as failed and not tried again; a short outage is tried a few times and then stops", async () => {
  const { database, env } = setup();
  const warnings: string[] = [];
  const warn = console.warn;

  database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(RAIDERS.signed);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  console.warn = (line: string) => { warnings.push(line); };

  try {
    const { seen, transport } = discord({ [RAIDERS.raider]: { status: 403, code: 50_007 } });

    const failingOpen: typeof fetch = async (input, init) => {
      const url = String(input);

      if (url.endsWith("/users/@me/channels") && init?.body !== undefined && String(init.body).includes(RAIDERS.officer)) {
        seen.recipients.push(RAIDERS.officer);

        return Response.json({ message: "down", code: 0 }, { status: 500 });
      }

      return transport(input, init);
    };

    await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(failingOpen, createDiscordGlobalLimit())));
    assert.deepEqual(ledger(database), [{ member_id: RAIDERS.raider, state: "failed", attempts: 1 }, { member_id: RAIDERS.officer, state: "retry", attempts: 1 }]);
    assert.equal(database.prepare("SELECT detail FROM signup_nudges WHERE member_id = ?").get(RAIDERS.raider)?.["detail"], "discord 403 code 50007");
    assert.equal(seen.messages.length, 0);

    for (let tick = 1; tick <= 6; tick++) await run(env, runSignupReminders(env, new Date(Date.parse(SEPTEMBER.opens) + tick * 300_000).toISOString(), withDiscordGlobalLimit(failingOpen, createDiscordGlobalLimit())));
    assert.deepEqual(ledger(database), [{ member_id: RAIDERS.raider, state: "failed", attempts: 1 }, { member_id: RAIDERS.officer, state: "failed", attempts: MAX_ATTEMPTS }]);
    assert.equal(seen.recipients.filter(recipient => recipient === RAIDERS.raider).length, 1, "a refused DM is tried once");
    assert.equal(seen.recipients.filter(recipient => recipient === RAIDERS.officer).length, MAX_ATTEMPTS);
    assert.equal(warnings.length, 1 + MAX_ATTEMPTS, "each failure is logged");
    assert.equal(warnings.some(line => line.includes(RAIDERS.raider)), false, "the log holds no member id");
  } finally {
    console.warn = warn;
    database.close();
  }
});

function seedDelivery(database: DatabaseSync, member: string, raid = 1, channelId = `8${member.slice(1)}`, messageId = `9${String(raid).padStart(17, "0")}`) {
  database.prepare(`
    INSERT OR REPLACE INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at)
    VALUES (?, ?, 'sent', 1, ?, ?, 1, '2026-09-20T01:00:00Z', '2026-09-20T01:00:00Z', '2026-09-20T01:00:00Z')
  `).run(raid, member, channelId, `${channelId}:${messageId}`);

  return { channelId, messageId };
}

function button(action: "in" | "out" | "away", actor: string, raid = "1", secret = SECRET, delivery?: { readonly channelId: string | null; readonly messageId: string | null; readonly guildId?: string | null }): Promise<CommandComponentInput> {
  return signCommandId("nudge", action, raid, secret).then(customId => ({
    id: `click-${action}-${actor}`,
    type: 3,
    actorId: actor,
    token: "interaction-token",
    channelId: delivery === undefined ? `8${actor.slice(1)}` : delivery.channelId,
    guildId: delivery?.guildId ?? null,
    customId,
    values: new Map(),
    selectedValues: [],
    messageId: delivery === undefined ? `9${raid.padStart(17, "0")}` : delivery.messageId,
  }));
}

const reply = Schema.Struct({ type: Schema.Finite, data: Schema.Struct({ content: Schema.String, flags: Schema.Finite }) });

function contextFor(env: ReturnType<typeof setup>["env"], now: string) {
  return { env: { ...env, DISCORD_GUILD_ID: id(7) }, now, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()) };
}

async function click(ctx: ReturnType<typeof contextFor>, input: CommandComponentInput): Promise<string> {
  const response = await runPrepared(ctx.env, prepareNudgeComponent(input, ctx));
  const parsed = Schema.decodeUnknownSync(reply)(await response?.json());

  assert.equal(parsed.data.flags, 64, "the reply is private");

  return parsed.data.content;
}

const signupRow = (database: DatabaseSync, member: string, raid = 1) => database.prepare("SELECT character_id, state FROM signups WHERE raid_id = ? AND member_id = ?").get(raid, member);

test("I'm in signs the member up with their main, and a second click changes nothing", async () => {
  const { database, env } = setup();
  const ctx = contextFor(env, "2026-09-20T15:00:00.000Z");

  seedDelivery(database, RAIDERS.raider, 1);
  assert.equal(await click(ctx, await button("in", RAIDERS.raider)), "You're confirmed for Hyjal Summit · Sunday, September 20 with First1 Last1.");
  assert.deepEqual({ ...signupRow(database, RAIDERS.raider) }, { character_id: 1, state: "in" });
  assert.equal(await click(ctx, await button("in", RAIDERS.raider)), "You're confirmed for Hyjal Summit · Sunday, September 20 with First1 Last1.");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE member_id = ?").get(RAIDERS.raider)?.["n"], 1);
  database.close();
});

test("I'm out records an answer for an optional raid member with no row, and withdraws a member who has one", async () => {
  const { database, d1, env } = setup(true);
  const ctx = contextFor(env, "2026-09-20T15:00:00.000Z");
  const missing = async () => await run(d1, raidCheckReport(RAIDERS.officer, "1", ctx.now));

  seedDelivery(database, RAIDERS.raider, 1);
  seedDelivery(database, RAIDERS.signed, 1);
  assert.match(await missing(), /No sign-up and no away notice: .*First1 Last1/u, "missing before the answer");
  assert.match(await click(ctx, await button("out", RAIDERS.raider)), /down as out/u);
  assert.deepEqual({ ...signupRow(database, RAIDERS.raider) }, { character_id: null, state: "out" });
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider)?.["source"], "reminder");
  assert.doesNotMatch(await missing(), /No sign-up and no away notice: .*First1 Last1/u, "the raid check excludes the member");
  assert.match(await click(ctx, await button("out", RAIDERS.raider)), /down as out|Marked away for 1 raid/u, "a second click is safe");

  assert.match(await click(ctx, await button("out", RAIDERS.signed)), /Marked away for 1 raid/u);
  assert.equal(signupRow(database, RAIDERS.signed)?.["state"], "out");
  database.close();
});

test("after the cutoff, a button refuses and saves nothing; a raid that starts has no buttons either", async () => {
  const { database, env } = setup();

  seedRaid(database, 5, "2026-09-24T01:00:00.000Z", "2026-09-24T03:00:00.000Z");
  database.exec("UPDATE raids SET is_optional = 1 WHERE id = 5");
  seedDelivery(database, RAIDERS.raider, 5);
  seedDelivery(database, RAIDERS.raider, 1);
  const ctx = contextFor(env, "2026-09-22T15:00:00.000Z");

  assert.match(await click(ctx, await button("in", RAIDERS.raider, "5")), /Sign-ups closed/u);
  assert.match(await click(ctx, await button("out", RAIDERS.raider, "5")), /Sign-ups closed/u);
  assert.equal(signupRow(database, RAIDERS.raider, 5), undefined);
  assert.match(await click(contextFor(env, "2026-09-21T02:00:00.000Z"), await button("in", RAIDERS.raider)), /already started/u);
  database.close();
});

test("a button with a wrong signature, a wrong scope or a stranger as the clicker does nothing", async () => {
  const { database, env } = setup();
  const ctx = contextFor(env, "2026-09-20T15:00:00.000Z");

  assert.equal(await runPrepared(ctx.env, prepareNudgeComponent(await button("in", RAIDERS.raider, "1", "another-secret-of-at-least-32-characters"), ctx)), null);
  assert.equal(await runPrepared(ctx.env, prepareNudgeComponent({ ...await button("in", RAIDERS.raider), customId: (await button("in", RAIDERS.raider)).customId.replace(":in:", ":out:") }, ctx)), null);
  assert.equal(await runPrepared(ctx.env, prepareNudgeComponent({ ...await button("in", RAIDERS.raider), customId: await signCommandId("news", "toggle", "daily", SECRET) }, ctx)), null);
  assert.match(await click(ctx, await button("in", "300000000000000099")), /no longer valid/u, "a clicker with no delivery ledger row is refused before any write");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups").get()?.["n"], 2, "only the two rows of the setup");
  database.close();
});

test("the opt-out flag stops the DM, from the data function and from the chat tool", async () => {
  const { database, d1, env } = setup();

  database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(RAIDERS.signed);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);

  assert.deepEqual(await run(d1, setProfileSettings({ member_id: RAIDERS.officer }, { signupReminders: false })), {
    outcome: "saved", timezone: null, surveyOptIn: true, signupReminders: false,
  });
  assert.deepEqual(await run(d1, setProfileSettings({ member_id: "300000000000000099" }, { signupReminders: false })), {
    outcome: "not_member",
  });

  const requestEnv: WithDb<RequestEnv> = {
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS,
    DB: d1,
    DISCORD_BOT_TOKEN: BOT,
    DISCORD_GUILD_ID: id(7),
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    AI: { async run() { return { response: "ready" }; } },
  };

  const tool = (effectTools(requestEnv, characterTools(requestEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: RAIDERS.raider, requestId: "req-rem", now: SEPTEMBER.opens })))
    .find(item => item.definition.function.name === "set_my_settings");

  assert.ok(tool !== undefined);
  assert.match(await runPure(tool.run(JSON.stringify({ signupReminders: "off" }), { id: "call-1" })), /"signupReminders":"off"/u);
  const { seen, transport } = discord();

  await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.deepEqual(seen.recipients, [], "both opted out");
  assert.match(await runPure(tool.run(JSON.stringify({ signupReminders: "on" }), { id: "call-4" })), /"signupReminders":"on"/u);
  await run(env, runSignupReminders(env, "2026-09-20T12:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.deepEqual(seen.recipients, [RAIDERS.raider]);
  assert.equal((await reminderMessage((await run(d1, resolveCommandRaids("1", SEPTEMBER.opens)))[0] ?? (() => { throw new Error("missing raid"); })(), SEPTEMBER.start, SECRET)).components?.length, 1);
  database.close();
});

test("a failed write after a sent DM does not mark the row retry, so the next run sends no second DM", async () => {
  const { database, env } = setup();
  const { seen, transport } = discord();

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);

  const failing = {
    ...env,
    DB: {
      prepare: (sql: string) => {
        if (sql.includes("state = 'sent'")) throw new Error("d1 is down");

        return env.DB.prepare(sql);
      },
    },
  };


  assert.equal(await run(failing, runSignupReminders(failing, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);
  assert.equal(seen.messages.length, 2);
  assert.deepEqual(ledger(database).map(row => row["state"]), ["sending", "sending"], "the row is not retry");
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T12:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.equal(seen.messages.length, 2, "no second DM");
  database.close();
});

test("a hold that an officer adds between the list and the claim stops the DMs of that run", async () => {
  const { database, env } = setup();
  const { seen, transport } = discord();
  let held = false;

  const racing: D1Database = {
    prepare(sql) {
      if (!held && sql.includes("INSERT OR IGNORE INTO signup_nudges")) {
        database.prepare("UPDATE raids SET held_until = '2026-09-19T23:30:00.000Z' WHERE id = 1").run();
        held = true;
      }

      return env.DB.prepare(sql);
    },
  };

  await run(racing, runSignupReminders({ ...env }, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(held, "the hold was added after the list was read");
  assert.deepEqual(seen.recipients, [], "no DM goes to a raid that members cannot see");
  assert.deepEqual(ledger(database), [], "and no member is marked as sent");
  database.close();
});

test("the Wednesday DM marks the caller away for this raid only, even after roster confirmation", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.exec(`
    UPDATE raids SET starts_at = '2026-09-24T01:00:00Z', ends_at = '2026-09-24T03:00:00Z';
    INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at)
    SELECT 'p', 1, id, 'confirmed', '2026-09-24T01:00:00Z', '2026-09-20T00:00:00Z' FROM members WHERE rank = 'officer';
  `);
  database.exec("UPDATE raids SET title = 'Onyx Hyjal'; UPDATE members SET crew = 'amber'");
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p', 1, ?, 2, 'tank', 'main', 1, 'in', ?)").run(RAIDERS.signed, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', ?)").run(RAIDERS.signed, SEPTEMBER.opens);
  const { seen, transport } = discord();
  const now = "2026-09-23T01:00:00Z";
  const live = { ...env, DISCORD_OFFICERS_CHANNEL_ID: "900000000000000004", JOBS: { async send() { assert.fail("already confirmed"); } } };

  assert.equal(await run(live, runSignupReminders(live, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 1);
  assert.deepEqual(seen.recipients, [RAIDERS.signed]);
  const nudge = database.prepare("SELECT dm_channel_id, result_ref FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.signed);
  const channelId = String(nudge?.["dm_channel_id"]);
  const messageId = String(nudge?.["result_ref"]).split(":")[1] ?? "";
  const customId = seen.messages[0]?.body.components[0]?.components[1]?.custom_id ?? "";

  assert.equal(await click(contextFor(env, now), { ...await button("away", RAIDERS.signed, "1", SECRET, { channelId, messageId }), customId }), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM absences WHERE member_id = ?").get(RAIDERS.signed)?.["n"], 0);
  assert.equal(signupRow(database, RAIDERS.signed)?.["state"], "out");
});

test("a raider who goes away while another reminder is sent gets no DM", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(RAIDERS.officer);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?)").run(RAIDERS.raider, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', ?), (1, ?, 'pending', NULL, 'roster', ?)").run(RAIDERS.raider, SEPTEMBER.opens, RAIDERS.signed, SEPTEMBER.opens);
  const { seen, transport } = discord();

  await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(async (input, init) => {
    database.prepare("UPDATE signups SET state = 'out' WHERE member_id = ?").run(RAIDERS.signed);

    return transport(input, init);
  }, createDiscordGlobalLimit())));
  assert.deepEqual(seen.recipients, [RAIDERS.raider]);
  assert.equal(ledger(database).length, 1);
});

for (const confirm of [false, true]) {
  test(`the officer reminder waits until 60 hours before the raid and ${confirm ? "stops on confirmation before delivery" : "mentions only Officer once in officer chat"}`, async t => {
    const { database, env, d1 } = setup(false);

    t.after(() => database.close());
    const sent: string[] = [];

    const live = {
      ...env, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: id(7), DISCORD_OFFICERS_CHANNEL_ID: id(2), DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: id(3),
      DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: id(4), raider: id(5), member: id(6), trial: id(7), founding: id(8), reserve: id(9) }),
      JOBS: { async send(job: { id: string }) { sent.push(job.id); } },
    };

    const now = "2026-09-18T13:00:00Z";

    database.exec("UPDATE raids SET held_until = '2026-09-19T01:00:00Z'");
    seedRaid(database, 2, SEPTEMBER.start, SEPTEMBER.end);
    seedRaid(database, 3, SEPTEMBER.start, SEPTEMBER.end, "cancelled");
    database.exec("UPDATE raids SET is_optional = 1 WHERE id = 2");
    await run(live, runRosterReminders(live, "2026-09-18T12:59:59Z", queueChannelMessage));
    assert.equal(sent.length, 0);
    await run(live, runRosterReminders(live, now, queueChannelMessage));
    await run(live, runRosterReminders(live, now, queueChannelMessage));
    assert.equal(sent.length, 1);
    const job = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: sent[0] ?? "" })));

    assert.ok(job);

    if (confirm) {
      database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('p', 1, ?, 'confirmed', ?, ?)").run(RAIDERS.officer, SEPTEMBER.start, now);
    }

    const posts: string[] = [];

    await run(live, processRaidCommandJob(job, live, withDiscordGlobalLimit(async (input, init) => {
      if (init?.method !== "POST") return Response.json([]);
      posts.push(String(input));
      const body = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Unknown }))(JSON.parse(String(init.body)));

      assert.ok(body.content.includes(`<@&${id(4)}>`));
      assert.ok(body.content.includes(`<#${id(3)}>`));
      assert.deepEqual(body.allowed_mentions, { parse: [], roles: [id(4)] });

      return Response.json({ id: id(9), channel_id: id(2) });
    }, createDiscordGlobalLimit()), () => new Date(now)));
    assert.deepEqual(posts, confirm ? [] : [`https://discord.com/api/v10/channels/${id(2)}/messages`]);
  });
}

test("official 24h reminder sends Confirm and Away buttons to signed-up unconfirmed members, excluding unsigned, confirmed, away, omitted, standby, and social members", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.exec("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1");
  database.exec("UPDATE members SET crew = 'onyx', signup_reminders = 1");
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(RAIDERS.optedOut);
  database.prepare("UPDATE members SET crew = 'amber' WHERE id = ?").run(RAIDERS.officer);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?)").run(RAIDERS.raider, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', 1, 'signup', ?)").run(RAIDERS.signed, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at) VALUES ('p-crew', 1, ?, 'confirmed', ?, '2026-09-18T00:00:00Z', '2026-09-18T01:00:00Z')").run(RAIDERS.officer, SEPTEMBER.start);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p-crew', 1, ?, 8, 'tank', 'main', 1, 'in', ?)").run(RAIDERS.officer, SEPTEMBER.opens);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', ?)").run(RAIDERS.officer, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', ?)").run(RAIDERS.officer, SEPTEMBER.opens);

  const { seen, transport } = discord();
  const start = Date.parse(SEPTEMBER.start) / 1_000;

  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T00:59:59Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);
  assert.deepEqual([...seen.recipients].sort(), [RAIDERS.raider, RAIDERS.officer]);
  assert.ok(
    (seen.messages[0]?.body.content ?? "").startsWith(
      `**Onyx Hyjal** starts <t:${start}:F> (<t:${start}:R>).\n\nCan you make it? Choose **Confirm** or **Away for this raid** by <t:${start}:F>.\n\n-# You can turn off signup reminders at any time.`,
    ),
  );
  assert.deepEqual(seen.messages[0]?.body.components[0]?.components.map(button => button.label), ["Confirm", "Away for this raid"]);
});

test("official event-linked raid uses authoritative signup_closes_at instead of legacy Sunday cutoff", async t => {
  const { database, env } = setup(true);

  t.after(() => database.close());
  database.prepare("UPDATE absences SET to_date = '2026-09-25' WHERE member_id = ?").run(RAIDERS.away);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  database.prepare("UPDATE raids SET event_id = 'evt-deadline-1', starts_at = '2026-09-24T01:00:00.000Z', ends_at = '2026-09-24T03:00:00.000Z', signup_closes_at = '2026-09-23T22:00:00.000Z' WHERE id = 1").run();
  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, "2026-09-22T22:59:59.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
  assert.equal(await run(env, runSignupReminders(env, "2026-09-22T23:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);
  assert.equal(seen.messages.length, 2);
});

test("official 24h reminder preserves DST elapsed 24 hours, preserves assigned alt on Confirm, and supports first-time official Away", async t => {
  const { database, d1, env } = setup(false);

  t.after(() => database.close());
  seedRaid(database, 2, "2026-11-02T01:00:00.000Z", "2026-11-02T03:00:00.000Z");
  const fallRaid = (await run(d1, resolveCommandRaids("2", "2026-01-01T00:00:00Z")))[0];

  assert.ok(fallRaid !== undefined);
  assert.equal(reminderOpensAt(fallRaid), "2026-11-01T01:00:00Z");

  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (101, ?, 'Alt', 'Healer', 'Priest', 'Holy', 'healer', 0)").run(RAIDERS.raider);
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at) VALUES ('p-alt', 1, ?, 'confirmed', ?, '2026-09-18T00:00:00Z', '2026-09-18T01:00:00Z')").run(RAIDERS.officer, SEPTEMBER.start);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p-alt', 1, ?, 101, 'healer', 'main', 1, 'in', ?)").run(RAIDERS.raider, SEPTEMBER.opens);

  const ctx = contextFor(env, "2026-09-20T01:00:00Z");

  seedDelivery(database, RAIDERS.raider, 1);
  seedDelivery(database, RAIDERS.officer, 1);
  assert.equal(await click(ctx, await button("in", RAIDERS.raider)), "You're confirmed for Hyjal Summit · Sunday, September 20 with Alt Healer.");
  assert.deepEqual({ ...signupRow(database, RAIDERS.raider) }, { character_id: 101, state: "in" });
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider)?.["state"], "confirmed");

  const awayCustomId = await signCommandId("nudge", "away", "1", SECRET);

  assert.equal(await click(ctx, { ...await button("away", RAIDERS.officer), customId: awayCustomId }), "You're marked away for this raid. Your other raids are unchanged.");
  assert.deepEqual({ ...signupRow(database, RAIDERS.officer) }, { character_id: null, state: "out" });
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.officer)?.["state"], "away");
});

test("delivery ledger rejects wrong recipient, stale message ref, and wrong raid type", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  const { seen, transport } = discord();

  await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const nudge = database.prepare("SELECT dm_channel_id, result_ref FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider);
  const channelId = String(nudge?.["dm_channel_id"]);
  const messageId = String(nudge?.["result_ref"]).split(":")[1] ?? "";
  const confirmId = seen.messages.find(item => item.channel === channelId)?.body.components[0]?.components[0]?.custom_id ?? "";
  const ctx = contextFor(env, "2026-09-20T02:00:00Z");

  assert.match(await click(ctx, { ...await button("in", RAIDERS.officer), customId: confirmId, channelId, messageId }), /belongs to another member/u);
  assert.match(await click(ctx, { ...await button("in", RAIDERS.raider), customId: confirmId, channelId, messageId: "999999999999999999" }), /out of date/u);
  assert.match(await click(ctx, await button("out", RAIDERS.raider)), /doesn't match this raid/u);

  database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
  const awayId = await signCommandId("nudge", "away", "1", SECRET);

  assert.match(await click(ctx, { ...await button("out", RAIDERS.raider), customId: awayId }), /doesn't match this raid/u);
});

test("stale sending claim recovery retries expired pre-POST claim, recovers lost receipt across 125 messages even after opt-out, fences stale workers, and never double-sends on uncertain history", async t => {
  const { database, env } = setup(true);

  t.after(() => database.close());
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("INSERT INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at) VALUES (1, ?, 'sending', 1, NULL, NULL, 1, '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z')").run(RAIDERS.raider);

  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, "2026-09-19T23:06:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);
  assert.ok(seen.recipients.includes(RAIDERS.raider), "expired pre-POST claim retried and delivered");

  const { database: db2, env: env2 } = setup(true);

  t.after(() => db2.close());
  const dmChannel = `8${RAIDERS.raider.slice(1)}`;
  const jobKey = `signup-nudge:1:${RAIDERS.raider}`;
  const { postOnceMarker, withHiddenMarker } = await import("../../../packages/core/src/discord/post-once.ts");

  db2.prepare("UPDATE members SET signup_reminders = 0").run();
  db2.prepare("INSERT INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at) VALUES (1, ?, 'sending', 1, ?, NULL, 1, '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z')").run(RAIDERS.raider, dmChannel);
  db2.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES (?, ?, '900000000000000100', 'attempt', '2026-09-19T23:00:00Z')").run(jobKey, dmChannel);

  const markedContent = withHiddenMarker({ content: "hello" }, postOnceMarker(jobKey)).content ?? "";

  const allMessages = Array.from({ length: 125 }, (_, index) => ({
    id: String(900000000000000101n + BigInt(index)),
    channel_id: dmChannel,
    author: { id: "100000000000000001" },
    content: index === 120 ? markedContent : `noise ${index}`,
  }));

  let postCount = 0;

  const pagedTransport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "POST") {
      postCount += 1;

      return Response.json({ id: "900000000000000999" });
    }

    if (/\/channels\/\d+$/u.test(url)) return Response.json({ id: dmChannel, type: 1 });
    const after = BigInt(new URL(url).searchParams.get("after") ?? "0");
    const limit = Number(new URL(url).searchParams.get("limit") ?? "100");
    const page = allMessages.filter(msg => BigInt(msg.id) > after).slice(0, limit);

    return Response.json(page);
  };

  await run(env2, runSignupReminders(env2, "2026-09-19T23:06:00Z", withDiscordGlobalLimit(pagedTransport, createDiscordGlobalLimit())));
  const recovered = db2.prepare("SELECT state, result_ref, claim_generation FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider);

  assert.deepEqual({ ...recovered }, { state: "sent", result_ref: `${dmChannel}:900000000000000221`, claim_generation: 2 });
  assert.equal(postCount, 0, "lost receipt recovered across 125 messages with zero resends even after opt-out");

  const { database: db3, env: env3 } = setup(true);

  t.after(() => db3.close());
  const ch3 = `8${RAIDERS.officer.slice(1)}`;
  const key3 = `signup-nudge:1:${RAIDERS.officer}`;

  db3.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  db3.prepare("INSERT INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at) VALUES (1, ?, 'sending', 1, ?, NULL, 1, '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z', '2026-09-19T23:00:00Z')").run(RAIDERS.officer, ch3);
  db3.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES (?, ?, '100', 'attempt', '2026-09-19T23:00:00Z')").run(key3, ch3);
  db3.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(RAIDERS.signed);

  let resent = 0;

  const emptyHistory: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      resent += 1;

      return Response.json({ id: "999" });
    }

    if (/\/channels\/\d+$/u.test(String(input))) return Response.json({ id: ch3, type: 1 });

    return Response.json([]);
  };

  await run(env3, runSignupReminders(env3, "2026-09-19T23:06:00Z", withDiscordGlobalLimit(emptyHistory, createDiscordGlobalLimit())));
  assert.equal(db3.prepare("SELECT state, detail FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.officer)?.["state"], "failed");
  assert.equal(resent, 0, "uncertain history never double-sends");
});

test("legacy raid interaction replay preserves newer answers for both Confirm->Away->replay Confirm and Away->Confirm->replay Away", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  const ctx = contextFor(env, "2026-09-20T02:00:00Z");
  const delivery1 = seedDelivery(database, RAIDERS.raider, 1);
  const delivery2 = seedDelivery(database, RAIDERS.officer, 1);

  const confirmClick = { ...await button("in", RAIDERS.raider, "1", SECRET, delivery1), id: "legacy-confirm-1" };
  const awayClick = { ...await button("away", RAIDERS.raider, "1", SECRET, delivery1), id: "legacy-away-2" };

  assert.match(await click(ctx, confirmClick), /You're confirmed for Hyjal Summit/u);
  assert.equal(signupRow(database, RAIDERS.raider)?.["state"], "in");
  assert.equal(await click(ctx, awayClick), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(signupRow(database, RAIDERS.raider)?.["state"], "out");
  assert.match(await click(ctx, confirmClick), /You're confirmed for Hyjal Summit/u);
  assert.equal(signupRow(database, RAIDERS.raider)?.["state"], "out", "replayed Confirm must not reverse newer Away on legacy raid");
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider)?.["state"], "away");

  const officerAway = { ...await button("away", RAIDERS.officer, "1", SECRET, delivery2), id: "legacy-away-3" };
  const officerConfirm = { ...await button("in", RAIDERS.officer, "1", SECRET, delivery2), id: "legacy-confirm-4" };

  assert.equal(await click(ctx, officerAway), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(signupRow(database, RAIDERS.officer)?.["state"], "out");
  assert.match(await click(ctx, officerConfirm), /You're confirmed for Hyjal Summit/u);
  assert.equal(signupRow(database, RAIDERS.officer)?.["state"], "in");
  assert.equal(await click(ctx, officerAway), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(signupRow(database, RAIDERS.officer)?.["state"], "in", "replayed Away must not reverse newer Confirm on legacy raid");
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.officer)?.["state"], "confirmed");
});

test("unconfirmed in, late, and pending signups receive official reminders while confirmed, away, and waiting signups do not", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  seedMember(database, RAIDERS.late, "raider");
  database.prepare("UPDATE members SET signup_reminders = 1").run();
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id IN (?, ?)").run(RAIDERS.optedOut, RAIDERS.plain);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 9, 'late', '2026-09-10T00:00:00Z')").run(RAIDERS.late);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, event_place, updated_at) VALUES (1, ?, 8, 'reserve', 'tank:waiting', '2026-09-10T00:00:00Z')").run(RAIDERS.officer);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-18T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', '2026-09-18T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', '2026-09-18T00:00:00Z')").run(RAIDERS.signed);

  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 2);
  assert.deepEqual([...seen.recipients].sort(), [RAIDERS.raider, RAIDERS.late], "pending and unconfirmed late signups receive the DM; confirmed and waiting signups do not");
});

test("moving signup_closes_at or ends_at to the past during DM channel creation stops the send before POST", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id <> ?").run(RAIDERS.raider);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("UPDATE raids SET event_id = 'evt-close-race', signup_closes_at = '2026-09-20T12:00:00.000Z' WHERE id = 1").run();
  const { seen, transport } = discord();
  let raced = false;

  const racingTransport: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/users/@me/channels")) {
      raced = true;
      database.prepare("UPDATE raids SET signup_closes_at = '2026-09-20T00:30:00.000Z', ends_at = '2026-09-20T00:45:00.000Z' WHERE id = 1").run();
    }

    return transport(input, init);
  };

  await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(racingTransport, createDiscordGlobalLimit())));
  assert.equal(raced, true, "DM channel creation was attempted before the race");
  assert.equal(seen.messages.length, 0, "no message is posted after deadline/end time moves to the past");
});

test("DM verification rejects guild interactions, missing ledger rows, missing message refs, and mismatched channel or message IDs with zero writes", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  const ctx = contextFor(env, "2026-09-20T02:00:00Z");

  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: "800000000000000001", messageId: "900000000000000001", guildId: "700000000000000001" })), /direct messages/u);
  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: "800000000000000001", messageId: "900000000000000001" })), /no longer valid/u);
  assert.match(await click(ctx, await button("away", RAIDERS.raider, "1", SECRET, { channelId: null, messageId: null })), /no longer valid/u);

  const delivery = seedDelivery(database, RAIDERS.raider, 1);

  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: delivery.channelId, messageId: null })), /out of date/u);
  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: "899999999999999999", messageId: delivery.messageId })), /out of date/u);
  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: delivery.channelId, messageId: "999999999999999999" })), /out of date/u);
  assert.match(await click(ctx, await button("in", RAIDERS.raider, "1", SECRET, { channelId: delivery.channelId, messageId: delivery.messageId, guildId: "700000000000000001" })), /direct messages/u);

  assert.equal(signupRow(database, RAIDERS.raider), undefined, "zero signup or withdrawal writes on rejected interactions");
});

test("legacy signup and withdrawal receipt faults roll back signups and responses atomically", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  const ctx = contextFor(env, "2026-09-20T02:00:00Z");
  const delivery1 = seedDelivery(database, RAIDERS.raider, 1);
  const delivery2 = seedDelivery(database, RAIDERS.signed, 1);

  database.exec("CREATE TRIGGER fail_legacy_receipt BEFORE INSERT ON legacy_raid_signup_receipts BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END");

  const confirmInteraction = { ...await button("in", RAIDERS.raider, "1", SECRET, delivery1), id: "atomic-confirm-fault" };

  await assert.rejects(
    () => click(ctx, confirmInteraction),
    /receipt write failed/u,
  );
  assert.equal(signupRow(database, RAIDERS.raider), undefined, "failed receipt insert must roll back signup insert");
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.raider), undefined, "failed receipt insert must roll back member response");

  const awayInteraction = { ...await button("away", RAIDERS.signed, "1", SECRET, delivery2), id: "atomic-away-fault" };

  await assert.rejects(
    () => click(ctx, awayInteraction),
    /receipt write failed/u,
  );
  assert.equal(signupRow(database, RAIDERS.signed)?.["state"], "in", "failed receipt insert must roll back withdrawal update");
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.signed), undefined, "failed receipt insert must roll back away response");
});

test("clock advancing past the deadline during DM channel creation stops the send before POST", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id <> ?").run(RAIDERS.raider);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.raider);
  database.prepare("UPDATE raids SET event_id = 'evt-clock-race', signup_closes_at = '2026-09-20T01:00:05.000Z' WHERE id = 1").run();
  const { seen, transport } = discord();
  let currentNow = "2026-09-20T01:00:04.000Z";
  let raced = false;

  const slowDmTransport: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/users/@me/channels")) {
      raced = true;
      currentNow = "2026-09-20T01:00:06.000Z";
    }

    return transport(input, init);
  };

  await run(env, runSignupReminders(env, currentNow, withDiscordGlobalLimit(slowDmTransport, createDiscordGlobalLimit()), () => currentNow));
  assert.equal(raced, true, "DM channel creation was attempted before the clock advanced");
  assert.equal(seen.messages.length, 0, "no message is posted once the live clock passes signup_closes_at");
});

test("older legacy signup, withdrawal, and decline requests leave signups, newer responses, and receipts untouched", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  const olderCtx = contextFor(env, "2026-09-20T02:00:00Z");
  const deliverySigned = seedDelivery(database, RAIDERS.signed, 1);
  const deliveryOut = seedDelivery(database, RAIDERS.withdrew, 1);
  const deliveryRaider = seedDelivery(database, RAIDERS.raider, 1);

  database.prepare(
    "INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', '2026-09-20T03:00:00Z')",
  ).run(RAIDERS.signed);
  database.prepare(
    "INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'away', NULL, 'withdraw', '2026-09-20T03:00:00Z')",
  ).run(RAIDERS.withdrew);
  database.prepare(
    "INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', '2026-09-20T03:00:00Z')",
  ).run(RAIDERS.raider);

  await click(olderCtx, { ...await button("away", RAIDERS.signed, "1", SECRET, deliverySigned), id: "stale-withdraw-older" });
  await click(olderCtx, { ...await button("in", RAIDERS.withdrew, "1", SECRET, deliveryOut), id: "stale-confirm-older" });
  await click(olderCtx, { ...await button("away", RAIDERS.raider, "1", SECRET, deliveryRaider), id: "stale-decline-older" });

  assert.equal(signupRow(database, RAIDERS.signed)?.["state"], "in", "older withdrawal must not mutate signups when response is newer");
  assert.equal(signupRow(database, RAIDERS.withdrew)?.["state"], "out", "older signup must not mutate signups when response is newer");
  assert.equal(signupRow(database, RAIDERS.raider), undefined, "older decline must not insert signups when response is newer");

  assert.deepEqual(
    database.prepare("SELECT member_id, state, updated_at FROM raid_member_responses WHERE raid_id = 1 ORDER BY member_id").all().map(row => ({ ...row })),
    [
      { member_id: RAIDERS.raider, state: "confirmed", updated_at: "2026-09-20T03:00:00Z" },
      { member_id: RAIDERS.signed, state: "confirmed", updated_at: "2026-09-20T03:00:00Z" },
      { member_id: RAIDERS.withdrew, state: "away", updated_at: "2026-09-20T03:00:00Z" },
    ],
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM legacy_raid_signup_receipts WHERE raid_id = 1").get()?.["count"],
    0,
    "older requests blocked by newer responses must insert 0 receipts",
  );
});

test("unsigned members receive zero DMs for optional raids while signed-up in/late members get one DM and Confirm or I'm out settles them", async t => {
  const { database, env } = setup(true);

  t.after(() => database.close());
  seedMember(database, RAIDERS.late, "raider");
  const unsignedMember = "300000000000000010";
  const confirmedMember = "300000000000000011";
  const awayDecisionMember = "300000000000000012";
  const reserveSignupMember = "300000000000000013";

  for (const [memberId, rank, charId] of [
    [unsignedMember, "member", 10],
    [confirmedMember, "raider", 11],
    [awayDecisionMember, "raider", 12],
    [reserveSignupMember, "raider", 13],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, signup_reminders) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z', NULL, 1)").run(memberId, `Extra ${charId}`, rank);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'Warrior', 'Protection', 'tank', 1)").run(charId, memberId, `Extra${charId}`, "Char");
  }

  database.prepare("UPDATE members SET signup_reminders = 1 WHERE id = ?").run(RAIDERS.plain);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 6, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.plain);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 9, 'late', '2026-09-10T00:00:00Z')").run(RAIDERS.late);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 11, 'in', '2026-09-10T00:00:00Z')").run(confirmedMember);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', '2026-09-10T00:00:00Z')").run(confirmedMember);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 12, 'in', '2026-09-10T00:00:00Z')").run(awayDecisionMember);
  database.prepare("INSERT INTO raid_away_decisions (raid_id, member_id, decided_at) VALUES (1, ?, '2026-09-10T00:00:00Z')").run(awayDecisionMember);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 13, 'reserve', '2026-09-10T00:00:00Z')").run(reserveSignupMember);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 4, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.away);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 5, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.optedOut);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 7, 'in', '2026-09-10T00:00:00Z')").run(RAIDERS.left);

  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, SEPTEMBER.opens, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 3);
  assert.deepEqual(
    [...seen.recipients].sort(),
    [RAIDERS.signed, RAIDERS.plain, RAIDERS.late],
    "only signed-up in/late members without confirmed/away/absence/opt-out get optional DMs; unsigned raiders and guild Members get 0",
  );
  assert.equal(seen.recipients.includes(RAIDERS.raider), false);
  assert.equal(seen.recipients.includes(RAIDERS.officer), false);
  assert.equal(seen.recipients.includes(unsignedMember), false);

  const firstBody = seen.messages[0]?.body;

  assert.ok(firstBody !== undefined);
  assert.doesNotMatch(firstBody.content, /I don't have you down/u);
  assert.match(firstBody.content, /You're signed up/u);
  assert.deepEqual(firstBody.components[0]?.components.map(b => b.label), ["Confirm", "I'm out"]);

  const ctx = contextFor(env, "2026-09-20T15:00:00.000Z");
  const signedNudge = database.prepare("SELECT dm_channel_id, result_ref FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.signed);
  const lateNudge = database.prepare("SELECT dm_channel_id, result_ref FROM signup_nudges WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.late);
  const signedDelivery = { channelId: String(signedNudge?.["dm_channel_id"]), messageId: String(signedNudge?.["result_ref"]).split(":")[1] ?? "" };
  const lateDelivery = { channelId: String(lateNudge?.["dm_channel_id"]), messageId: String(lateNudge?.["result_ref"]).split(":")[1] ?? "" };

  assert.match(await click(ctx, await button("in", RAIDERS.signed, "1", SECRET, signedDelivery)), /You're confirmed for Hyjal Summit/u);
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.signed)?.["state"], "confirmed");

  assert.match(await click(ctx, await button("out", RAIDERS.late, "1", SECRET, lateDelivery)), /Marked away for 1 raid/u);
  assert.equal(signupRow(database, RAIDERS.late)?.["state"], "out");
  assert.equal(database.prepare("SELECT state FROM raid_member_responses WHERE raid_id = 1 AND member_id = ?").get(RAIDERS.late)?.["state"], "away");

  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T16:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 0);
});

test("unsigned crew, unsigned proposal seats, and guild Members receive zero DMs for official raids while signed-up unconfirmed in/late members get one DM", async t => {
  const { database, env } = setup(false);

  t.after(() => database.close());
  seedMember(database, RAIDERS.late, "raider");
  const proposalOnlyMember = "300000000000000014";
  const confirmedMember = "300000000000000015";
  const reserveSeatMember = "300000000000000016";

  for (const [memberId, charId] of [
    [proposalOnlyMember, 14],
    [confirmedMember, 15],
    [reserveSeatMember, 16],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, signup_reminders, crew) VALUES (?, ?, 'raider', '[]', '2026-08-01T00:00:00Z', NULL, 1, 'onyx')").run(memberId, `Official ${charId}`);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'Warrior', 'Protection', 'tank', 1)").run(charId, memberId, `Off${charId}`, "Char");
  }

  database.exec("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1");
  database.exec("UPDATE members SET crew = 'onyx', signup_reminders = 1");
  database.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(RAIDERS.optedOut);

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at) VALUES ('p-signed-only', 1, ?, 'confirmed', ?, '2026-09-18T00:00:00Z', '2026-09-18T01:00:00Z')").run(RAIDERS.officer, SEPTEMBER.start);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p-signed-only', 1, ?, 14, 'tank', 'main', 1, 'none', '')").run(proposalOnlyMember);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p-signed-only', 1, ?, 16, 'tank', 'reserve', 1, 'in', ?)").run(reserveSeatMember, SEPTEMBER.opens);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 9, 'late', ?)").run(RAIDERS.late, SEPTEMBER.opens);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 8, 'in', ?)").run(RAIDERS.officer, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'pending', NULL, 'roster', ?)").run(RAIDERS.officer, SEPTEMBER.opens);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 15, 'in', ?)").run(confirmedMember, SEPTEMBER.opens);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, ?, 'confirmed', NULL, 'signup', ?)").run(confirmedMember, SEPTEMBER.opens);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 16, 'in', ?)").run(reserveSeatMember, SEPTEMBER.opens);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 6, 'in', ?)").run(RAIDERS.plain, SEPTEMBER.opens);

  const { seen, transport } = discord();

  assert.equal(await run(env, runSignupReminders(env, "2026-09-20T01:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), 3);
  assert.deepEqual(
    [...seen.recipients].sort(),
    [RAIDERS.signed, RAIDERS.officer, RAIDERS.late],
    "only signed-up unconfirmed raid-rank members (pending or absent response) get official DMs; unsigned crew, unsigned proposal seat, confirmed, reserve seat, and guild Members get 0",
  );
  assert.equal(seen.recipients.includes(RAIDERS.raider), false);
  assert.equal(seen.recipients.includes(proposalOnlyMember), false);
  assert.equal(seen.recipients.includes(RAIDERS.plain), false);
  assert.equal(seen.recipients.includes(confirmedMember), false);
  assert.equal(seen.recipients.includes(reserveSeatMember), false);
});
