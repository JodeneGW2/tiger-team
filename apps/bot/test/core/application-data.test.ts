import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import type * as Effect from "effect/Effect";
import * as appDomain from "../../src/domain/application.ts";
import type { ApplicationService, SubmitApplicationInput } from "../../src/stores/application-store.ts";
import type { Actor } from "../../src/stores/jobs-store.ts";
import { run } from "../run-effect.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

type ApplicationData = ReturnType<typeof createApplicationData>;

type ApplicationMethods = { readonly [Name in keyof ApplicationService]?: (...args: Parameters<ApplicationService[Name]>) => Promise<Effect.Success<ReturnType<ApplicationService[Name]>>> };

const createApplicationData = (db: D1Database) => ({
  createDraft: (actor, input) => run(db, appDomain.createDraft(actor, input)),
  getDraft: (actor, input) => run(db, appDomain.getDraft(actor, input)),
  saveDraft: (actor, input) => run(db, appDomain.saveDraft(actor, input)),
  beginOAuth: (actor, input) => run(db, appDomain.beginOAuth(actor, input)),
  consumeOAuth: (actor, input) => run(db, appDomain.consumeOAuth(actor, input)),
  submitApplication: (actor, input) => run(db, appDomain.submitApplication(actor, input)),
  consumeReceipt: (actor, input) => run(db, appDomain.consumeReceipt(actor, input)),
  saveApplicantAnswer: (actor, input) => run(db, appDomain.saveApplicantAnswer(actor, input)),
  getApplication: (actor, input) => run(db, appDomain.getApplication(actor, input)),
  setJoinState: (actor, input) => run(db, appDomain.setJoinState(actor, input)),
  setReviewThread: (actor, input) => run(db, appDomain.setReviewThread(actor, input)),
  setApplicantMentionStatus: (actor, input) => run(db, appDomain.setApplicantMentionStatus(actor, input)),
  setApplicantDmStatus: (actor, input) => run(db, appDomain.setApplicantDmStatus(actor, input)),
  saveHumanReview: (actor, input) => run(db, appDomain.saveHumanReview(actor, input)),
  hasHumanReview: (actor, input) => run(db, appDomain.hasHumanReview(actor, input)),
  canReviewApplication: (actor, input) => run(db, appDomain.canReviewApplication(actor, input)),
  decideApplication: (actor, input) => run(db, appDomain.decideApplication(actor, input)),
  listDueApplications: (actor, input) => run(db, appDomain.listDueApplications(actor, input)),
  markUnclaimed: (actor, input) => run(db, appDomain.markUnclaimed(actor, input)),
  listDueForPurge: (actor, input) => run(db, appDomain.listDueForPurge(actor, input)),
  purgeApplication: (actor, input) => run(db, appDomain.purgeApplication(actor, input)),
} satisfies ApplicationMethods);

const systemActor: Actor = { member_id: "system" };

const reviewerActor: Actor = { member_id: "reviewer" };

const outsiderActor: Actor = { member_id: "outsider" };

async function completeDraft(
  data: ApplicationData,
  token: string,
  now: string,
): Promise<{ readonly revision: number }> {
  const draft = await data.createDraft(systemActor, {
    token,
    now,
    postingVersion: "posting-v1",
  });

  const saved = await data.saveDraft(systemActor, {
    draft: {
      ...draft,
      answers: {
        history: "A raid history with enough detail for the review.",
      },
      followup: "What did you observe after the change?",
      followup_source: "fallback",
      history_rev: 1,
    },
    expectedRevision: draft.revision,
    now,
  });

  assert.ok(saved);

  assert.equal(
    await data.beginOAuth(systemActor, {
      stateHash: `consent:${token}`,
      token,
      revision: saved.revision,
      now,
      consent: true,
      lootPolicyAgreement: true,
      lootPolicyVersion: "0.4",
      addonAgreement: true,
    }),
    true,
  );

  return { revision: saved.revision };
}

async function submitDraft(data: ApplicationData, input: Omit<SubmitApplicationInput, "revision">) {
  const draft = await completeDraft(data, input.token, "2026-09-14T00:00:00Z");
  const submission = await data.submitApplication(systemActor, { ...input, revision: draft.revision });

  assert.ok(submission);

  return submission;
}

test("draft writes use compare-and-swap and expire after ninety minutes of inactivity", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const created = await data.createDraft(systemActor, {
    token: "draft-cas",
    now: "2026-09-14T00:00:00Z",
    postingVersion: "posting-v1",
  });

  const saved = await data.saveDraft(systemActor, {
    draft: {
      ...created,
      answers: { history: "saved" },
      followup: "follow-up",
      followup_source: "fallback",
      history_rev: 1,
    },
    expectedRevision: 0,
    now: "2026-09-14T00:01:00Z",
  });

  assert.ok(saved);
  assert.equal(saved.revision, 1);
  assert.equal(saved.updated_at, "2026-09-14T00:01:00.000Z");
  assert.equal(saved.expires_at, "2026-09-14T01:31:00.000Z");

  assert.equal(
    await data.saveDraft(systemActor, {
      draft: { ...created, answers: { history: "stale" } },
      expectedRevision: 0,
      now: "2026-09-14T00:02:00Z",
    }),
    null,
  );
  assert.equal(
    await data.getDraft(systemActor, {
      token: "draft-cas",
      now: "2026-09-14T01:31:00Z",
    }),
    null,
  );
  database.close();
});

test("legacy OAuth state and submission cannot bypass draft consent", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const draft = await data.createDraft(systemActor, {
    token: "draft-no-consent",
    now: "2026-09-14T00:00:00Z",
    postingVersion: "posting-v1",
  });

  const saved = await data.saveDraft(systemActor, {
    draft: {
      ...draft,
      answers: { history: "reviewed" },
      followup: "What did you observe?",
      followup_source: "fallback",
      history_rev: 1,
    },
    expectedRevision: draft.revision,
    now: "2026-09-14T00:01:00Z",
  });

  assert.ok(saved);

  database.prepare(`
    INSERT INTO application_oauth_states (state_hash, token, revision, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run("legacy-state", saved.token, saved.revision, "2026-09-14T00:01:00Z", "2026-09-14T00:11:00Z");
  assert.equal(await data.consumeOAuth(systemActor, {
    stateHash: "legacy-state",
    token: saved.token,
    now: "2026-09-14T00:02:00Z",
  }), null);
  assert.equal(await data.submitApplication(systemActor, {
    token: saved.token,
    revision: saved.revision,
    discordUserId: "no-consent-user",
    discordUsername: "Applicant",
    receiptToken: "receipt-no-consent",
    now: "2026-09-14T00:02:00Z",
  }), null);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM application_receipts").get()?.count, 0);
  assert.ok(await data.getDraft(systemActor, { token: saved.token, now: "2026-09-14T00:02:00Z" }));
  database.close();
});

test("OAuth state is revision-bound, invalidated on replacement, and single-use", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const { revision } = await completeDraft(data, "draft-oauth", "2026-09-14T00:00:00Z");

  assert.equal(
    await data.beginOAuth(systemActor, {
      stateHash: "state-old",
      token: "draft-oauth",
      revision,
      now: "2026-09-14T00:02:00Z",
      consent: true,
      lootPolicyAgreement: true,
      lootPolicyVersion: "0.4",
      addonAgreement: true,
    }),
    true,
  );
  assert.equal(
    await data.beginOAuth(systemActor, {
      stateHash: "state-new",
      token: "draft-oauth",
      revision,
      now: "2026-09-14T00:03:00Z",
      consent: true,
      lootPolicyAgreement: true,
      lootPolicyVersion: "0.4",
      addonAgreement: true,
    }),
    true,
  );
  assert.equal(
    await data.consumeOAuth(systemActor, {
      stateHash: "state-old",
      token: "draft-oauth",
      now: "2026-09-14T00:03:01Z",
    }),
    null,
  );
  assert.deepEqual(
    await data.consumeOAuth(systemActor, {
      stateHash: "state-new",
      token: "draft-oauth",
      now: "2026-09-14T00:03:02Z",
    }),
    { revision },
  );
  assert.equal(
    await data.consumeOAuth(systemActor, {
      stateHash: "state-new",
      token: "draft-oauth",
      now: "2026-09-14T00:03:03Z",
    }),
    null,
  );

  const current = await data.getDraft(systemActor, {
    token: "draft-oauth",
    now: "2026-09-14T00:04:00Z",
  });

  assert.ok(current);

  const renewed = await data.saveDraft(systemActor, {
    draft: { ...current, answers: { history: "changed" } },
    expectedRevision: current.revision,
    now: "2026-09-14T00:04:00Z",
  });

  assert.ok(renewed);
  assert.equal(renewed.consent_at, null);
  assert.equal(renewed.loot_policy_agreed_at, null);
  assert.equal(renewed.loot_policy_version, null);
  assert.equal(renewed.addon_agreed_at, null);
  assert.equal(await data.submitApplication(systemActor, {
    token: renewed.token,
    revision: renewed.revision,
    discordUserId: "edited-applicant",
    discordUsername: "Applicant",
    receiptToken: "receipt-after-edit",
    now: "2026-09-14T00:04:01Z",
  }), null);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 0);
  assert.equal(
    await data.beginOAuth(systemActor, {
      stateHash: "state-stale",
      token: "draft-oauth",
      revision: renewed.revision,
      now: "2026-09-14T00:05:00Z",
      consent: true,
      lootPolicyAgreement: true,
      lootPolicyVersion: "0.4",
      addonAgreement: true,
    }),
    true,
  );

  const changedAgain = await data.saveDraft(systemActor, {
    draft: { ...renewed, answers: { history: "changed again" } },
    expectedRevision: renewed.revision,
    now: "2026-09-14T00:06:00Z",
  });

  assert.ok(changedAgain);
  assert.equal(
    await data.consumeOAuth(systemActor, {
      stateHash: "state-stale",
      token: "draft-oauth",
      now: "2026-09-14T00:06:01Z",
    }),
    null,
  );
  database.close();
});

test("a draft started before the addon agreement existed still finishes OAuth and submits, with the agreement recorded as missing", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const first = await completeDraft(data, "draft-before-addon", "2026-09-14T00:00:00Z");

  database.prepare("UPDATE application_drafts SET addon_agreed_at = NULL WHERE token = ?").run("draft-before-addon");
  assert.equal(database.prepare("SELECT addon_agreed_at FROM application_drafts WHERE token = 'draft-before-addon'").get()?.["addon_agreed_at"], null);
  database.prepare("INSERT INTO application_oauth_states (state_hash, token, revision, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run("state-before-addon", "draft-before-addon", first.revision, "2026-09-14T00:01:00Z", "2026-09-14T00:11:00Z");
  assert.deepEqual(await data.consumeOAuth(systemActor, { stateHash: "state-before-addon", token: "draft-before-addon", now: "2026-09-14T00:02:00Z" }), { revision: first.revision });

  const submitted = await data.submitApplication(systemActor, {
    token: "draft-before-addon",
    revision: first.revision,
    discordUserId: "early-user",
    discordUsername: "Applicant",
    receiptToken: "receipt-before-addon",
    now: "2026-09-14T00:03:00Z",
  });

  assert.ok(submitted);
  assert.equal(submitted.application.addon_agreed_at, null);
  assert.equal(submitted.application.consent_at, "2026-09-14T00:00:00.000Z");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 1);
  database.close();
});

test("an application that reuses a purged id still gets its own job", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const first = await completeDraft(data, "draft-gone", "2026-09-14T00:00:00Z");

  const gone = await data.submitApplication(systemActor, {
    token: "draft-gone",
    revision: first.revision,
    discordUserId: "discord-gone",
    discordUsername: "Gone",
    receiptToken: "receipt-gone",
    now: "2026-09-14T00:10:00Z",
  });

  assert.ok(gone);
  assert.ok(gone.jobId);

  database.prepare(
    "UPDATE applications SET status = 'unclaimed', unclaimed_at = ? WHERE id = ?",
  ).run("2026-09-14T00:11:00.000Z", gone.application.id);

  assert.equal(
    await data.purgeApplication(systemActor, { id: gone.application.id, now: "2026-11-01T00:00:00Z" }),
    true,
  );

  const second = await completeDraft(data, "draft-reuse", "2026-09-14T01:00:00Z");

  const reused = await data.submitApplication(systemActor, {
    token: "draft-reuse",
    revision: second.revision,
    discordUserId: "discord-reuse",
    discordUsername: "Reuse",
    receiptToken: "receipt-reuse",
    now: "2026-09-14T01:10:00Z",
  });

  assert.ok(reused);
  assert.equal(reused.application.id, gone.application.id, "the id is reused, which is what broke this");
  assert.equal(reused.duplicate, false);
  assert.ok(reused.jobId, "the reused id must not silently drop the outbox row");
  assert.notEqual(reused.jobId, gone.jobId);
  database.close();
});

test("purging a due application removes its follow-up questions and keeps those of an application that is not due", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const submitDeclined = async (name: string, decidedAt: string) => {
    const { application } = await submitDraft(data, {
      token: `draft-${name}`,
      discordUserId: `discord-${name}`,
      discordUsername: name,
      receiptToken: `receipt-${name}`,
      now: "2026-09-14T00:10:00Z",
    });

    database.prepare("UPDATE applications SET status = 'declined', decided_at = ? WHERE id = ?").run(decidedAt, application.id);

    for (const question of ["one", "two"]) {
      database.prepare(
        "INSERT INTO application_questions (application_id, job_key, asked_by, question, asked_at) VALUES (?, ?, 'reviewer', ?, ?)",
      ).run(application.id, `${name}-${question}`, question, "2026-09-14T00:11:00.000Z");
    }

    return application.id;
  };

  const questionsOf = (id: number) =>
    database.prepare("SELECT COUNT(*) AS count FROM application_questions WHERE application_id = ?").get(id)?.count;

  const jobsOf = (id: number) =>
    database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE json_extract(payload, '$.application_id') = ?").get(id)?.count;

  const due = await submitDeclined("due", "2026-09-20T00:00:00.000Z");
  const recent = await submitDeclined("recent", "2026-12-01T00:00:00.000Z");
  const recentJobs = jobsOf(recent);
  const now = "2026-12-25T00:00:00Z";

  assert.equal(await data.purgeApplication(systemActor, { id: due, now }), true);
  assert.equal(await data.getApplication(systemActor, { id: due }), null);
  assert.equal(questionsOf(due), 0);
  assert.equal(jobsOf(due), 0);

  assert.equal(await data.purgeApplication(systemActor, { id: recent, now }), false);
  assert.ok(await data.getApplication(systemActor, { id: recent }));
  assert.equal(questionsOf(recent), 2);
  assert.equal(jobsOf(recent), recentJobs);
  database.close();
});

test("purging an application removes the jobs that carry its id", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const submitted = await submitDraft(data, {
    token: "draft-purge",
    discordUserId: "discord-purge",
    discordUsername: "Purge",
    receiptToken: "receipt-purge",
    now: "2026-09-14T00:10:00Z",
  });

  database.prepare(
    "UPDATE applications SET status = 'unclaimed', unclaimed_at = ? WHERE id = ?",
  ).run("2026-09-14T00:11:00.000Z", submitted.application.id);
  await data.purgeApplication(systemActor, { id: submitted.application.id, now: "2026-11-01T00:00:00Z" });

  // SAFETY: the statement selects one COUNT(*) column, so the row is { n }.
  const left = database.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE json_extract(payload, '$.application_id') = ?",
  ).get(submitted.application.id) as { n: number };

  assert.equal(left.n, 0, "an orphan job blocks the next application that reuses this id");
  database.close();
});

test("submission is duplicate-safe and creates one durable job and one-use receipts", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const first = await completeDraft(data, "draft-first", "2026-09-14T00:00:00Z");

  const submitted = await data.submitApplication(systemActor, {
    token: "draft-first",
    revision: first.revision,
    discordUserId: "discord-user",
    discordUsername: "Applicant",
    receiptToken: "receipt-first",
    now: "2026-09-14T00:10:00Z",
  });

  assert.ok(submitted);
  assert.equal(submitted.duplicate, false);
  assert.match(submitted.jobId ?? "", /^apply-created:1:/u);

  const second = await completeDraft(data, "draft-second", "2026-09-14T00:11:00Z");
  assert.equal(submitted.application.consent_at, "2026-09-14T00:00:00.000Z");
  assert.equal(submitted.application.loot_policy_agreed_at, "2026-09-14T00:00:00.000Z");
  assert.equal(submitted.application.loot_policy_version, "0.4");
  assert.equal(submitted.application.addon_agreed_at, "2026-09-14T00:00:00.000Z");
  assert.equal(database.prepare("SELECT started_at FROM applications WHERE id = 1").get()?.["started_at"], "2026-09-14T00:00:00.000Z", "the draft's start time is kept for the funnel report");
  database.prepare(
    "UPDATE applications SET consent_at = NULL, loot_policy_agreed_at = NULL, loot_policy_version = NULL, addon_agreed_at = NULL WHERE id = ?",
  ).run(submitted.application.id);

  const duplicate = await data.submitApplication(systemActor, {
    token: "draft-second",
    revision: second.revision,
    discordUserId: "discord-user",
    discordUsername: "Changed Name",
    receiptToken: "receipt-second",
    now: "2026-09-14T00:12:00Z",
  });

  assert.ok(duplicate);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.application.consent_at, "2026-09-14T00:11:00.000Z");
  assert.equal(duplicate.application.loot_policy_agreed_at, "2026-09-14T00:11:00.000Z");
  assert.equal(duplicate.application.loot_policy_version, "0.4");
  assert.equal(duplicate.application.addon_agreed_at, "2026-09-14T00:11:00.000Z");
  assert.equal(duplicate.jobId, null);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM application_receipts").get()?.count, 2);

  assert.equal(
    (await data.consumeReceipt(systemActor, {
      token: "receipt-first",
      now: "2026-09-14T00:13:00Z",
    }))?.id,
    submitted.application.id,
  );
  assert.equal(
    await data.consumeReceipt(systemActor, {
      token: "receipt-first",
      now: "2026-09-14T00:13:01Z",
    }),
    null,
  );
  database.close();
});

test("application records retain notification and review-thread outcomes", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const submitted = await submitDraft(data, {
    token: "draft-notifications",
    discordUserId: "notification-user",
    discordUsername: "Applicant",
    receiptToken: "receipt-notifications",
    now: "2026-09-14T00:10:00Z",
  });

  assert.equal(submitted.application.review_thread_id, null);
  assert.equal(submitted.application.applicant_mention_status, null);
  assert.equal(submitted.application.applicant_dm_status, null);

  await data.setReviewThread(systemActor, { id: submitted.application.id, reviewThreadId: "review-thread" });
  await data.setApplicantMentionStatus(systemActor, { id: submitted.application.id, status: "sent" });
  await data.setApplicantDmStatus(systemActor, { id: submitted.application.id, status: "refused" });
  await data.setApplicantMentionStatus(systemActor, { id: submitted.application.id, status: "failed" });
  await data.setApplicantDmStatus(systemActor, { id: submitted.application.id, status: "failed" });

  assert.deepEqual(await data.getApplication(systemActor, { id: submitted.application.id }), {
    ...submitted.application,
    review_thread_id: "review-thread",
    applicant_mention_status: "sent",
    applicant_dm_status: "refused",
  });
  database.close();
});

test("a decline saves one notification job before the bot can send it", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const now = "2026-09-14T00:00:00Z";
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)")
    .run("reviewer", "Recruiter", "officer", '["recruitment"]', now);
  const token = "draft-decline";
  const draft = await completeDraft(data, token, now);

  const submission = await data.submitApplication(systemActor, {
    token, revision: draft.revision, discordUserId: "applicant", discordUsername: "Applicant",
    receiptToken: "receipt-decline", now,
  });

  assert.ok(submission);
  const id = submission.application.id;
  await data.saveHumanReview(reviewerActor, {
    id, scores: { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 },
    reason: "No open seat.", now,
  });
  const decision = { id, decision: "declined", reason: "No seat.", message: "Our roster is full.", now } as const;
  assert.equal(await data.decideApplication(reviewerActor, decision), true);
  assert.equal(await data.decideApplication(reviewerActor, { ...decision, message: "Retry" }), false);
  const jobs = database.prepare("SELECT state, payload FROM jobs WHERE kind = 'apply_decided'").all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.state, "created");
  assert.equal(jobs[0]?.payload, JSON.stringify({
    application_id: id, decision: decision.decision, reason: decision.reason, message: decision.message,
  }));
  assert.equal(database.prepare("SELECT id FROM members WHERE id = 'applicant'").get(), undefined);
  database.close();
});

test("human review and decisions require fresh recruitment authorization", async () => {
  const { database, d1 } = openMigratedDatabase();
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("reviewer", "Recruiter", "officer", '["recruitment"]', "2026-09-01T00:00:00Z");
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("outsider", "Member", "member", "[]", "2026-09-01T00:00:00Z");
  const data = createApplicationData(d1);

  const submission = await submitDraft(data, {
    token: "draft-review",
    discordUserId: "applicant",
    discordUsername: "Applicant",
    receiptToken: "receipt-review",
    now: "2026-09-14T00:10:00Z",
  });

  const applicationId = submission.application.id;

  assert.equal(await data.canReviewApplication(outsiderActor, { id: applicationId }), false);
  await assert.rejects(
    data.saveHumanReview(outsiderActor, {
      id: applicationId,
      scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
      reason: "not authorized",
      now: "2026-09-14T00:11:00Z",
    }),
    /not authorized/,
  );
  assert.equal(
    await data.decideApplication(outsiderActor, {
      id: applicationId,
      decision: "accepted",
      reason: "not authorized",
      message: "No",
      now: "2026-09-14T00:12:00Z",
    }),
    false,
  );

  assert.equal(await data.canReviewApplication(reviewerActor, { id: applicationId }), true);
  await data.saveHumanReview(reviewerActor, {
    id: applicationId,
    scores: { role: 3, judgment: 2, reliability: 3, conduct: 3, fit: 2 },
    reason: "Evidence recorded before assistant draft is shown.",
    now: "2026-09-14T00:13:00Z",
  });
  assert.equal(await data.hasHumanReview(reviewerActor, { id: applicationId }), true);
  database.prepare("UPDATE applications SET answers = json_set(answers, '$.character', 'Nix Daemon', '$.class', 'warlock', '$.role', 'ranged') WHERE id = ?").run(applicationId);
  assert.equal(
    await data.decideApplication(reviewerActor, {
      id: applicationId,
      decision: "accepted",
      reason: "Ready for a trial.",
      message: "Welcome to the trial.",
      now: "2026-09-14T00:14:00Z",
    }),
    true,
  );
  assert.equal(database.prepare("SELECT status FROM applications WHERE id = ?").get(applicationId)?.status, "accepted");
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = ?").get("applicant")?.rank, "trial");
  assert.deepEqual(
    { ...database.prepare("SELECT first_name, last_name, class, spec, role, is_main FROM characters WHERE member_id = ?").get("applicant") },
    { first_name: "Nix", last_name: "Daemon", class: "warlock", spec: "", role: "ranged", is_main: 1 },
    "the named character becomes the new member's main, so the seat fills at once",
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'apply_decided'").get()?.count,
    1,
  );
  database.close();
});

test("application records project current human review counts without weakening authorization", async () => {
  const { database, d1 } = openMigratedDatabase();
  const reviewerBActor: Actor = { member_id: "reviewer-b" };
  const revokedActor: Actor = { member_id: "revoked-reviewer" };

  for (const member of [
    ["reviewer", "Recruiter A", "officer", '["recruitment"]', null],
    ["reviewer-b", "Recruiter B", "officer", '["recruitment"]', null],
    ["outsider", "Member", "member", "[]", null],
    ["revoked-reviewer", "Former Recruiter", "officer", '["recruitment"]', "2026-09-10T00:00:00Z"],
  ] as const) {
    database
      .prepare(
        "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(member[0], member[1], member[2], member[3], "2026-09-01T00:00:00Z", member[4]);
  }

  const data = createApplicationData(d1);

  const submission = await submitDraft(data, {
    token: "draft-review-count",
    discordUserId: "applicant-review-count",
    discordUsername: "Applicant",
    receiptToken: "receipt-review-count",
    now: "2026-09-14T00:10:00Z",
  });

  const applicationId = submission.application.id;
  assert.equal(submission.application.human_review_count, 0);
  assert.equal((await data.getApplication(systemActor, { id: applicationId }))?.human_review_count, 0);

  for (const actor of [outsiderActor, revokedActor]) {
    assert.equal(await data.canReviewApplication(actor, { id: applicationId }), false);
    await assert.rejects(
      data.saveHumanReview(actor, {
        id: applicationId,
        scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
        reason: "not authorized",
        now: "2026-09-14T00:11:00Z",
      }),
      /not authorized/,
    );
  }

  await data.saveHumanReview(reviewerActor, {
    id: applicationId,
    scores: { role: 3, judgment: 2, reliability: 3, conduct: 3, fit: 2 },
    reason: "First evidence.",
    now: "2026-09-14T00:13:00Z",
  });
  assert.equal((await data.getApplication(systemActor, { id: applicationId }))?.human_review_count, 1);

  await data.saveHumanReview(reviewerActor, {
    id: applicationId,
    scores: { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 },
    reason: "Edited evidence.",
    now: "2026-09-14T00:14:00Z",
  });
  assert.equal((await data.getApplication(systemActor, { id: applicationId }))?.human_review_count, 1);
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM application_human_reviews WHERE application_id = ?").get(applicationId)?.count,
    1,
  );

  await data.saveHumanReview(reviewerBActor, {
    id: applicationId,
    scores: { role: 1, judgment: 2, reliability: 1, conduct: 2, fit: 1 },
    reason: "Second evidence.",
    now: "2026-09-14T00:15:00Z",
  });
  assert.equal((await data.getApplication(systemActor, { id: applicationId }))?.human_review_count, 2);

  for (const actor of [outsiderActor, revokedActor]) {
    assert.equal(
      await data.decideApplication(actor, {
        id: applicationId,
        decision: "accepted",
        reason: "not authorized",
        message: "No",
        now: "2026-09-14T00:16:00Z",
      }),
      false,
    );
  }

  await data.setJoinState(systemActor, {
    id: applicationId,
    status: "awaiting_join",
    now: "2026-09-14T00:16:00Z",
  });
  const due = await data.listDueApplications(systemActor, { now: "2026-09-14T00:16:00Z" });
  assert.equal(due.length, 1);
  assert.equal(due[0]?.human_review_count, 2);
  database.close();
});

test("the first join check is due at once and a miss keeps the seven day deadline", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const submission = await submitDraft(data, {
    token: "draft-join-check",
    discordUserId: "join-check-user",
    discordUsername: "JoinCheck",
    receiptToken: "receipt-join-check",
    now: "2026-09-14T00:01:00Z",
  });

  const id = submission.application.id;
  const filed = "2026-09-14T00:03:30Z";

  await data.setJoinState(systemActor, { id, status: "awaiting_join", now: filed });

  // SAFETY: the row was created by submitApplication above and the two columns are NOT NULL once awaiting_join is set.
  const row = database
    .prepare("SELECT next_join_check_at, join_deadline_at FROM applications WHERE id = ?")
    .get(id) as { next_join_check_at: string; join_deadline_at: string };

  assert.equal(row.next_join_check_at, "2026-09-14T00:03:30.000Z");
  assert.equal(row.join_deadline_at, "2026-09-21T00:01:00.000Z");

  assert.equal((await data.listDueApplications(systemActor, { now: "2026-09-14T00:03:29Z" })).length, 0);
  assert.equal((await data.listDueApplications(systemActor, { now: filed })).length, 1);

  await data.setJoinState(systemActor, { id, status: "awaiting_join", now: "2026-09-14T00:10:00Z" });

  // SAFETY: same row as above; status is a NOT NULL column.
  const again = database
    .prepare("SELECT next_join_check_at, join_deadline_at, status FROM applications WHERE id = ?")
    .get(id) as { next_join_check_at: string; join_deadline_at: string; status: string };

  assert.equal(again.next_join_check_at, "2026-09-14T00:10:00.000Z");
  assert.equal(again.join_deadline_at, row.join_deadline_at);
  assert.equal(again.status, "awaiting_join");

  await data.setJoinState(systemActor, { id, status: "unclaimed", now: "2026-09-21T00:00:00Z" });
  assert.equal((await data.getApplication(systemActor, { id }))?.status, "awaiting_join");
  await data.setJoinState(systemActor, { id, status: "unclaimed", now: "2026-09-21T00:01:00Z" });
  assert.equal((await data.getApplication(systemActor, { id }))?.status, "unclaimed");
  assert.equal((await data.listDueApplications(systemActor, { now: "2026-09-22T00:00:00Z" })).length, 0);
  database.close();
});

test("authorized reviewers cannot review or decide their own applications", async () => {
  const { database, d1 } = openMigratedDatabase();
  const selfOfficerActor: Actor = { member_id: "self-officer" };
  const selfGmActor: Actor = { member_id: "self-gm" };

  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("self-officer", "Self Officer", "officer", '["recruitment"]', "2026-09-01T00:00:00Z");
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("self-gm", "Self GM", "gm", "[]", "2026-09-01T00:00:00Z");

  const data = createApplicationData(d1);

  const submitSelfApplication = async (
    token: string,
    discordUserId: string,
    receiptToken: string,
  ): Promise<number> => {
    const submission = await submitDraft(data, {
      token,
      discordUserId,
      discordUsername: discordUserId,
      receiptToken,
      now: "2026-09-14T00:10:00Z",
    });

    return submission.application.id;
  };

  const cases = [
    [selfOfficerActor, await submitSelfApplication("draft-self-officer", "self-officer", "receipt-self-officer")],
    [selfGmActor, await submitSelfApplication("draft-self-gm", "self-gm", "receipt-self-gm")],
  ] as const;

  for (const [actor, applicationId] of cases) {
    assert.equal(await data.canReviewApplication(actor, { id: applicationId }), false);
    await assert.rejects(
      data.saveHumanReview(actor, {
        id: applicationId,
        scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
        reason: "Self-review is not allowed.",
        now: "2026-09-14T00:11:00Z",
      }),
      /not authorized/,
    );

    database
      .prepare(
        "INSERT INTO application_human_reviews (application_id, officer_id, scores, reason, reviewed_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        applicationId,
        actor.member_id,
        '{"role":3,"judgment":3,"reliability":3,"conduct":3,"fit":3}',
        "Legacy self-review",
        "2026-09-14T00:12:00Z",
      );
    assert.equal(await data.hasHumanReview(actor, { id: applicationId }), false);
    assert.equal(
      await data.decideApplication(actor, {
        id: applicationId,
        decision: "accepted",
        reason: "Legacy self-review must not authorize this decision.",
        message: "No",
        now: "2026-09-14T00:13:00Z",
      }),
      false,
    );
    assert.equal(database.prepare("SELECT status FROM applications WHERE id = ?").get(applicationId)?.status, "open");
  }

  database.close();
});

test("acceptance preserves active authority and resets inactive members to trial", async () => {
  const { database, d1 } = openMigratedDatabase();
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("reviewer", "Recruiter", "officer", '["recruitment"]', "2026-09-01T00:00:00Z");
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("active-gm", "Active GM", "gm", '["leadership"]', "2026-01-01T00:00:00Z");
  database
    .prepare(
      "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run("former-officer", "Former Officer", "officer", '["recruitment"]', "2026-01-01T00:00:00Z", "2026-09-10T00:00:00Z");

  const data = createApplicationData(d1);

  const submit = async (token: string, userId: string, receiptToken: string): Promise<number> => {
    const submission = await submitDraft(data, {
      token,
      discordUserId: userId,
      discordUsername: userId,
      receiptToken,
      now: "2026-09-14T00:10:00Z",
    });

    return submission.application.id;
  };

  const activeApplication = await submit("draft-active", "active-gm", "receipt-active");
  await data.saveHumanReview(reviewerActor, {
    id: activeApplication,
    scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
    reason: "Active authority remains intact.",
    now: "2026-09-14T00:11:00Z",
  });
  assert.equal(
    await data.decideApplication(reviewerActor, {
      id: activeApplication,
      decision: "accepted",
      reason: "Accept active member.",
      message: "Welcome back.",
      now: "2026-09-14T00:12:00Z",
    }),
    true,
  );

  const inactiveApplication = await submit("draft-inactive", "former-officer", "receipt-inactive");
  await data.saveHumanReview(reviewerActor, {
    id: inactiveApplication,
    scores: { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 },
    reason: "Former authority must not be restored.",
    now: "2026-09-14T00:13:00Z",
  });
  assert.equal(
    await data.decideApplication(reviewerActor, {
      id: inactiveApplication,
      decision: "accepted",
      reason: "Accept as a new trial member.",
      message: "Welcome to the trial.",
      now: "2026-09-14T00:14:00Z",
    }),
    true,
  );

  const active = database
    .prepare("SELECT rank, duties, left_at FROM members WHERE id = ?")
    .get("active-gm");

  assert.equal(active?.rank, "gm");
  assert.equal(active?.duties, '["leadership"]');
  assert.equal(active?.left_at, null);

  const inactive = database
    .prepare("SELECT rank, duties, left_at FROM members WHERE id = ?")
    .get("former-officer");

  assert.equal(inactive?.rank, "trial");
  assert.equal(inactive?.duties, "[]");
  assert.equal(inactive?.left_at, null);
  database.close();
});

test("awaiting joins become unclaimed and are purged only after retention windows", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);

  const submission = await submitDraft(data, {
    token: "draft-retention",
    discordUserId: "retention-user",
    discordUsername: "Retention",
    receiptToken: "receipt-retention",
    now: "2026-09-14T00:01:00Z",
  });

  await data.setJoinState(systemActor, {
    id: submission.application.id,
    status: "awaiting_join",
    now: "2026-09-14T00:01:00Z",
  });
  assert.equal(
    (await data.listDueApplications(systemActor, { now: "2026-09-14T00:06:00Z" })).length,
    1,
  );
  assert.equal(
    await data.markUnclaimed(systemActor, {
      id: submission.application.id,
      now: "2026-09-21T00:01:00Z",
    }),
    true,
  );
  assert.equal(
    (await data.listDueForPurge(systemActor, { now: "2026-10-20T00:01:00Z" })).length,
    0,
  );
  assert.equal(
    (await data.listDueForPurge(systemActor, { now: "2026-10-21T00:01:00Z" })).length,
    1,
  );
  assert.equal(
    await data.purgeApplication(systemActor, {
      id: submission.application.id,
      now: "2026-10-21T00:02:00Z",
    }),
    true,
  );
  assert.equal(await data.getApplication(systemActor, { id: submission.application.id }), null);
  database.close();
});

test("a draft sent to Discord sign-in waits a day, and a late return can sign in again", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const { revision } = await completeDraft(data, "draft-late-return", "2026-09-14T00:00:00Z");

  const later = await data.getDraft(systemActor, { token: "draft-late-return", now: "2026-09-14T20:00:00Z" });
  assert.equal(later?.expires_at, "2026-09-15T00:00:00.000Z");

  assert.equal(await data.consumeOAuth(systemActor, { stateHash: "consent:draft-late-return", token: "draft-late-return", now: "2026-09-14T20:00:00Z" }), null);
  assert.equal(await data.beginOAuth(systemActor, {
    stateHash: "late:draft-late-return", token: "draft-late-return", revision, now: "2026-09-14T20:00:00Z",
    consent: true, lootPolicyAgreement: true, lootPolicyVersion: "0.4", addonAgreement: true,
  }), true);
  assert.deepEqual(await data.consumeOAuth(systemActor, { stateHash: "late:draft-late-return", token: "draft-late-return", now: "2026-09-14T20:05:00Z" }), { revision });

  assert.equal(await data.getDraft(systemActor, { token: "draft-late-return", now: "2026-09-15T20:00:01Z" }), null);
  database.close();
});

test("saveApplicantAnswer records a notice job even before the officer review thread exists", async () => {
  const { database, d1 } = openMigratedDatabase();
  const data = createApplicationData(d1);
  const now = "2026-09-14T00:00:00Z";
  const draft = await completeDraft(data, "draft-answer-no-review-thread", now);

  const submission = await data.submitApplication(systemActor, {
    token: "draft-answer-no-review-thread",
    revision: draft.revision,
    discordUserId: "answer-user",
    discordUsername: "Applicant",
    receiptToken: "receipt-answer-no-review-thread",
    now: "2026-09-14T00:01:00Z",
  });

  assert.ok(submission);
  assert.equal(submission.application.review_thread_id, null);

  database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (41, ?, 'ask-before-review-thread', 'reviewer', 'What times fit best?', '700000000000000041', ?)
  `).run(submission.application.id, "2026-09-14T00:02:00Z");

  assert.equal(
    await data.saveApplicantAnswer(systemActor, {
      id: submission.application.id,
      questionIds: [41],
      answer: "Evenings after 7pm.",
      now: "2026-09-14T00:05:00Z",
    }),
    true,
  );

  assert.equal(
    await data.saveApplicantAnswer(systemActor, {
      id: submission.application.id,
      questionIds: [41],
      answer: "Evenings after 7pm.",
      now: "2026-09-14T00:06:00Z",
    }),
    false,
  );

  const notices = database.prepare(`
    SELECT job_key, state, attempts, payload
    FROM jobs
    WHERE kind = 'application_answer_notify'
  `).all();

  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.["job_key"], `application:${submission.application.id}:answer:41`);
  assert.equal(notices[0]?.["state"], "created");
  assert.equal(notices[0]?.["attempts"], 0);
  assert.equal(notices[0]?.["payload"], JSON.stringify({ application_id: submission.application.id, questions: [41] }));
  database.close();
});
