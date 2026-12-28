import { discordCall } from "./discord-call.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as reviewDomain from "../src/domain/review-commands.ts";
import { ROLE_DELIVERY_ATTEMPT_LIMIT, ROLE_DELIVERY_BACKOFF_MINUTES, type TrialService } from "../src/stores/trial-store.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseObject } from "@tiger/core/schema";
import { openMigratedDatabase, requireRow, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { runBotLog } from "../src/bot-log.ts";
import {
  prepareReviewComponent,
  queueTrialOutcome,
  runReviewCommandMaintenance,
  type ReviewCommandEnv,
} from "../src/review-commands.ts";
import { signCommandId, type CommandComponentInput } from "../src/command-context.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, withTestStores, type WithDb, runPrepared, runWithStores } from "./run-effect.ts";

type ReviewCommandsData = { readonly [Name in keyof TrialService]: (...args: Parameters<TrialService[Name]>) => Promise<Effect.Success<ReturnType<TrialService[Name]>>> };

const createReviewCommandsData = (db: D1Database) => ({
  openTrialReview: (actor, input) => run(db, reviewDomain.openTrialReview(actor, input)),
  createTrialScoreAction: (actor, input) => run(db, reviewDomain.createTrialScoreAction(actor, input)),
  createTrialDecisionAction: (actor, input) => run(db, reviewDomain.createTrialDecisionAction(actor, input)),
  getTrialScoreAction: (actor, input) => run(db, reviewDomain.getTrialScoreAction(actor, input)),
  getTrialDecisionAction: (actor, input) => run(db, reviewDomain.getTrialDecisionAction(actor, input)),
  saveTrialScore: (actor, input) => run(db, reviewDomain.saveTrialScore(actor, input)),
  setTrialThread: (actor, input) => run(db, reviewDomain.setTrialThread(actor, input)),
  listPendingRoleDeliveries: (actor, input) => run(db, reviewDomain.listPendingRoleDeliveries(actor, input)),
  stopRoleDelivery: (actor, input) => run(db, reviewDomain.stopRoleDelivery(actor, input)),
  markRoleDelivered: (actor, input) => run(db, reviewDomain.markRoleDelivered(actor, input)),
  recordRoleDeliveryFailure: (actor, input) => run(db, reviewDomain.recordRoleDeliveryFailure(actor, input)),
  decideTrial: (actor, input) => run(db, reviewDomain.decideTrial(actor, input)),
} satisfies Partial<ReviewCommandsData>);

const now = "2026-09-18T12:00:00.000Z";

const rowRecordSchema = looseObject;

function readColumn<A>(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  sql: string,
  column: string,
  value: Schema.Codec<A, A>,
): A {
  const row = requireRow(database, sql, [], rowRecordSchema);

  return Schema.decodeUnknownSync(value)(row[column]);
}

function seed(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('gm', 'Guild Master', 'gm', '[]', '${now}'),
      ('recruiter', 'Recruiter', 'officer', '["recruitment"]', '${now}'),
      ('officer', 'Officer', 'officer', '[]', '${now}'),
      ('trial', 'Trial Member', 'trial', '[]', '${now}'),
      ('left', 'Left Officer', 'officer', '["recruitment"]', '${now}');
    UPDATE members SET left_at = '${now}' WHERE id = 'left';
    INSERT INTO raids (starts_at, ends_at, instance, size, status) VALUES
      ('2026-09-20T01:00:00.000Z', '2026-09-20T03:00:00.000Z', 'Hyjal Summit', 20, 'done');
  `);
}

function reviewFixture(t: TestContext) {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seed(database);

  return { database, d1, data: createReviewCommandsData(d1) };
}

test("trial review rejects self-review and creates one officer-scoped review", async t => {
  const { database, data } = reviewFixture(t);

  assert.deepEqual(await data.openTrialReview({ member_id: "trial" }, { targetId: "trial", now }), { outcome: "self" });
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");
  const again = await data.openTrialReview({ member_id: "officer" }, { targetId: "trial", now });
  assert.equal(again.outcome, "already_open");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM trial_reviews WHERE member_id = 'trial'", "count", Schema.Finite), 1);
});

test("trial review evidence counts official raid attendance only", async t => {
  const { database, data } = reviewFixture(t);
  database.exec(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (50, '2026-09-21T01:00:00.000Z', '2026-09-21T03:00:00.000Z', 'Hyjal Summit', 20, 1, 'done');
    INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES
      (1, 'trial', 'present', 120, 'officer', '${now}'),
      (50, 'trial', 'present', 120, 'officer', '${now}');
  `);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  assert.equal(opened.outcome, "opened");
  assert.deepEqual(opened.review.evidence.attendance, { present: 1 });
  assert.equal(opened.review.evidence.raids, 1);
});

test("trial actions keep the officer, purpose, decision and original 30-minute expiry on replay", async t => {
  const { data } = reviewFixture(t);
  const recruiter = { member_id: "recruiter" };
  const officer = { member_id: "officer" };
  const opened = await data.openTrialReview(recruiter, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");
  const reviewId = opened.review.id;
  const score = { reviewId, reference: "shared-score", now };
  const decision = { reviewId, reference: "shared-decision", decision: "extend" as const, now };
  const created = { outcome: "created", reviewId, targetId: "trial" };

  assert.deepEqual(await data.createTrialScoreAction(officer, score), created);
  assert.equal((await data.createTrialDecisionAction(officer, decision)).outcome, "not_authorized");
  assert.deepEqual(await data.createTrialDecisionAction(recruiter, decision), created);
  assert.equal((await data.createTrialScoreAction(recruiter, score)).outcome, "replay");
  assert.equal((await data.createTrialScoreAction(recruiter, decision)).outcome, "replay");
  assert.equal((await data.createTrialDecisionAction(recruiter, { ...decision, decision: "decline" })).outcome, "replay");
  assert.equal(await data.getTrialDecisionAction(officer, decision), null);
  assert.equal(await data.getTrialScoreAction(recruiter, decision), null);
  const before = "2026-09-18T12:29:59.999Z";
  const expired = "2026-09-18T12:30:00.000Z";
  assert.deepEqual(await data.createTrialScoreAction(officer, { ...score, now: before }), created);
  assert.deepEqual(await data.createTrialDecisionAction(recruiter, { ...decision, now: before }), created);
  assert.equal((await data.createTrialScoreAction(officer, { ...score, now: expired })).outcome, "expired");
  assert.equal((await data.createTrialDecisionAction(recruiter, { ...decision, now: expired })).outcome, "expired");
  assert.equal(await data.getTrialScoreAction(officer, { ...score, now: expired }), null);
  assert.equal(await data.getTrialDecisionAction(recruiter, { ...decision, now: expired }), null);
});

test("score range, replay, per-officer upsert, and decision authority are enforced", async t => {
  const { database, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");

  const action = await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "score-ref-1", now });
  assert.equal(action.outcome, "created");
  assert.equal(await data.saveTrialScore({ member_id: "recruiter" }, {
    reviewId: opened.review.id, reference: "score-ref-1", preparation: 4, execution: 3, communication: 2, reliability: 4, rationale: "Clear evidence.", now,
  }), "saved");
  assert.equal(await data.saveTrialScore({ member_id: "recruiter" }, {
    reviewId: opened.review.id, reference: "score-ref-1", preparation: 5, execution: 3, communication: 2, reliability: 4, rationale: "Invalid.", now,
  }).catch(error => error instanceof RangeError ? "range" : "other"), "range");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM trial_review_scores WHERE trial_review_id = 1 AND officer_id = 'recruiter'", "count", Schema.Finite), 1);

  const gmAction = await data.createTrialDecisionAction({ member_id: "gm" }, { reviewId: opened.review.id, reference: "decision-ref-1", decision: "extend", now });
  assert.equal(gmAction.outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "gm" }, { reviewId: opened.review.id, reference: "decision-ref-1", decision: "extend", now }), "needs_review");
  assert.equal(await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "decision-ref-2", decision: "raider", now }).then(result => result.outcome), "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "decision-ref-2", decision: "raider", now }), "decided");
  assert.equal(readColumn(database, "SELECT rank FROM members WHERE id = 'trial'", "rank", Schema.String), "raider");
});

async function scoreBy(data: ReturnType<typeof createReviewCommandsData>, officerId: string, reviewId: number, reference: string): Promise<void> {
  assert.equal((await data.createTrialScoreAction({ member_id: officerId }, { reviewId, reference, now })).outcome, "created");
  assert.equal(await data.saveTrialScore({ member_id: officerId }, {
    reviewId, reference, preparation: 3, execution: 3, communication: 3, reliability: 3, rationale: "Recorded.", now,
  }), "saved");
}

test("a decision is one-shot, refuses a target who left, and writes all of its parts or none", async t => {
  const { database, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");

  await scoreBy(data, "recruiter", opened.review.id, "score-one");

  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "stale-ref", decision: "raider", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, {
    reviewId: opened.review.id, reference: "stale-ref", decision: "raider", now: "2026-09-18T12:31:00.000Z",
  }), "not_found");

  database.prepare("UPDATE members SET left_at = ? WHERE id = 'trial'").run(now);
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "gone-ref", decision: "raider", now })).outcome, "not_found");

  database.prepare("UPDATE review_command_actions SET consumed_at = NULL WHERE reference = 'stale-ref'").run();
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, {
    reviewId: opened.review.id, reference: "stale-ref", decision: "raider", now,
  }), "not_trial");
  assert.equal(readColumn(database, "SELECT rank FROM members WHERE id = 'trial'", "rank", Schema.String), "trial");
  assert.equal(readColumn(database, "SELECT status FROM trial_reviews WHERE id = 1", "status", Schema.String), "open");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM review_role_deliveries", "count", Schema.Finite), 0);
  assert.equal(readColumn(database, "SELECT consumed_at FROM review_command_actions WHERE reference = 'stale-ref'", "consumed_at", Schema.Null), null);

  database.prepare("UPDATE members SET left_at = NULL WHERE id = 'trial'").run();
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "live-ref", decision: "raider", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "live-ref", decision: "raider", now }), "decided");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "live-ref", decision: "raider", now }), "already_decided");
  assert.equal(readColumn(database, "SELECT rank FROM members WHERE id = 'trial'", "rank", Schema.String), "raider");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM review_role_deliveries WHERE state = 'pending'", "count", Schema.Finite), 1);
});

test("owed role changes are listed, back off after repeated failure, remain findable, and complete once", async t => {
  const { database, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");

  await scoreBy(data, "recruiter", opened.review.id, "score-two");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "role-ref", decision: "raider", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "role-ref", decision: "raider", now }), "decided");

  const system = { member_id: "review-automation" };
  const pending = await data.listPendingRoleDeliveries(system, { limit: 10, now });

  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.member_id, "trial");
  assert.equal(pending[0]?.decision, "raider");

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await data.recordRoleDeliveryFailure(system, { reviewId: opened.review.id, memberId: "trial", reason: "Error", now });
  }

  assert.equal(readColumn(database, "SELECT state FROM review_role_deliveries", "state", Schema.String), "failed");
  assert.deepEqual(await data.listPendingRoleDeliveries(system, { limit: 10, now }), []);
  assert.deepEqual(await data.listPendingRoleDeliveries(system, { limit: 10, now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES - 1) }), []);

  const dueAgain = await data.listPendingRoleDeliveries(system, { limit: 10, now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES) });
  assert.equal(dueAgain.length, 1);
  assert.equal(dueAgain[0]?.member_id, "trial");

  assert.equal(await data.markRoleDelivered(system, { reviewId: opened.review.id, memberId: "trial", now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES) }), true);
  assert.equal(await data.markRoleDelivered(system, { reviewId: opened.review.id, memberId: "trial", now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES) }), false);
  assert.deepEqual(await data.listPendingRoleDeliveries(system, { limit: 10, now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES * 2) }), []);
});

test("an officer who loses the recruitment duty cannot use a control they already hold", async t => {
  const { database, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");

  await scoreBy(data, "recruiter", opened.review.id, "score-three");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "revoked-ref", decision: "raider", now })).outcome, "created");

  database.prepare("UPDATE members SET duties = '[]' WHERE id = 'recruiter'").run();

  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "revoked-ref", decision: "raider", now }), "not_authorized");
  assert.equal(readColumn(database, "SELECT rank FROM members WHERE id = 'trial'", "rank", Schema.String), "trial");
  assert.equal(readColumn(database, "SELECT status FROM trial_reviews WHERE id = 1", "status", Schema.String), "open");
});

test("the trial member is told the outcome once by direct message, with the application thread as the fallback", async t => {
  const { database, d1, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");
  const sent: string[] = [];

  const env = makeDecisionEnv(d1, async id => { sent.push(id); });

  const payloadOf = (id: string): { readonly recipient_id: string; readonly fallback_channel_id?: string | undefined; readonly message: { readonly content: string; readonly allowed_mentions: { readonly users: readonly string[] } } } => Schema.decodeUnknownSync(Schema.Struct({
    recipient_id: Schema.String,
    fallback_channel_id: Schema.optional(Schema.String),
    message: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ users: Schema.Array(Schema.String) }) }),
  }))(JSON.parse(readColumn(database, `SELECT payload FROM jobs WHERE id = '${id}'`, "payload", Schema.String)));

  await run(env, queueTrialOutcome(env, opened.review, "extend", now));
  const extendId = `raid-command:trial-outcome:${opened.review.id}:extend:${opened.review.extensionNights}`;

  assert.equal(payloadOf(extendId).recipient_id, "trial");
  assert.match(payloadOf(extendId).message.content, /extending your trial by 2 raid nights/u);
  assert.equal(payloadOf(extendId).fallback_channel_id, undefined);

  database.prepare("INSERT INTO applications (discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id) VALUES ('trial', 'trial', '{}', 'f', 'fallback', 'v', 'accepted', ?, '700000000000000009')").run(now);
  await run(env, queueTrialOutcome(env, opened.review, "raider", now));
  await run(env, queueTrialOutcome(env, opened.review, "raider", now));
  const raiderId = `raid-command:trial-outcome:${opened.review.id}:raider:${opened.review.extensionNights}`;

  assert.equal(payloadOf(raiderId).recipient_id, "trial");
  assert.equal(payloadOf(raiderId).fallback_channel_id, "700000000000000009");
  assert.match(payloadOf(raiderId).message.content, /^<@trial> Your trial is done and you're now a Raider/u);
  assert.deepEqual(payloadOf(raiderId).message.allowed_mentions.users, ["trial"]);
  assert.deepEqual(sent, [extendId, raiderId], "each outcome is queued once");
});

for (const scenario of ["missing officer", "large staff", "owners", "expiry", "evidence", "replacement", "empty", "legacy", "stale extend", "stale decline", "wrong decision", "current controls"]) {
  test(`trial decision controls handle ${scenario}`, async t => {
    const { database, d1, data } = reviewFixture(t);

    if (scenario === "large staff") {
      for (let index = 0; index < 8; index += 1) database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'officer', '[]', ?)").run(String(index), `Officer ${index}`, now);
    }

    if (scenario === "empty") database.exec("UPDATE members SET rank = 'officer', duties = '[]' WHERE id IN ('gm', 'recruiter')");
    const officer = { member_id: "recruiter" };
    const opened = await data.openTrialReview(officer, { targetId: "trial", now });
    assert.equal(opened.outcome, "opened");
    const env = { ...makeDecisionEnv(d1, async () => {}), DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002" };
    const messages: unknown[] = [];
    const added: string[] = [];

    const transport: typeof fetch = async (url, init) => {
      if (init?.method === "PUT") {
        if (scenario === "missing officer" && String(url).endsWith("/officer")) return Response.json({}, { status: 404 });
        added.push(String(url));

        return new Response(null, { status: 204 });
      }

      if (init?.method === "GET") return Response.json(messages);

      if (String(url).endsWith("/messages")) messages.unshift({ id: String(messages.length + 1), ...JSON.parse(String(init?.body)) });

      return Response.json({ id: REVIEW_THREAD });
    };

    const score = async (minutes: number) => {
      const at = plusMinutes(now, minutes);
      const reference = `score-ref-${minutes}`;
      await data.createTrialScoreAction(officer, { reviewId: opened.review.id, reference, now: at });

      const input: CommandComponentInput = {
        id: "400000000000000009", type: 5, actorId: officer.member_id, token: "test", channelId: null,
        customId: await signCommandId("review", "score", reference, env.FORM_SECRET),
        values: new Map([["preparation", "4"], ["execution", "3"], ["communication", "4"], ["reliability", "4"], ["rationale", "Ready."]]),
        selectedValues: [], messageId: null,
      };

      const reply = await runPrepared(env, prepareReviewComponent(input, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: at }));
      assert.match(await reply?.text() ?? "", /saved in the private officer review/u);
    };

    await score(0);
    assert.ok(added.some(url => url.endsWith("/recruiter")));
    const controls = () => messages.filter(message => JSON.stringify(message).includes("review:decide:"));
    assert.equal(controls().length, scenario === "empty" ? 0 : 1);

    if (scenario === "replacement" || scenario === "empty" || scenario === "legacy") {
      if (scenario === "replacement") {
        database.exec(`UPDATE members SET duties = '[]' WHERE id = 'recruiter'; UPDATE members SET duties = '["recruitment"]' WHERE id = 'officer'`);
      }

      if (scenario === "legacy") {
        const legacy = await signCommandId("review", "decide-raider", "old", env.FORM_SECRET);
        messages.splice(messages.indexOf(controls()[0]), 1, { id: "old", components: [{ components: [{ custom_id: legacy }] }] });
      }

      officer.member_id = "officer";
      await score(10);
      assert.equal(messages.filter(message => JSON.stringify(message).includes("Trial review —")).length, 1);
      assert.equal(controls().length, Match.value(scenario).pipe(
        Match.when("empty", () => 0),
        Match.when("replacement", () => 2),
        Match.orElse(() => 1),
      ));

      if (scenario === "replacement") assert.match(JSON.stringify(controls()[0]), /Officer/u);
    }

    if (scenario === "owners") {
      assert.match(JSON.stringify(controls()), /Guild Master/u);
      assert.match(JSON.stringify(controls()), /Recruiter/u);
    }

    if (scenario === "evidence") assert.doesNotMatch(JSON.stringify(messages), /Notes: 0/u);

    if (scenario === "expiry") {
      await score(10);
      assert.equal(controls().length, 1);
      await score(60);
      assert.equal(controls().length, 2);
    }

    if (scenario === "stale extend" || scenario === "stale decline" || scenario === "wrong decision" || scenario === "current controls") {
      if (scenario === "stale extend") {
        const updated = database.prepare("UPDATE review_command_actions SET expires_at = ? WHERE actor_id = 'gm' AND kind = 'trial-decision' AND decision = 'extend'").run(plusMinutes(now, 5));
        assert.equal(updated.changes, 1);
      }

      if (scenario === "stale decline") {
        const updated = database.prepare("UPDATE review_command_actions SET expires_at = ? WHERE actor_id = 'recruiter' AND kind = 'trial-decision' AND decision = 'decline'").run(plusMinutes(now, 5));
        assert.equal(updated.changes, 1);
      }

      if (scenario === "wrong decision") {
        const updated = database.prepare("UPDATE review_command_actions SET decision = 'decline' WHERE actor_id = 'gm' AND kind = 'trial-decision' AND decision = 'extend'").run();
        assert.equal(updated.changes, 1);
      }

      await score(10);
      const expected = scenario === "current controls" ? 1 : 2;
      assert.equal(controls().length, expected);
      await score(20);
      assert.equal(controls().length, expected);
    }
  });
}

test("a first trial score opens the private thread, adds the staff, then posts the context, the controls and the score", async t => {
  const { d1, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");
  await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: "score-reference-1", now });

  const env = { ...makeDecisionEnv(d1, async () => {}), DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002" };

  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init, "buttons"));

    if (init?.method === "PUT") return new Response(null, { status: 204 });

    return init?.method === "GET" ? Response.json([]) : Response.json({ id: "500000000000000001" });
  };

  const input: CommandComponentInput = {
    id: "400000000000000009", type: 5, actorId: "recruiter", token: "interaction-token", channelId: null,
    customId: await signCommandId("review", "score", "score-reference-1", env.FORM_SECRET),
    values: new Map([["preparation", "4"], ["execution", "3"], ["communication", "4"], ["reliability", "4"], ["rationale", "Steady and ready."]]),
    selectedValues: [], messageId: null,
  };

  const reply = await runPrepared(env, prepareReviewComponent(input, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now }));

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply?.json()).data.content, /saved in the private officer review/u);
  const post = "POST /api/v10/channels/500000000000000001/messages Bot test-token application/json";

  const listMessages = "GET /api/v10/channels/500000000000000001/messages?limit=25 Bot test-token null";

  assert.deepEqual(calls.map(call => call.startsWith(post) ? post : call), [
    'POST /api/v10/channels/300000000000000002/threads Bot test-token application/json {"name":"Trial review · Trial Member","type":12,"auto_archive_duration":10080,"invitable":false}',
    ...["gm", "officer", "recruiter"].map(staff => `PUT /api/v10/channels/500000000000000001/thread-members/${staff} Bot test-token null`),
    listMessages,
    post, post, listMessages, post,
  ]);
  assert.ok(calls.filter(call => call.startsWith(post)).every(call => call.endsWith('"allowed_mentions":{"parse":[]}}')), "the context, the controls and the score ping nobody");
});

const BOT_ID = "100000000000000001";

const REVIEW_THREAD = "500000000000000001";

const RAIDER_ROLE = "300000000000000009";

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

function stripMarker(content: string): string {
  return content.replace(/ \u2060[\u200B\u200C]{64}$/u, "");
}

function makeDecisionEnv(
  d1: WithDb<ReviewCommandEnv>["DB"],
  send: (id: string) => Promise<void>,
): WithDb<ReviewCommandEnv> {
  return {
    DB: d1,
    FORM_SECRET: "test-form-secret-at-least-32-chars",
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_TRIAL_ROLE_ID: "300000000000000001",
    DISCORD_RAIDER_ROLE_ID: RAIDER_ROLE,
    JOBS: { send: input => send(input.id) },
  };
}

interface StoredThreadMessage {
  readonly id: string;
  readonly content: string;
  readonly author: { readonly id: string };
  readonly allowed_mentions: { readonly parse?: readonly string[] | undefined };
}

function makeFakeDiscord(options: { postRefusals?: number; losePostResponse?: number; failRolePuts?: boolean } = {}) {
  const messages = new Map<string, StoredThreadMessage[]>();
  const roleCalls: string[] = [];

  const state = {
    nextId: 1,
    reads: 0,
    creates: 0,
    postRefusals: options.postRefusals ?? 0,
    losePostResponse: options.losePostResponse ?? 0,
    failRolePuts: options.failRolePuts ?? false,
  };

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    const roleMatch = /^\/guilds\/[^/]+\/members\/([^/]+)\/roles\/([^/]+)$/u.exec(path);

    if (roleMatch !== null) {
      roleCalls.push(`${method} ${roleMatch[1]}:${roleMatch[2]}`);

      if (method === "PUT" && state.failRolePuts) return new Response("{}", { status: 500 });

      return new Response(null, { status: 204 });
    }

    const messageMatch = /^\/channels\/([^/]+)\/messages$/u.exec(path);

    if (messageMatch === null) return new Response("{}", { status: 404 });
    const channelId = messageMatch[1] ?? "";

    if (method === "GET") {
      state.reads += 1;
      const list = messages.get(channelId) ?? [];
      const limit = Number(url.searchParams.get("limit") ?? "25");
      const after = url.searchParams.get("after");

      if (after !== null && /^\d+$/u.test(after)) {
        const floor = BigInt(after);

        return Response.json(list.filter(item => BigInt(item.id) > floor).slice(0, limit).reverse());
      }

      return Response.json(list.slice().reverse().slice(0, limit));
    }

    if (method === "POST") {
      state.creates += 1;

      if (state.postRefusals > 0) {
        state.postRefusals -= 1;

        return new Response("{}", { status: 403 });
      }

      const body = Schema.decodeUnknownSync(Schema.Struct({
        content: Schema.String,
        allowed_mentions: Schema.Struct({ parse: Schema.optional(Schema.Array(Schema.String)) }).pipe(Schema.withDecodingDefault(Effect.sync(() => ({})))),
      }))(JSON.parse(String(init?.body)));

      const saved: StoredThreadMessage = {
        id: `600000000000000${String(state.nextId++).padStart(3, "0")}`,
        content: body.content,
        author: { id: BOT_ID },
        allowed_mentions: body.allowed_mentions,
      };

      messages.set(channelId, [...messages.get(channelId) ?? [], saved]);

      if (state.losePostResponse > 0) {
        state.losePostResponse -= 1;
        throw new Error("connection lost");
      }

      return Response.json({ id: saved.id, channel_id: channelId, content: saved.content, author: saved.author });
    }

    return new Response("{}", { status: 405 });
  };

  return { transport, messages, roleCalls, state };
}

async function prepareDecidableReview(
  data: ReturnType<typeof createReviewCommandsData>,
  reference: string,
  decision: "raider" | "extend" | "decline",
  threadId: string | null = REVIEW_THREAD,
): Promise<number> {
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });

  if (opened.outcome !== "opened") throw new Error("review did not open");

  if (threadId !== null) {
    assert.equal(await data.setTrialThread({ member_id: "recruiter" }, { reviewId: opened.review.id, threadId, now }), true);
  }

  await scoreBy(data, "recruiter", opened.review.id, `score-${reference}`);
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference, decision, now })).outcome, "created");

  return opened.review.id;
}

async function decideComponentInput(reference: string, env: ReviewCommandEnv): Promise<CommandComponentInput> {
  return {
    id: "400000000000000010",
    type: 3,
    actorId: "recruiter",
    token: "interaction-token",
    channelId: REVIEW_THREAD,
    customId: await signCommandId("review", "decide", reference, env.FORM_SECRET),
    values: new Map(),
    selectedValues: [],
    messageId: "500000000000000002",
  };
}

async function pressDecision(env: WithDb<ReviewCommandEnv>, fake: ReturnType<typeof makeFakeDiscord>, reference: string) {
  const pending: Promise<unknown>[] = [];

  return withTestStores(env, async stores => {
    const out = await runWithStores(stores, await prepareReviewComponent(
      await decideComponentInput(reference, env),
      { env, context: { waitUntil(task) { pending.push(Promise.resolve(task)); } }, transport: withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), now },
    ));

    await Promise.all(pending);

    return out;
  });
}

test("maintenance delivers the decision notice and member outcome when the process stops right after decideTrial", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "drop-ref-1", "raider");
  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord();

  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "drop-ref-1", decision: "raider", now }), "decided");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "drop-ref-1", decision: "raider", now }), "already_decided");
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 0);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM jobs WHERE kind = 'raid_command_post'", "count", Schema.Finite), 0);

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  const posted = fake.messages.get(REVIEW_THREAD) ?? [];
  assert.equal(posted.length, 1, "maintenance posted the missing decision notice");
  assert.equal(stripMarker(posted[0]?.content ?? ""), "Decision recorded for Trial Member: Raider.");
  assert.deepEqual(posted[0]?.allowed_mentions, { parse: [] });
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:raider:0`], "maintenance queued the missing outcome job");
  assert.deepEqual(fake.roleCalls, [`PUT trial:${RAIDER_ROLE}`, "DELETE trial:300000000000000001"]);
});

test("maintenance retries a refused decision notice and a failed outcome enqueue once", async t => {
  const { d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "retry-ref-1", "raider");
  const sent: string[] = [];
  let failQueue = true;

  const env = makeDecisionEnv(d1, async id => {
    if (failQueue) {
      failQueue = false;
      throw new Error("queue unavailable");
    }

    sent.push(id);
  });

  const fake = makeFakeDiscord({ postRefusals: 1 });
  await pressDecision(env, fake, "retry-ref-1");

  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 0, "refused notice was not saved on Discord");
  assert.deepEqual(sent, [], "failed queue send did not deliver");

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  const posted = fake.messages.get(REVIEW_THREAD) ?? [];
  assert.equal(posted.length, 1, "maintenance posted the refused notice once");
  assert.equal(stripMarker(posted[0]?.content ?? ""), "Decision recorded for Trial Member: Raider.");
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:raider:0`], "maintenance re-sent the outcome job once");
});

test("a lost response after Discord accepts a decision notice records an attempt and recovers without a second post", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "lost-ref-1", "extend");
  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord({ losePostResponse: 1 });
  await pressDecision(env, fake, "lost-ref-1");

  assert.equal(fake.state.creates, 1, "fast path attempted the notice post once");
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 1, "Discord accepted the first notice before the response dropped");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM post_once_attempts", "count", Schema.Finite), 1, "uncertain send left an open postOnce attempt");

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.equal(fake.state.creates, 1, "recovery did not send a second notice");
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 1);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM post_once_attempts", "count", Schema.Finite), 0, "recovery cleared the open postOnce attempt");
  assert.equal(readColumn(database, `SELECT decision_notice_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_state", Schema.String), "done");
  assert.equal(
    readColumn(database, `SELECT decision_notice_ref FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_ref", Schema.String),
    `${REVIEW_THREAD}:600000000000000001`,
  );
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:extend:2`]);
});

test("a failed role delivery logs to bot-log, backs off after the attempt limit, and completes when due", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "role-backoff-1", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "role-backoff-1", decision: "raider", now }), "decided");

  const env = makeDecisionEnv(d1, async () => {});
  const fake = makeFakeDiscord({ failRolePuts: true });

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await run(env, runReviewCommandMaintenance(env, plusMinutes(now, attempt * 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  }

  assert.equal(readColumn(database, "SELECT state FROM review_role_deliveries WHERE trial_review_id = 1", "state", Schema.String), "failed");
  assert.equal(readColumn(database, "SELECT attempts FROM review_role_deliveries WHERE trial_review_id = 1", "attempts", Schema.Finite), ROLE_DELIVERY_ATTEMPT_LIMIT);

  fake.state.failRolePuts = false;
  const callsBeforeBackoff = fake.roleCalls.length;

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 25), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.roleCalls.length, callsBeforeBackoff, "delivery stayed in backoff before 60 minutes elapsed");
  assert.equal(readColumn(database, "SELECT state FROM review_role_deliveries WHERE trial_review_id = 1", "state", Schema.String), "failed");

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 80), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(readColumn(database, "SELECT state FROM review_role_deliveries WHERE trial_review_id = 1", "state", Schema.String), "done", "maintenance retried the failed delivery after backoff");
  assert.equal(
    readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-role-failed:${reviewId}:trial'`, "count", Schema.Finite),
    1,
    "reaching the attempt limit recorded an officer bot-log alert",
  );

  const callsAfterRecovery = fake.roleCalls.length;
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 145), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.roleCalls.length, callsAfterRecovery, "completed delivery is not sent again");
});

test("handleReviewComponent delivers notice, outcome and role on the fast path and saves receipts", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "fast-ref-1", "raider");
  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord();
  const reply = await pressDecision(env, fake, "fast-ref-1");

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply?.json()).data.content, "Decision saved: Raider.");
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 1);
  assert.equal(readColumn(database, `SELECT decision_notice_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_state", Schema.String), "done");
  assert.equal(readColumn(database, `SELECT decision_outcome_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_outcome_state", Schema.String), "done");
  assert.equal(readColumn(database, `SELECT state FROM jobs WHERE id = 'raid-command:trial-outcome:${reviewId}:raider:0'`, "state", Schema.String), "enqueued");
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:raider:0`]);
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${reviewId}`, "state", Schema.String), "done");

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.state.creates, 1);
  assert.equal(sent.length, 1);
});

test("decision with no thread skips notice tracking and still delivers the outcome", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "nothread-1", "decline", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "nothread-1", decision: "decline", now }), "decided");

  assert.equal(readColumn(database, `SELECT decision_notice_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_state", Schema.Null), null);
  assert.equal(readColumn(database, `SELECT decision_outcome_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_outcome_state", Schema.String), "pending");

  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.state.creates, 0);
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:decline:0`]);
  assert.equal(readColumn(database, `SELECT decision_outcome_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_outcome_state", Schema.String), "done");
});

test("maintenance ignores pre-migration decided rows, finishes saved notice receipts, and recovers pre-migration failed roles", async t => {
  const { database, d1 } = reviewFixture(t);
  database.exec(`
    UPDATE members SET rank = 'raider' WHERE id = 'trial';
    INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, thread_id, decision_action_reference, decided_by, decided_at, decision_notice_state, decision_outcome_state, created_at, updated_at)
    VALUES (10, 'trial', 'decided', 'raider', 0, '${REVIEW_THREAD}', 'legacy-ref', 'recruiter', '${now}', 'done', 'done', '${now}', '${now}');
    INSERT INTO review_role_deliveries (trial_review_id, member_id, decision, state, attempts, last_error, next_attempt_at, updated_at)
    VALUES (10, 'trial', 'raider', 'failed', 5, 'Error', NULL, '${now}');
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('trial-2', 'Trial Two', 'raider', '[]', '${now}');
    INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, thread_id, decision_action_reference, decided_by, decided_at, decision_notice_state, decision_notice_ref, decision_outcome_state, created_at, updated_at)
    VALUES (11, 'trial-2', 'decided', 'decline', 0, '${REVIEW_THREAD}', 'receipt-ref', 'recruiter', '${now}', 'pending', '${REVIEW_THREAD}:600000000000000099', 'done', '${now}', '${now}');
  `);

  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.equal(fake.state.creates, 0, "neither legacy decision nor already-receipted notice posted to Discord");
  assert.deepEqual(sent, [], "legacy decision did not queue a duplicate outcome");
  assert.equal(readColumn(database, "SELECT state FROM review_role_deliveries WHERE trial_review_id = 10", "state", Schema.String), "done");
  assert.equal(readColumn(database, "SELECT decision_notice_state FROM trial_reviews WHERE id = 11", "decision_notice_state", Schema.String), "done");
});

test("pending role deliveries are listed before due failed deliveries", async t => {
  const { database, data } = reviewFixture(t);
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('trial-2', 'Trial Two', 'raider', '[]', '${now}');
    INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, decided_by, decided_at, created_at, updated_at) VALUES
      (1, 'trial', 'decided', 'raider', 0, 'recruiter', '${now}', '${now}', '${now}'),
      (2, 'trial-2', 'decided', 'raider', 0, 'recruiter', '${plusMinutes(now, 10)}', '${plusMinutes(now, 10)}', '${plusMinutes(now, 10)}');
    INSERT INTO review_role_deliveries (trial_review_id, member_id, decision, state, attempts, next_attempt_at, updated_at) VALUES
      (1, 'trial', 'raider', 'failed', 5, '${now}', '${now}'),
      (2, 'trial-2', 'raider', 'pending', 0, NULL, '${plusMinutes(now, 10)}');
  `);

  const due = await data.listPendingRoleDeliveries({ member_id: "review-automation" }, { limit: 1, now: plusMinutes(now, 60) });
  assert.equal(due.length, 1);
  assert.equal(due[0]?.trial_review_id, 2);
});

test("a decision notice that keeps being refused alerts bot-log, backs off, and still queues the outcome", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "notice-fail-1", "extend");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "notice-fail-1", decision: "extend", now }), "decided");

  const sent: string[] = [];
  const env = makeDecisionEnv(d1, async id => { sent.push(id); });
  const fake = makeFakeDiscord({ postRefusals: ROLE_DELIVERY_ATTEMPT_LIMIT });

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await run(env, runReviewCommandMaintenance(env, plusMinutes(now, attempt * 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  }

  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:extend:2`], "failing notice did not block outcome delivery");
  assert.equal(
    readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-notice-failed:${reviewId}'`, "count", Schema.Finite),
    1,
    "reaching the notice attempt limit recorded one bot-log alert",
  );

  const createsAtLimit = fake.state.creates;
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 25), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.state.creates, createsAtLimit, "notice stayed in backoff before 60 minutes elapsed");

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 80), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 1);
  assert.equal(readColumn(database, `SELECT decision_notice_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_state", Schema.String), "done");
});

test("maintenance delivers notice and outcome for decisions written by the 4711e306 Worker after migration 180", async t => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec("PRAGMA foreign_keys = ON");
  const directory = new URL("../../../packages/core/migrations/", import.meta.url);

  for (const file of readdirSync(directory).filter(name => name.endsWith(".sql") && name < "180").sort()) {
    database.exec(readFileSync(new URL(file, directory), "utf8"));
  }

  seed(database);
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('trial-pre-decided', 'Pre Decided', 'raider', '[]', '${now}'),
      ('trial-pre-open', 'Pre Open', 'trial', '[]', '${now}'),
      ('trial-post-thread', 'Post Thread', 'member', '[]', '${now}'),
      ('trial-post-nothread', 'Post NoThread', 'raider', '[]', '${now}');
    INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, thread_id, decision_action_reference, decided_by, decided_at, created_at, updated_at)
      VALUES (1, 'trial-pre-decided', 'decided', 'raider', 0, '500000000000000011', 'pre-ref', 'recruiter', '${now}', '${now}', '${now}');
    INSERT INTO trial_reviews (id, member_id, status, extension_nights, thread_id, created_at, updated_at)
      VALUES (2, 'trial-pre-open', 'open', 0, '500000000000000012', '${now}', '${now}');
  `);

  database.exec(readFileSync(new URL("180_trial_review_delivery.sql", directory), "utf8"));

  const before = readColumn(database, "SELECT total_changes() AS count", "count", Schema.Finite);
  database.prepare(`
    UPDATE trial_reviews
    SET status = 'decided', decision = 'raider', decided_by = 'recruiter', decided_at = ?,
        decision_action_reference = 'rollout-ref', extension_nights = 0, updated_at = ?
    WHERE id = 2 AND status = 'open' AND member_id = 'trial-pre-open'
  `).run(now, now);
  const after = readColumn(database, "SELECT total_changes() AS count", "count", Schema.Finite);
  assert.equal(after - before, 1, "4711e306 UPDATE must report exactly one change so decideTrial returns decided");

  database.exec(`
    INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, thread_id, decision_action_reference, decided_by, decided_at, created_at, updated_at) VALUES
      (3, 'trial-post-thread', 'decided', 'decline', 0, '500000000000000013', 'post-ref-1', 'recruiter', '${now}', '${now}', '${now}'),
      (4, 'trial-post-nothread', 'decided', 'raider', 0, NULL, 'post-ref-2', 'recruiter', '${now}', '${now}', '${now}');
  `);

  for (const file of readdirSync(directory).filter(name => name.endsWith(".sql") && name > "180_trial_review_delivery.sql").sort()) {
    database.exec(readFileSync(new URL(file, directory), "utf8"));
  }

  const sent: string[] = [];
  const env = makeDecisionEnv(new SqliteD1(database), async id => { sent.push(id); });
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.equal(fake.messages.get("500000000000000011")?.length ?? 0, 0, "pre-migration decided row was not posted again");
  assert.equal(fake.messages.get("500000000000000012")?.length ?? 0, 1, "pre-migration open row decided by old Worker posted once");
  assert.equal(fake.messages.get("500000000000000013")?.length ?? 0, 1, "post-migration row inserted by old Worker posted once");
  assert.equal(fake.state.creates, 2, "no-thread row did not post to Discord");
  assert.deepEqual(sent.sort(), [
    "raid-command:trial-outcome:2:raider:0",
    "raid-command:trial-outcome:3:decline:0",
    "raid-command:trial-outcome:4:raider:0",
  ]);
  assert.equal(readColumn(database, "SELECT decision_notice_state FROM trial_reviews WHERE id = 4", "decision_notice_state", Schema.String), "done");
});

test("role delivery stops without calling Discord when rank, membership, or latest decision changed", async t => {
  const { database, d1, data } = reviewFixture(t);
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('trial-2', 'Trial Two', 'trial', '[]', '${now}'),
      ('trial-3', 'Trial Three', 'trial', '[]', '${now}');
  `);

  const reviewRank = await prepareDecidableReview(data, "rank-change-ref", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: reviewRank, reference: "rank-change-ref", decision: "raider", now }), "decided");

  const openedLeft = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial-2", now });
  assert.equal(openedLeft.outcome, "opened");
  await scoreBy(data, "recruiter", openedLeft.review.id, "score-left");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: openedLeft.review.id, reference: "left-dec-ref", decision: "decline", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: openedLeft.review.id, reference: "left-dec-ref", decision: "decline", now }), "decided");

  const openedOld = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial-3", now });
  assert.equal(openedOld.outcome, "opened");
  await scoreBy(data, "recruiter", openedOld.review.id, "score-old");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: openedOld.review.id, reference: "old-dec-ref", decision: "decline", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: openedOld.review.id, reference: "old-dec-ref", decision: "decline", now }), "decided");

  const system = { member_id: "review-automation" };

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await data.recordRoleDeliveryFailure(system, { reviewId: reviewRank, memberId: "trial", reason: "Error", now });
    await data.recordRoleDeliveryFailure(system, { reviewId: openedLeft.review.id, memberId: "trial-2", reason: "Error", now });
    await data.recordRoleDeliveryFailure(system, { reviewId: openedOld.review.id, memberId: "trial-3", reason: "Error", now });
  }

  database.prepare("UPDATE members SET rank = 'member' WHERE id = 'trial'").run();
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'trial-2'").run(plusMinutes(now, 10));
  database.prepare("UPDATE members SET rank = 'trial' WHERE id = 'trial-3'").run();
  const openedNew = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial-3", now: plusMinutes(now, 15) });
  assert.equal(openedNew.outcome, "opened");
  await scoreBy(data, "recruiter", openedNew.review.id, "score-new");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: openedNew.review.id, reference: "new-dec-ref", decision: "decline", now: plusMinutes(now, 15) })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: openedNew.review.id, reference: "new-dec-ref", decision: "decline", now: plusMinutes(now, 15) }), "decided");
  await data.markRoleDelivered(system, { reviewId: openedNew.review.id, memberId: "trial-3", now: plusMinutes(now, 16) });

  const env = makeDecisionEnv(d1, async () => {});
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES + 10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.deepEqual(fake.roleCalls, [], "obsolete role deliveries made no Discord role calls");
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${reviewRank}`, "state", Schema.String), "stopped");
  assert.equal(readColumn(database, `SELECT stop_reason FROM review_role_deliveries WHERE trial_review_id = ${reviewRank}`, "stop_reason", Schema.String), "rank_changed");
  assert.equal(readColumn(database, `SELECT next_attempt_at FROM review_role_deliveries WHERE trial_review_id = ${reviewRank}`, "next_attempt_at", Schema.Null), null);
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${openedLeft.review.id}`, "state", Schema.String), "stopped");
  assert.equal(readColumn(database, `SELECT stop_reason FROM review_role_deliveries WHERE trial_review_id = ${openedLeft.review.id}`, "stop_reason", Schema.String), "member_left");
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${openedOld.review.id}`, "state", Schema.String), "stopped");
  assert.equal(readColumn(database, `SELECT stop_reason FROM review_role_deliveries WHERE trial_review_id = ${openedOld.review.id}`, "stop_reason", Schema.String), "decision_changed");
  assert.deepEqual(await data.listPendingRoleDeliveries(system, { limit: 10, now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES * 4) }), []);
});

test("an operator stop ends retries for a failed role delivery", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "op-stop-ref", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "op-stop-ref", decision: "raider", now }), "decided");

  const system = { member_id: "review-automation" };

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await data.recordRoleDeliveryFailure(system, { reviewId, memberId: "trial", reason: "Error", now });
  }

  database.prepare("UPDATE review_role_deliveries SET state = 'stopped' WHERE trial_review_id = ? AND member_id = 'trial'").run(reviewId);

  const env = makeDecisionEnv(d1, async () => {});
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES + 10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.deepEqual(fake.roleCalls, []);
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${reviewId}`, "state", Schema.String), "stopped");
  assert.equal(await data.markRoleDelivered(system, { reviewId, memberId: "trial", now: plusMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES + 20) }), false);
});

test("a crash after recording a notice send attempt and before Discord POST converges to failed", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "crash-before-post-1", "extend");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "crash-before-post-1", decision: "extend", now }), "decided");

  const sent: string[] = [];
  const fake = makeFakeDiscord();
  let crashAfterAttempt = true;

  const crashingDb = {
    ...d1,
    batch: d1.batch.bind(d1),
    prepare(query: string) {
      const stmt = d1.prepare(query);

      if (query.includes("INTO post_once_attempts")) {
        return {
          bind(...values: Parameters<typeof stmt.bind>) {
            const bound = stmt.bind(...values);

            return {
              ...bound,
              first: bound.first.bind(bound),
              all: bound.all.bind(bound),
              async run() {
                const res = await bound.run();

                if (crashAfterAttempt) {
                  crashAfterAttempt = false;
                  throw new Error("simulated worker crash before POST");
                }

                return res;
              },
            };
          },
          run: stmt.run.bind(stmt),
          first: stmt.first.bind(stmt),
          all: stmt.all.bind(stmt),
        };
      }

      if (!crashAfterAttempt && query.includes("decision_notice_attempts = decision_notice_attempts + 1")) {
        throw new Error("process terminated before failure write");
      }

      return stmt;
    },
  };

  await assert.rejects(
    run(makeDecisionEnv(crashingDb, async id => { sent.push(id); }), runReviewCommandMaintenance(makeDecisionEnv(crashingDb, async id => { sent.push(id); }), now, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()))),
    /process terminated before failure write/u,
  );
  assert.equal(fake.state.creates, 0, "crash happened before Discord POST");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM post_once_attempts", "count", Schema.Finite), 1);

  const env = makeDecisionEnv(d1, async id => { sent.push(id); });

  for (let attempt = 1; attempt <= ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await run(env, runReviewCommandMaintenance(env, plusMinutes(now, attempt * 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  }

  assert.equal(readColumn(database, `SELECT decision_notice_state FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_state", Schema.String), "failed");
  assert.equal(readColumn(database, `SELECT decision_notice_next_attempt_at FROM trial_reviews WHERE id = ${reviewId}`, "decision_notice_next_attempt_at", Schema.Null), null);
  assert.equal(fake.state.creates, 0, "unconfirmed attempt did not double-post");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM post_once_attempts", "count", Schema.Finite), 1, "attempt row stays fail-closed");
  assert.deepEqual(sent, [`raid-command:trial-outcome:${reviewId}:extend:2`]);
  assert.equal(
    readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-notice-failed:${reviewId}'`, "count", Schema.Finite),
    1,
  );

  const readsAtConvergence = fake.state.reads;
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 120), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.state.reads, readsAtConvergence, "failed notice is no longer scanned by maintenance");
});

test("bot-log alerts for failed role and notice deliveries do not repeat after 7-day cleanup", async t => {
  const { database, d1, data } = reviewFixture(t);
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('trial-2', 'Trial Two', 'trial', '[]', '${now}');
  `);

  const roleReviewId = await prepareDecidableReview(data, "alert-role-1", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: roleReviewId, reference: "alert-role-1", decision: "raider", now }), "decided");

  const openedNotice = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial-2", now });
  assert.equal(openedNotice.outcome, "opened");
  assert.equal(await data.setTrialThread({ member_id: "recruiter" }, { reviewId: openedNotice.review.id, threadId: REVIEW_THREAD, now }), true);
  await scoreBy(data, "recruiter", openedNotice.review.id, "score-alert-notice");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: openedNotice.review.id, reference: "alert-notice-1", decision: "extend", now })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: openedNotice.review.id, reference: "alert-notice-1", decision: "extend", now }), "decided");

  const env = makeDecisionEnv(d1, async () => {});
  const botLogEnv = { ...env, DISCORD_BOT_LOG_CHANNEL_ID: "500000000000000099" };
  const fake = makeFakeDiscord({ failRolePuts: true, postRefusals: 100 });

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await run(env, runReviewCommandMaintenance(env, plusMinutes(now, attempt * 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  }

  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-role-failed:${roleReviewId}:trial'`, "count", Schema.Finite), 1);
  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-notice-failed:${openedNotice.review.id}'`, "count", Schema.Finite), 1);

  await run(botLogEnv, runBotLog(botLogEnv, plusMinutes(now, 25)));
  database.prepare("UPDATE jobs SET state = 'done', finished_at = ?, updated_at = ? WHERE job_key LIKE 'bot-log:%'")
    .run(plusMinutes(now, 26), plusMinutes(now, 26));

  const afterSevenDays = plusMinutes(now, 25 + 7 * 24 * 60 + 120);
  await run(botLogEnv, runBotLog(botLogEnv, afterSevenDays));
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM bot_log_events", "count", Schema.Finite), 0, "7-day cleanup deleted delivered alerts");

  await run(env, runReviewCommandMaintenance(env, afterSevenDays, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-role-failed:${roleReviewId}:trial'`, "count", Schema.Finite), 0, "role alert did not repeat after cleanup");
  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-notice-failed:${openedNotice.review.id}'`, "count", Schema.Finite), 0, "notice alert did not repeat after cleanup");
});

test("stopRoleDelivery records the operator stop once and ends pending retries", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "api-stop-ref", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "api-stop-ref", decision: "raider", now }), "decided");

  assert.equal(await data.stopRoleDelivery({ member_id: "gm" }, { reviewId, memberId: "trial", reason: "operator", now: plusMinutes(now, 1) }), true);
  assert.equal(await data.stopRoleDelivery({ member_id: "gm" }, { reviewId, memberId: "trial", reason: "operator", now: plusMinutes(now, 2) }), false);
  assert.equal(await data.recordRoleDeliveryFailure({ member_id: "review-automation" }, { reviewId, memberId: "trial", reason: "Error", now: plusMinutes(now, 3) }), null);

  const env = makeDecisionEnv(d1, async () => {});
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.roleCalls, []);
  assert.equal(readColumn(database, `SELECT stop_reason FROM review_role_deliveries WHERE trial_review_id = ${reviewId}`, "stop_reason", Schema.String), "operator");
});

test("a failed bot-log insert leaves alerted_at null so the next failure still alerts once", async t => {
  const { database, d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "alert-retry-1", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "alert-retry-1", decision: "raider", now }), "decided");

  database.exec("CREATE TRIGGER fail_log BEFORE INSERT ON bot_log_events BEGIN SELECT RAISE(ABORT, 'log unavailable'); END");
  const env = makeDecisionEnv(d1, async () => {});
  const fake = makeFakeDiscord({ failRolePuts: true });

  for (let attempt = 0; attempt < ROLE_DELIVERY_ATTEMPT_LIMIT; attempt += 1) {
    await run(env, runReviewCommandMaintenance(env, plusMinutes(now, attempt * 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  }

  assert.equal(readColumn(database, `SELECT alerted_at FROM review_role_deliveries WHERE trial_review_id = ${reviewId}`, "alerted_at", Schema.Null), null);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM bot_log_events", "count", Schema.Finite), 0);

  database.exec("DROP TRIGGER fail_log");
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 80), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.notEqual(readColumn(database, `SELECT alerted_at FROM review_role_deliveries WHERE trial_review_id = ${reviewId}`, "alerted_at", Schema.String), "");
  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM bot_log_events WHERE key = 'review-role-failed:${reviewId}:trial'`, "count", Schema.Finite), 1);
});

test("overlapping submissions of one score form write once and report a replay", async t => {
  const { database, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");
  const reviewId = opened.review.id;
  assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId, reference: "one-form", now })).outcome, "created");

  const submit = (preparation: 4 | 1, rationale: string) => data.saveTrialScore({ member_id: "recruiter" }, {
    reviewId, reference: "one-form", preparation, execution: 3, communication: 3, reliability: 3, rationale, now,
  });

  assert.deepEqual(await Promise.all([submit(4, "Corrected."), submit(1, "Late copy.")]), ["saved", "replay"]);
  assert.equal(readColumn(database, "SELECT rationale FROM trial_review_scores WHERE officer_id = 'recruiter'", "rationale", Schema.String), "Corrected.");
});

test("a failed initial trial score post leaves a durable delivery job that retries once without double-posting", async t => {
  const { database, d1, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");
  const reviewId = opened.review.id;
  assert.equal(await data.setTrialThread({ member_id: "recruiter" }, { reviewId, threadId: REVIEW_THREAD, now }), true);
  assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId, reference: "durable-score-1", now })).outcome, "created");

  const env = { ...makeDecisionEnv(d1, async () => {}), DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002" };
  const fake = makeFakeDiscord({ postRefusals: 1 });

  const input: CommandComponentInput = {
    id: "400000000000000099",
    type: 5,
    actorId: "recruiter",
    token: "interaction-token",
    channelId: null,
    customId: await signCommandId("review", "score", "durable-score-1", env.FORM_SECRET),
    values: new Map([["preparation", "4"], ["execution", "3"], ["communication", "4"], ["reliability", "4"], ["rationale", "Durable delivery check."]]),
    selectedValues: [],
    messageId: null,
  };

  await runPrepared(env, prepareReviewComponent(input, {
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()),
    now,
  }));

  assert.equal(readColumn(database, `SELECT COUNT(*) AS count FROM trial_review_scores WHERE trial_review_id = ${reviewId} AND officer_id = 'recruiter'`, "count", Schema.Finite), 1);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM jobs WHERE kind = 'trial_score_post' AND state = 'created'", "count", Schema.Finite), 1);
  assert.equal(fake.messages.get(REVIEW_THREAD)?.length ?? 0, 0);

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  const posted = fake.messages.get(REVIEW_THREAD) ?? [];
  const scoreMessages = posted.filter(item => stripMarker(item.content).includes("Score recorded by <@recruiter>"));
  assert.equal(scoreMessages.length, 1);
  assert.equal(readColumn(database, "SELECT state FROM jobs WHERE kind = 'trial_score_post'", "state", Schema.String), "done");
  assert.notEqual(readColumn(database, "SELECT result_ref FROM jobs WHERE kind = 'trial_score_post'", "result_ref", Schema.String), "");

  const createsAfterDelivery = fake.state.creates;
  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.state.creates, createsAfterDelivery);
});

test("missing raider role config does not starve unrelated decline role deliveries", async t => {
  const { database, d1, data } = reviewFixture(t);

  for (let index = 1; index <= 10; index += 1) {
    const memberId = `trial-raider-${index}`;
    const at = plusMinutes(now, index);
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'trial', '[]', ?)").run(memberId, `Trial Raider ${index}`, at);
    const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: memberId, now: at });
    assert.equal(opened.outcome, "opened");
    assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: `score-raider-${index}`, now: at })).outcome, "created");
    assert.equal(await data.saveTrialScore({ member_id: "recruiter" }, {
      reviewId: opened.review.id, reference: `score-raider-${index}`, preparation: 3, execution: 3, communication: 3, reliability: 3, rationale: "Ready.", now: at,
    }), "saved");
    assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: `dec-raider-${index}`, decision: "raider", now: at })).outcome, "created");
    assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: opened.review.id, reference: `dec-raider-${index}`, decision: "raider", now: at }), "decided");
  }

  const declineAt = plusMinutes(now, 20);
  const openedDecline = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now: declineAt });
  assert.equal(openedDecline.outcome, "opened");
  assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId: openedDecline.review.id, reference: "score-decline-1", now: declineAt })).outcome, "created");
  assert.equal(await data.saveTrialScore({ member_id: "recruiter" }, {
    reviewId: openedDecline.review.id, reference: "score-decline-1", preparation: 2, execution: 2, communication: 2, reliability: 2, rationale: "Not a fit.", now: declineAt,
  }), "saved");
  assert.equal((await data.createTrialDecisionAction({ member_id: "recruiter" }, { reviewId: openedDecline.review.id, reference: "dec-decline-1", decision: "decline", now: declineAt })).outcome, "created");
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId: openedDecline.review.id, reference: "dec-decline-1", decision: "decline", now: declineAt }), "decided");

  const env: WithDb<ReviewCommandEnv> = { ...makeDecisionEnv(d1, async () => {}), DISCORD_RAIDER_ROLE_ID: undefined };
  const fake = makeFakeDiscord();

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 25), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  assert.deepEqual(fake.roleCalls, ["DELETE trial:300000000000000001"]);
  assert.equal(readColumn(database, `SELECT state FROM review_role_deliveries WHERE trial_review_id = ${openedDecline.review.id}`, "state", Schema.String), "done");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM review_role_deliveries WHERE decision = 'raider' AND state = 'pending'", "count", Schema.Finite), 10);
});

test("editing a trial score before a failed post retries supersedes the older job so maintenance posts once", async t => {
  const { database, d1, data } = reviewFixture(t);
  const opened = await data.openTrialReview({ member_id: "recruiter" }, { targetId: "trial", now });
  assert.equal(opened.outcome, "opened");
  const reviewId = opened.review.id;
  assert.equal(await data.setTrialThread({ member_id: "recruiter" }, { reviewId, threadId: REVIEW_THREAD, now }), true);

  assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId, reference: "edit-score-1", now })).outcome, "created");
  const env = { ...makeDecisionEnv(d1, async () => {}), DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002" };
  const fake = makeFakeDiscord({ postRefusals: 2 });

  const firstInput: CommandComponentInput = {
    id: "400000000000000101",
    type: 5,
    actorId: "recruiter",
    token: "interaction-token-1",
    channelId: null,
    customId: await signCommandId("review", "score", "edit-score-1", env.FORM_SECRET),
    values: new Map([["preparation", "3"], ["execution", "3"], ["communication", "3"], ["reliability", "3"], ["rationale", "Initial score."]]),
    selectedValues: [],
    messageId: null,
  };

  await runPrepared(env, prepareReviewComponent(firstInput, {
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()),
    now,
  }));

  const editAt = plusMinutes(now, 1);
  assert.equal((await data.createTrialScoreAction({ member_id: "recruiter" }, { reviewId, reference: "edit-score-2", now: editAt })).outcome, "created");

  const secondInput: CommandComponentInput = {
    id: "400000000000000102",
    type: 5,
    actorId: "recruiter",
    token: "interaction-token-2",
    channelId: null,
    customId: await signCommandId("review", "score", "edit-score-2", env.FORM_SECRET),
    values: new Map([["preparation", "4"], ["execution", "4"], ["communication", "4"], ["reliability", "4"], ["rationale", "Updated score."]]),
    selectedValues: [],
    messageId: null,
  };

  await runPrepared(env, prepareReviewComponent(secondInput, {
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()),
    now: editAt,
  }));

  await run(env, runReviewCommandMaintenance(env, plusMinutes(now, 5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));

  const posted = fake.messages.get(REVIEW_THREAD) ?? [];
  const scoreMessages = posted.filter(item => stripMarker(item.content).includes("Score recorded by <@recruiter>"));
  assert.equal(scoreMessages.length, 1);
  assert.match(scoreMessages[0]?.content ?? "", /Updated score\./u);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM jobs WHERE kind = 'trial_score_post' AND state <> 'done'", "count", Schema.Finite), 0);
});

test("stopRoleDelivery trims leading whitespace before truncating reason", async t => {
  const { d1, data } = reviewFixture(t);
  const reviewId = await prepareDecidableReview(data, "trim-reason-ref", "raider", null);
  assert.equal(await data.decideTrial({ member_id: "recruiter" }, { reviewId, reference: "trim-reason-ref", decision: "raider", now }), "decided");
  assert.equal(
    await data.stopRoleDelivery({ member_id: "gm" }, { reviewId, memberId: "trial", reason: `${" ".repeat(205)}operator`, now: plusMinutes(now, 1) }),
    true,
  );
  assert.ok(d1 !== null);
});
