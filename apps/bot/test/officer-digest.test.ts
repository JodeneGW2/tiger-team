import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { digestMessage, readDigestFacts, runOfficerDigest, type DigestFacts } from "../src/officer-digest.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { run } from "./run-effect.ts";

const MORNING = "2026-12-13T15:30:00.000Z";

const EARLY = "2026-12-13T14:30:00.000Z";

const BOT_LOG = "300000000000000001";

const QUIET: DigestFacts = {
  date: "2026-12-13",
  applicationsOpen: 0,
  oldestApplicationDays: null,
  rosterProposals: 0,
  trialReviews: 0,
  returnedMembers: 0,
  failedJobs: 0,
  stuckJobs: 0,
  nextRaid: null,
};

const WAITING: DigestFacts = { ...QUIET, rosterProposals: 1 };

type Field = NonNullable<NonNullable<NonNullable<ReturnType<typeof digestMessage>>["embeds"]>[number]["fields"]>[number];

function fields(facts: DigestFacts): readonly Field[] {
  return digestMessage(facts)?.embeds?.[0]?.fields ?? [];
}

function fieldValue(facts: DigestFacts, name: string): string {
  const field = fields(facts).find(entry => entry.name === name);

  assert.ok(field, `digest field ${name}`);

  return field.value;
}

function seedMember(database: DatabaseSync, id: string): void {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, 'raider', '2026-11-01T00:00:00.000Z')").run(id, id);
}

test("a quiet day has no digest, also with a raid coming", () => {
  assert.equal(digestMessage(QUIET), null);
  assert.equal(digestMessage({ ...QUIET, nextRaid: { title: "Hyjal Summit", startsAt: "2026-12-14T02:00:00.000Z", signedUp: 18, reserves: 1, absent: 2 } }), null);
});

test("a digest with only a job problem says nothing is waiting", () => {
  const facts: DigestFacts = { ...QUIET, stuckJobs: 1 };

  assert.deepEqual(fields(facts).map(field => field.name), ["To do", "Jobs", "Next raid"]);
  assert.equal(fieldValue(facts, "To do"), "Nothing is waiting.");
  assert.equal(fieldValue(facts, "Next raid"), "No raid is scheduled.");
  assert.equal(digestMessage(facts)?.embeds?.[0]?.title, "Officer digest · Sunday, December 13");
  assert.equal(digestMessage(facts)?.embeds?.[0]?.footer, undefined, "no repeated footer");
  assert.deepEqual(digestMessage(facts)?.allowed_mentions, { parse: [] });
});

test("a busy day lists only the actions and alerts that have a count", () => {
  const facts: DigestFacts = {
    ...QUIET,
    applicationsOpen: 2,
    oldestApplicationDays: 1,
    rosterProposals: 1,
    trialReviews: 3,
    failedJobs: 1,
    stuckJobs: 2,
    nextRaid: { title: "Hyjal Summit", startsAt: "2026-12-14T02:00:00.000Z", signedUp: 18, reserves: 1, absent: 2 },
  };

  assert.deepEqual(fields(facts).map(field => field.name), ["To do", "Jobs", "Next raid"]);
  assert.ok(fields(facts).every(field => field.inline === false));
  assert.equal(fieldValue(facts, "To do"), "• 2 applications to review · oldest 1 day\n• 1 roster proposal to confirm\n• 3 trial reviews open");
  assert.equal(fieldValue(facts, "Jobs"), "• 1 job failed in the last 24 hours\n• 2 jobs stuck over 15 minutes");
  assert.equal(fieldValue(facts, "Next raid"), "**Hyjal Summit**\n<t:1797213600:F> · <t:1797213600:R>\n18 of 20 seats · 1 reserve · 2 absent");
});

test("a raid with no reserves and nobody absent leaves those counts out", () => {
  const nextRaid = { title: "Hyjal Summit", startsAt: "2026-12-14T02:00:00.000Z", signedUp: 18, reserves: 0, absent: 0 };

  assert.equal(fieldValue({ ...WAITING, nextRaid }, "Next raid").split("\n").at(-1), "18 of 20 seats");
});

test("the actions field leaves out zero counts", () => {
  assert.equal(fieldValue({ ...QUIET, returnedMembers: 1, applicationsOpen: 1, oldestApplicationDays: 0 }, "To do"), "• 1 application to review · oldest 0 days\n• 1 returned member to restore");
});

test("a raid title is escaped", () => {
  const nextRaid = { title: "**Raid** [x](y)", startsAt: "2026-12-14T02:00:00.000Z", signedUp: 1, reserves: 0, absent: 0 };

  assert.ok(fieldValue({ ...WAITING, nextRaid }, "Next raid").startsWith("**\\*\\*Raid\\*\\* \\[x\\]\\(y\\)**\n"));
});

test("a posted digest never holds a character name from the addon or the roster", async () => {
  const { database, d1 } = openMigratedDatabase();
  const env = { DB: d1, JOBS: { send: async () => {} }, DISCORD_BOT_LOG_CHANNEL_ID: BOT_LOG };

  seedMember(database, "a");
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('a', 'Wrong', 'Name', 'mage', 'fire', 'ranged', 1)").run();
  database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('a', 'real name', 'Real Name', NULL)").run();
  database.prepare("INSERT INTO trial_reviews (member_id, created_at, updated_at) VALUES ('a', ?, ?)").run(MORNING, MORNING);

  const id = await run(d1, runOfficerDigest(env, MORNING));
  const payload = String(database.prepare("SELECT payload FROM jobs WHERE id = ?").get(id)?.["payload"]);

  assert.match(payload, /1 trial review open/u);
  assert.doesNotMatch(payload, /Real Name|Wrong Name|Addon|AI use/u);
});

test("the facts come from the guild records for the next raid and the last day", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "a");
  seedMember(database, "b");
  seedMember(database, "c");
  database.prepare(`INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status)
    VALUES (1, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Hyjal Summit', 'Hyjal Summit', 20, 'planned')`).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'a', 'in', ?), (1, 'b', 'reserve', ?), (1, 'c', 'out', ?)").run(MORNING, MORNING, MORNING);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('c', '2026-12-13', '2026-12-13', 'work', ?)").run(MORNING);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('f', 'f', 'x', '{}', 'failed', ?, '2026-12-13T10:00:00.000Z')").run(MORNING);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('old', 'old', 'x', '{}', 'failed', ?, '2026-12-10T10:00:00.000Z')").run(MORNING);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('s', 's', 'x', '{}', 'running', ?, '2026-12-13T15:00:00.000Z')").run(MORNING);
  database.prepare("INSERT INTO trial_reviews (member_id, created_at, updated_at) VALUES ('a', ?, ?)").run(MORNING, MORNING);

  for (const kind of ["x", "addon_settlement"]) {
    for (const state of ["created", "enqueued"]) {
      const id = `${kind}-${state}`;
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '2026-12-13T15:00:00.000Z')").run(id, id, kind, JSON.stringify({ wake_at: MORNING }), state, MORNING);
    }
  }

  const facts = await run(d1, readDigestFacts(MORNING));

  assert.equal(facts.date, "2026-12-13");
  assert.equal(facts.failedJobs, 1, "only the failure from the last 24 hours counts");
  assert.equal(facts.stuckJobs, 3);
  assert.equal(facts.trialReviews, 1);
  assert.deepEqual(facts.nextRaid, { title: "Hyjal Summit", startsAt: "2026-12-14T02:00:00.000Z", signedUp: 1, reserves: 1, absent: 1 });
});

test("a quiet day posts no digest and builds no job", async () => {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];
  const env = { DB: d1, JOBS: { send: async (input: { readonly id: string }) => { sent.push(input.id); } }, DISCORD_BOT_LOG_CHANNEL_ID: BOT_LOG };

  assert.equal(await run(d1, runOfficerDigest(env, MORNING)), null);
  assert.deepEqual(sent, []);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
});

test("the digest is created once in the 9:00 Central hour, and only with a channel", async () => {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];
  const env = { DB: d1, JOBS: { send: async (input: { readonly id: string }) => { sent.push(input.id); } }, DISCORD_BOT_LOG_CHANNEL_ID: BOT_LOG };

  seedMember(database, "a");
  database.prepare("INSERT INTO trial_reviews (member_id, created_at, updated_at) VALUES ('a', ?, ?)").run(MORNING, MORNING);

  const counted = countD1(d1);

  for (const outside of [EARLY, "2026-12-13T16:00:00.000Z", "2026-12-13T22:00:00.000Z"]) {
    const skipped = await counted.measure(() => run(counted, runOfficerDigest(env, outside)));
    assert.equal(skipped.value, null, "only in the 9:00 Central hour");
    assert.deepEqual(skipped.counts, { statements: 0, batches: 0 });
  }

  const noChannel = await counted.measure(() => run(counted, runOfficerDigest({ ...env, DISCORD_BOT_LOG_CHANNEL_ID: "" }, MORNING)));
  assert.equal(noChannel.value, null, "not without a channel");
  assert.deepEqual(noChannel.counts, { statements: 0, batches: 0 });

  const first = await counted.measure(() => run(counted, runOfficerDigest(env, MORNING)));
  const id = first.value;
  const second = await counted.measure(() => run(counted, runOfficerDigest(env, "2026-12-13T15:35:00.000Z")));

  assert.equal(id, "raid-command:officer-digest:2026-12-13");
  assert.equal(second.value, id);
  assert.deepEqual(sent, [id], "the next tick finds the job and does not send it again");

  const row = database.prepare("SELECT kind, payload FROM jobs WHERE id = ?").get(id);

  assert.equal(row?.["kind"], "raid_command_post");
  assert.match(String(row?.["payload"]), new RegExp(`"channel_id":"${BOT_LOG}"`));
});
