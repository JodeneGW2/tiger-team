import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as appDomain from "../src/domain/application.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { type D1Failed } from "../src/stores/d1.ts";
import { run, runInOpenRuntime, runWithStores } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const LATER = "2026-12-21T16:00:00.000Z";

const PURGE_AT = "2027-04-01T16:00:00.000Z";

const ACTOR = { member_id: "sys" } as const;

const REV = { member_id: "rev" } as const;

const SCORES = { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 } as const;

test("U16 ApplicationStore facade runs the full lifecycle", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);
  const tracker = trackAllStores(t);

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('rev', 'Rev', 'officer', '[\"recruitment\"]', ?)").run(NOW);

  await runInOpenRuntime(c, tracker, async stores => {

    const created = await c.measure(() => runWithStores(stores, appDomain.createDraft(ACTOR, { token: "t1", now: NOW, postingVersion: "2026-09-17" })));
    await runWithStores(stores, appDomain.getDraft(ACTOR, { token: "t1", now: NOW }));

    await c.measure(() => runWithStores(stores, appDomain.saveDraft(ACTOR, {
      draft: {
        ...created.value,
        answers: { class: "warrior", role: "melee", character: "Alden Stone", source: "reddit" },
        followup: "What did you change?",
        followup_source: "fallback",
      },
      expectedRevision: 0,
      now: NOW,
    })));

    assert.deepEqual((await c.measure(() => runWithStores(stores, appDomain.saveDraft(ACTOR, { draft: created.value, expectedRevision: 1, now: NOW })))).counts, { statements: 0, batches: 0 });

    await runWithStores(stores, appDomain.beginOAuth(ACTOR, {
      stateHash: "sh1",
      token: "t1",
      revision: 1,
      now: NOW,
      consent: true,
      lootPolicyAgreement: true,
      lootPolicyVersion: "0.5",
      addonAgreement: true,
    }));
    await runWithStores(stores, appDomain.consumeOAuth(ACTOR, { stateHash: "sh1", token: "t1", now: NOW }));

    const sub = await c.measure(() => runWithStores(stores, appDomain.submitApplication(ACTOR, {
      token: "t1",
      revision: 1,
      discordUserId: "u1",
      discordUsername: "U1",
      receiptToken: "rc1",
      now: NOW,
    })));

    assert.ok(sub.value !== null);
    const appId = sub.value.application.id;

    await runWithStores(stores, appDomain.consumeReceipt(ACTOR, { token: "rc1", now: NOW }));
    await runWithStores(stores, appDomain.getApplication(ACTOR, { id: appId }));
    await runWithStores(stores, appDomain.getOwnApplicationStatus({ member_id: "u1" }));
    await runWithStores(stores, appDomain.listApplicationStaff(ACTOR));
    await runWithStores(stores, appDomain.listDiscordPostRefs(ACTOR, { id: appId }));
    await runWithStores(stores, appDomain.canReviewApplication(REV, { id: appId }));
    await runWithStores(stores, appDomain.hasHumanReview(REV, { id: appId }));
    await runWithStores(stores, appDomain.saveHumanReview(REV, { id: appId, scores: SCORES, reason: "solid", now: NOW }));
    await runWithStores(stores, appDomain.hasHumanReview(REV, { id: appId }));
    await runWithStores(stores, appDomain.setAcceptanceSpec(REV, { id: appId, spec: "protection" }));
    await runWithStores(stores, appDomain.setThread(ACTOR, { id: appId, threadId: "th1", now: NOW }));
    await runWithStores(stores, appDomain.setReviewThread(ACTOR, { id: appId, reviewThreadId: "rth1" }));
    await runWithStores(stores, appDomain.setCard(ACTOR, { id: appId, cardId: "c1" }));
    await runWithStores(stores, appDomain.setApplicantMentionStatus(ACTOR, { id: appId, status: "sent" }));
    await runWithStores(stores, appDomain.setApplicantDmStatus(ACTOR, { id: appId, status: "sent" }));
    await runWithStores(stores, appDomain.saveAssistantSummary(ACTOR, { id: appId, summary: null }));
    await runWithStores(stores, appDomain.clearCard(ACTOR, { id: appId }));

    database.prepare("INSERT INTO application_questions (id, application_id, job_key, asked_by, question, asked_at) VALUES (1, ?, 'jk1', 'rev', 'Why?', ?)").run(appId, NOW);
    await runWithStores(stores, appDomain.saveApplicantAnswer(ACTOR, { id: appId, questionIds: [1], answer: "Because", now: NOW }));
    assert.deepEqual((await c.measure(() => runWithStores(stores, appDomain.saveApplicantAnswer(ACTOR, { id: appId, questionIds: [], answer: "x", now: NOW })))).counts, { statements: 0, batches: 0 });
    database.prepare("DELETE FROM application_questions WHERE application_id = ?").run(appId);

    await runWithStores(stores, appDomain.setJoinState(ACTOR, { id: appId, status: "awaiting_join", now: NOW }));
    await runWithStores(stores, appDomain.listDueApplications(ACTOR, { now: NOW }));
    await runWithStores(stores, appDomain.setJoinState(ACTOR, { id: appId, status: "open", now: NOW }));

    await runWithStores(stores, appDomain.decideApplication(REV, { id: appId, decision: "accepted", reason: "ok", message: "welcome", now: NOW }));
    await runWithStores(stores, appDomain.listPendingJoinGrants(ACTOR, { now: NOW }));
    await runWithStores(stores, appDomain.scheduleJoinCheck(ACTOR, { id: appId, nextAt: LATER }));
    await runWithStores(stores, appDomain.markAcceptedJoin(ACTOR, { id: appId, now: NOW }));
    await runWithStores(stores, appDomain.archiveApplication(REV, { id: appId, reason: null, now: NOW }));
    await runWithStores(stores, appDomain.isDueForPurge(ACTOR, { id: appId, now: PURGE_AT }));
    await runWithStores(stores, appDomain.listDueForPurge(ACTOR, { now: PURGE_AT }));
    await runWithStores(stores, appDomain.purgeApplication(ACTOR, { id: appId, now: PURGE_AT }));

    const d2 = await runWithStores(stores, appDomain.createDraft(ACTOR, { token: "t2", now: NOW, postingVersion: "2026-09-17" }));
    await runWithStores(stores, appDomain.deleteDraft(ACTOR, { token: d2.token }));

    const d3 = await runWithStores(stores, appDomain.createDraft(ACTOR, { token: "t3", now: NOW, postingVersion: "2026-09-17" }));
    await runWithStores(stores, appDomain.saveDraft(ACTOR, { draft: { ...d3, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW }));
    await runWithStores(stores, appDomain.beginOAuth(ACTOR, { stateHash: "sh3", token: "t3", revision: 1, now: NOW, consent: true, lootPolicyAgreement: true, lootPolicyVersion: "0.5", addonAgreement: true }));
    const sub3 = await runWithStores(stores, appDomain.submitApplication(ACTOR, { token: "t3", revision: 1, discordUserId: "u3", discordUsername: "U3", receiptToken: "rc3", now: NOW }));
    assert.ok(sub3 !== null);
    await runWithStores(stores, appDomain.saveHumanReview(REV, { id: sub3.application.id, scores: SCORES, reason: "ok", now: NOW }));
    await runWithStores(stores, appDomain.decideApplication(REV, { id: sub3.application.id, decision: "declined", reason: "no", message: "bye", now: NOW }));

    const d4 = await runWithStores(stores, appDomain.createDraft(ACTOR, { token: "t4", now: NOW, postingVersion: "2026-09-17" }));
    await runWithStores(stores, appDomain.saveDraft(ACTOR, { draft: { ...d4, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW }));
    await runWithStores(stores, appDomain.beginOAuth(ACTOR, { stateHash: "sh4", token: "t4", revision: 1, now: NOW, consent: true, lootPolicyAgreement: true, lootPolicyVersion: "0.5", addonAgreement: true }));
    const sub4 = await runWithStores(stores, appDomain.submitApplication(ACTOR, { token: "t4", revision: 1, discordUserId: "u4", discordUsername: "U4", receiptToken: "rc4", now: NOW }));
    assert.ok(sub4 !== null);
    await runWithStores(stores, appDomain.setJoinState(ACTOR, { id: sub4.application.id, status: "awaiting_join", now: NOW }));
    await runWithStores(stores, appDomain.markUnclaimed(ACTOR, { id: sub4.application.id, now: LATER }));
  });

});

test("U16 facade rejects bad inputs and preserves plain Error prototypes", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);
  const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> => Exit.isExit(program);

  const expectPlainErrorExit = <R>(program: Effect.Effect<unknown, D1Failed, R>, message: string) => {
    assert.equal(isSettledExit(program) && Exit.isFailure(program), true);

    if (isSettledExit(program) && Exit.isFailure(program)) {
      const found = Cause.findErrorOption(program.cause);
      assert.equal(Option.isSome(found), true);

      if (Option.isSome(found)) {
        const error = found.value.cause;
        assert.ok(error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === message);
      }
    }
  };

  expectPlainErrorExit(appDomain.createDraft({ member_id: "" }, { token: "t", now: NOW, postingVersion: "v" }), "actor.member_id must not be empty");
  expectPlainErrorExit(appDomain.getDraft(ACTOR, { token: "", now: NOW }), "token must not be empty");
  expectPlainErrorExit(appDomain.getDraft(ACTOR, { token: "t", now: "not-a-date" }), "now must be an ISO timestamp");
  expectPlainErrorExit(appDomain.getApplication(ACTOR, { id: 0 }), "id must be a positive integer");
  expectPlainErrorExit(appDomain.saveHumanReview(REV, { id: 1, scores: { role: 5, judgment: 2, reliability: 2, conduct: 2, fit: 2 }, reason: "x", now: NOW }), "human scores must be from 1 to 3 with at most two decimals");
  expectPlainErrorExit(appDomain.getOwnApplicationStatus({ member_id: "" }), "actor.member_id must not be empty");
  const emptyAnswer = appDomain.saveApplicantAnswer(ACTOR, { id: 1, questionIds: [], answer: "x", now: NOW });
  assert.equal(isSettledExit(emptyAnswer) && Exit.isSuccess(emptyAnswer) && emptyAnswer.value === false, true);

  const ownCounted = countD1(d1);
  const ownStatus = await runInOpenRuntime(ownCounted, tracker, stores => ownCounted.measure(() => runWithStores(stores, appDomain.getOwnApplicationStatus({ member_id: "missing" }))));
  assert.equal(ownStatus.value, null);

  tracker.reset();
  const httpCounted = countD1(d1);

  const httpEnv: Env = {
    ...workerEnv(httpCounted),
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    JOBS: { async send() {} },
  };

  const memoryCache = { async match() { return undefined; }, async put() {} };
  const clock = () => new Date(NOW);

  const missingStatus = await httpCounted.measure(() => handleRequest(new Request("https://tigerteam.gg/apply/status"), httpEnv, { waitUntil() {} }, memoryCache, fetch, clock));
  assert.equal(missingStatus.value.status, 303);
  assert.deepEqual(missingStatus.counts, { statements: 0, batches: 0 });
  assert.equal(tracker.totalCalls(), 0);

  const applyEntry = await httpCounted.measure(() => handleRequest(new Request("https://tigerteam.gg/apply"), httpEnv, { waitUntil() {} }, memoryCache, fetch, clock));
  assert.equal(applyEntry.value.status, 303);
  assert.ok(applyEntry.counts.statements > 0);

  tracker.reset();
  const noBatch: D1Database = { prepare: query => d1.prepare(query) };

  await assert.rejects(
    () => run(noBatch, appDomain.markUnclaimed(ACTOR, { id: 1, now: LATER })),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "D1 batch support is required for application writes",
  );
  await assert.rejects(
    () => run(d1, appDomain.saveHumanReview(REV, { id: 999, scores: SCORES, reason: "x", now: NOW })),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "actor is not authorized to review this application",
  );
});
