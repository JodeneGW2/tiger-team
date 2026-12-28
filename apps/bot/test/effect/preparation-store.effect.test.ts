import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { rejectingDb } from "../d1-fault-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { PREPARATION_POST_JOB_KIND, PreparationStore, PreparationStoreError } from "../../src/stores/preparation-store.ts";
import { PrepDraftStore } from "../../src/stores/prep-draft-store.ts";
import { RaidStore } from "../../src/stores/raid-store.ts";
import { RaidViewStore } from "../../src/stores/raid-view-store.ts";
import { SignupStore } from "../../src/stores/signup-store.ts";

const NOW = "2026-12-10T12:00:00.000Z";

const CHANNEL = "300000000000000010";

const THREAD = "300000000000000012";

const LEAD = { member_id: "lead" } as const;

const RAIDER = { member_id: "raider" } as const;

const SYSTEM = { member_id: "preparation-automation" } as const;

function seedWorld(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('gm', 'GM', 'gm', '[]', '2026-09-01T00:00:00.000Z'),
    ('lead', 'Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
    ('officer', 'Officer', 'officer', '[]', '2026-09-01T00:00:00.000Z'),
    ('raider', 'Raider', 'raider', '[]', '2026-09-01T00:00:00.000Z'),
    ('other', 'Other', 'raider', '[]', '2026-09-01T00:00:00.000Z'),
    ('social', 'Social', 'member', '[]', '2026-09-01T00:00:00.000Z'),
    ('gone', 'Gone', 'raider', '[]', '2026-09-01T00:00:00.000Z')`).run();
  database.prepare("UPDATE members SET left_at = '2026-09-10T00:00:00.000Z' WHERE id = 'gone'").run();
  database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'raider', 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1),
    (2, 'raider', 'Alpha', 'Alt', 'mage', 'frost', 'ranged', 0),
    (3, 'other', 'Beta', 'Heal', 'priest', 'holy', 'healer', 1)`).run();
  database.prepare(`INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES
    (1, '2026-12-13T02:00:00.000Z', '2026-12-13T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Hyjal'),
    (2, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Black Temple', 20, 'cancelled', 'BT')`).run();
  database.prepare(`INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES
    (1, 'Boss One', 1, 'progress'),
    (1, 'Boss Two', 2, 'progress')`).run();
  database.prepare(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
    (1, 'raider', 2, 'in', '2026-12-09T00:00:00.000Z'),
    (1, 'other', NULL, 'late', '2026-12-09T00:00:00.000Z')`).run();
  database.prepare(`INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES
    ('d1', 'Alpha Guide', 'https://example.test/a', 'public', 'kb/a'),
    ('d2', 'Member Guide', 'site', 'members', 'kb/m'),
    ('d3', 'Officer Guide', 'site', 'officers', 'kb/o')`).run();
}

layer(TestStoresLayer, { buildPerTest: true })("PreparationStore", suite => {
  suite.effect("runs reads, assignments, notes, post claims, and helper queries", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* PreparationStore;

      seedWorld(database);

      const canRaider = yield* store.canPrepare(RAIDER);
      assert.strictEqual(canRaider, true);
      assert.strictEqual(yield* store.canPrepare({ member_id: "social" }), false);

      assert.strictEqual(yield* store.isOfficer("lead"), true);
      assert.strictEqual(yield* store.isOfficer("gm"), true);
      assert.strictEqual(yield* store.isOfficer("raider"), false);
      assert.strictEqual(yield* store.readRaidLifecycle(1), "active");
      assert.strictEqual(yield* store.readRaidLifecycle(2), "cancelled");
      assert.strictEqual(yield* store.readRaidLifecycle(99), "missing");

      const assigned = yield* store.assign(LEAD, {
        raidId: 1,
        boss: "Boss One",
        memberId: "raider",
        roleText: "Interrupt first cast",
        threadId: THREAD,
        interactionId: "int-1",
        jobId: "job-1",
        now: NOW,
      });

      assert.strictEqual(assigned, "ok");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_actions").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'job-1'").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM assignments WHERE member_id = 'raider'").get()?.["n"], 1);

      const duplicate = yield* store.assign(LEAD, {
        raidId: 1,
        boss: "Boss One",
        memberId: "raider",
        roleText: "Interrupt first cast",
        threadId: THREAD,
        interactionId: "int-1",
        jobId: "job-1",
        now: NOW,
      });

      assert.strictEqual(duplicate, "duplicate");

      assert.strictEqual(yield* store.assign(RAIDER, { raidId: 1, boss: "Boss One", memberId: "raider", roleText: "Tank", threadId: THREAD, interactionId: "int-2", jobId: "job-2", now: NOW }), "not_allowed");
      assert.strictEqual(yield* store.assign(LEAD, { raidId: 2, boss: "Boss One", memberId: "raider", roleText: "Tank", threadId: THREAD, interactionId: "int-3", jobId: "job-3", now: NOW }), "no_raid");
      assert.strictEqual(yield* store.assign(LEAD, { raidId: 1, boss: "Missing", memberId: "raider", roleText: "Tank", threadId: THREAD, interactionId: "int-4", jobId: "job-4", now: NOW }), "not_found");
      assert.strictEqual(yield* store.assign(LEAD, { raidId: 1, boss: "Boss One", memberId: "social", roleText: "Tank", threadId: THREAD, interactionId: "int-5", jobId: "job-5", now: NOW }), "not_member");
      assert.strictEqual(yield* store.assign(LEAD, { raidId: 1, boss: "Boss One", memberId: "officer", roleText: "Tank", threadId: THREAD, interactionId: "int-6", jobId: "job-6", now: NOW }), "not_rostered");
      assert.strictEqual(yield* store.assign(LEAD, { raidId: 1, boss: " ", memberId: "raider", roleText: "Tank", threadId: THREAD, interactionId: "int-7", jobId: "job-7", now: NOW }), "not_found");

      const ownBoss = yield* store.findOwnBoss(RAIDER, "Boss One", NOW);
      assert.deepStrictEqual(ownBoss, { raid_id: 1, boss: "Boss One", thread_id: THREAD });

      const list = yield* store.listAssignments(RAIDER, 1, "Boss One");
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0]?.message_id, null);

      const readyOk = yield* store.markReady(RAIDER, 1, "Boss One", NOW);
      assert.strictEqual(readyOk, "ok");
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "duplicate");
      assert.strictEqual(yield* store.markReady({ member_id: "other" }, 1, "Boss One", NOW), "no_plan");
      assert.strictEqual(yield* store.markReady({ member_id: "social" }, 1, "Boss One", NOW), "not_member");

      assert.strictEqual((yield* store.listKnowledgeDocuments(RAIDER)).length, 2);
      assert.strictEqual((yield* store.listKnowledgeDocuments(LEAD)).length, 3);
      assert.strictEqual((yield* store.listKnowledgeDocuments({ member_id: "gone" })).length, 0);

      const claimed = yield* store.claimPost(SYSTEM, {
        key: "preparation:post:brief:1",
        payload: JSON.stringify({ target: "brief" }),
        now: NOW,
        leaseMs: 120_000,
      });

      assert.strictEqual(claimed.claimed, true);

      const busy = yield* store.claimPost(SYSTEM, {
        key: "preparation:post:brief:1",
        payload: JSON.stringify({ target: "brief" }),
        now: NOW,
        leaseMs: 120_000,
      });

      assert.strictEqual(busy.claimed, false);

      const updated = yield* store.updatePostState(SYSTEM, {
        id: claimed.job.id,
        attempt: 1,
        fromState: "running",
        toState: "posting",
        payload: JSON.stringify({ target: "brief" }),
        now: NOW,
      });

      assert.strictEqual(updated?.state, "posting");

      const briefCommit = yield* store.commitBriefPost(SYSTEM, {
        jobId: claimed.job.id,
        attempt: 1,
        raidId: 1,
        channelId: CHANNEL,
        messageId: "501",
        briefUrl: "https://discord.test/501",
        docLinksJson: JSON.stringify(["https://example.test/a"]),
        now: NOW,
      });

      assert.strictEqual(briefCommit, true);
      assert.deepStrictEqual(yield* store.readStoredBrief(1), { channel_id: CHANNEL, message_id: "501", brief_url: "https://discord.test/501" });
      assert.deepStrictEqual((yield* store.getBrief(RAIDER, 1))?.doc_links, ["https://example.test/a"]);

      const bossOne = yield* store.claimPost(SYSTEM, { key: "preparation:post:boss:1:Boss One", payload: JSON.stringify({ target: "boss" }), now: NOW, leaseMs: 120_000 });

      const bossCommit = yield* store.commitBossPost(SYSTEM, {
        jobId: bossOne.job.id,
        attempt: 1,
        raidId: 1,
        boss: "Boss One",
        channelId: CHANNEL,
        threadId: THREAD,
        messageId: "502",
        now: NOW,
      });

      assert.strictEqual(bossCommit, true);
      assert.deepStrictEqual(yield* store.readStoredBoss(1, "Boss One"), { thread_id: THREAD, message_id: "502" });
      assert.deepStrictEqual(yield* store.listStoredBosses(1), [{ boss: "Boss One", thread_id: THREAD, message_id: "502" }]);
      assert.strictEqual((yield* store.listPostJobsForRaid("preparation:post:brief:1", "preparation:post:boss:1:")).length, 2);
      assert.deepStrictEqual(yield* store.findBossForThread(RAIDER, THREAD), { raid_id: 1, boss: "Boss One", thread_id: THREAD });
      assert.strictEqual((yield* store.getBoss(RAIDER, 1, "Boss One"))?.message_id, "502");
      assert.deepStrictEqual(yield* store.readAssignedMemberName(1, "raider"), { display_name: "Raider", character_name: "Alpha Alt" });
      assert.deepStrictEqual(yield* store.readAssignmentMessage(1, "Boss One", "raider"), {
        channel_id: CHANNEL,
        member_id: "raider",
        display_name: "Raider",
        role_text: "Interrupt first cast",
        thread_id: THREAD,
        message_id: "502",
      });
      assert.deepStrictEqual(yield* store.listBossAssignmentMessages(1, "Boss One"), [
        { display_name: "Raider", character_name: "Alpha Alt", role_text: "Interrupt first cast" },
      ]);

      const bossTwo = yield* store.claimPost(SYSTEM, { key: "preparation:post:boss:1:Boss Two", payload: JSON.stringify({ target: "boss" }), now: NOW, leaseMs: 120_000 });
      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('preparation:post:boss:1:Boss Two', ?, 'attempt', ?)").run(CHANNEL, NOW);
      assert.strictEqual((yield* store.listPostJobsForRaid("preparation:post:brief:1", "preparation:post:boss:1:")).find(row => row.job_key === "preparation:post:boss:1:Boss Two")?.has_attempt, 1);
      assert.strictEqual(yield* store.discardPost(SYSTEM, { id: bossTwo.job.id, attempt: 1 }), false);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:boss:1:Boss Two'").get()?.["n"], 1);
      database.prepare("DELETE FROM post_once_attempts WHERE job_key = 'preparation:post:boss:1:Boss Two'").run();
      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('preparation:post:boss:1:Boss Two', ?, 'legacy', ?)").run(CHANNEL, NOW);
      assert.strictEqual((yield* store.listPostJobsForRaid("preparation:post:brief:1", "preparation:post:boss:1:")).find(row => row.job_key === "preparation:post:boss:1:Boss Two")?.has_attempt, 0);
      assert.strictEqual(yield* store.discardPost(SYSTEM, { id: bossTwo.job.id, attempt: 1 }), true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:boss:1:Boss Two'").get()?.["n"], 0);

      const note = database.prepare("INSERT INTO notes (author_id, body, created_at, expires_at) VALUES ('raider', ?, ?, ?)");
      note.run("expired", NOW, "2028-01-01T00:00:00.000Z");
      note.run("active", NOW, "2028-01-01T00:00:01.000Z");
      yield* store.purgeExpired("2028-01-01T00:00:00.000Z");
      assert.deepStrictEqual(database.prepare("SELECT body FROM notes").all().map(row => row["body"]), ["active"]);
    }));

  suite.effect("rolls back each batch on trigger abort and maps D1 and validation failures", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* PreparationStore;

      seedWorld(database);

      database.exec("CREATE TRIGGER abort_assignment_insert BEFORE INSERT ON assignments BEGIN SELECT RAISE(ABORT, 'abort assignment'); END");

      const assignExit = yield* Effect.exit(store.assign(LEAD, {
        raidId: 1,
        boss: "Boss One",
        memberId: "raider",
        roleText: "Tank",
        threadId: THREAD,
        interactionId: "int-rb",
        jobId: "job-rb",
        now: NOW,
      }));

      expectD1Failure(assignExit, "preparation.assign");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_actions").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'job-rb'").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM assignments").get()?.["n"], 0);
      database.exec("DROP TRIGGER abort_assignment_insert");

      database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES
        ('jb-1', 'jb-1', '${PREPARATION_POST_JOB_KIND}', '{}', 'posting', 1, ?, ?),
        ('jbo-1', 'jbo-1', '${PREPARATION_POST_JOB_KIND}', '{}', 'posting', 1, ?, ?)`).run(NOW, NOW, NOW, NOW);

      database.exec("CREATE TRIGGER abort_job_done BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'abort done'); END");

      const briefExit = yield* Effect.exit(store.commitBriefPost(SYSTEM, {
        jobId: "jb-1",
        attempt: 1,
        raidId: 1,
        channelId: CHANNEL,
        messageId: "501",
        briefUrl: "https://discord.test/501",
        docLinksJson: "[]",
        now: NOW,
      }));

      expectD1Failure(briefExit, "preparation.commitBriefPost");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT state FROM jobs WHERE id = 'jb-1'").get()?.["state"], "posting");

      const bossExit = yield* Effect.exit(store.commitBossPost(SYSTEM, {
        jobId: "jbo-1",
        attempt: 1,
        raidId: 1,
        boss: "Boss One",
        channelId: CHANNEL,
        threadId: THREAD,
        messageId: "502",
        now: NOW,
      }));

      expectD1Failure(bossExit, "preparation.commitBossPost");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT state FROM jobs WHERE id = 'jbo-1'").get()?.["state"], "posting");
      database.exec("DROP TRIGGER abort_job_done");

      const noBatchLayer = PreparationStore.layer({ prepare: query => d1.prepare(query) });

      const noBatchExit = yield* Effect.exit(Effect.flatMap(PreparationStore, target => target.commitBossPost(SYSTEM, {
        jobId: "jbo-1",
        attempt: 1,
        raidId: 1,
        boss: "Boss One",
        channelId: CHANNEL,
        threadId: THREAD,
        messageId: "502",
        now: NOW,
      })).pipe(Effect.provide(noBatchLayer)));

      const noBatchCause = expectD1Failure(noBatchExit, "preparation.commitBossPost").cause;
      assert.ok(noBatchCause instanceof PreparationStoreError);
      assert.strictEqual(noBatchCause.code, "batch_required");

      const emptyKeyExit = yield* Effect.exit(store.claimPost(SYSTEM, { key: "", payload: "{}", now: NOW, leaseMs: 1_000 }));
      const emptyKeyCause = expectD1Failure(emptyKeyExit, "preparation.claimPost").cause;
      assert.ok(emptyKeyCause instanceof PreparationStoreError);
      assert.strictEqual(emptyKeyCause.code, "empty_post_key");

      const badLeaseExit = yield* Effect.exit(store.claimPost(SYSTEM, { key: "k", payload: "{}", now: NOW, leaseMs: 0 }));
      const badLeaseCause = expectD1Failure(badLeaseExit, "preparation.claimPost").cause;
      assert.ok(badLeaseCause instanceof PreparationStoreError);
      assert.strictEqual(badLeaseCause.code, "invalid_post_lease");

      const syncFault = new SyntheticFault({ stage: "prepare" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(PreparationStore, target => target.isOfficer("lead")).pipe(
          Effect.provide(PreparationStore.layer({ prepare() { throw syncFault; } })),
        ),
      );

      assert.strictEqual(expectD1Failure(syncExit, "preparation.isOfficer").cause, syncFault);

      const asyncFault = new SyntheticFault({ stage: "first" });

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(PreparationStore, target => target.isOfficer("lead")).pipe(
          Effect.provide(PreparationStore.layer(rejectingDb(d1, asyncFault))),
        ),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "preparation.isOfficer").cause, asyncFault);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("PrepDraftStore extensions and JobsStore.requeue", suite => {
  suite.effect("reads draft inputs, rosters, workflow state, and stall recovery rows", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const drafts = yield* PrepDraftStore;
      const jobs = yield* JobsStore;

      seedWorld(database);
      database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('other', '2026-12-12', '2026-12-14', 'work', ?)").run(NOW);

      assert.strictEqual(yield* drafts.readActiveRaidId(1), 1);
      assert.strictEqual(yield* drafts.readActiveRaidId(2), null);
      assert.strictEqual((yield* drafts.readActiveRaid(1))?.title, "Hyjal");
      assert.deepStrictEqual(yield* drafts.listRaidBosses(1), ["Boss One", "Boss Two"]);
      assert.deepStrictEqual(yield* drafts.listAbsences("2026-12-13", "2026-12-12"), [{ member_id: "other", from_date: "2026-12-12", to_date: "2026-12-14" }]);
      assert.strictEqual((yield* drafts.listKnowledgeDocSources()).length, 3);

      const signupRoster = yield* drafts.readPrepRoster(1);
      assert.deepStrictEqual(signupRoster.map(row => row.character_name), ["Beta Heal", "Alpha Alt"]);

      database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('p1', 1, 'lead', 'confirmed', '2026-12-20T00:00:00.000Z', ?, 'lead', ?)").run(NOW, NOW);
      database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p1', 1, 'raider', 1, 'tank', 'main', 1, 'in', ?)").run(NOW);

      assert.strictEqual(yield* Effect.flatMap(RaidStore, store => store.readConfirmedProposalId(1)), "p1");
      const confirmedRoster = yield* drafts.readPrepRoster(1);
      assert.deepStrictEqual(confirmedRoster.map(row => [row.character_name, row.role]), [["Alpha Tank", "tank"]]);

      yield* drafts.createPending({ id: "d-ok", raidId: 1, actorId: "lead", now: NOW });
      assert.strictEqual((yield* drafts.readForStart("d-ok"))?.status, "pending");
      yield* drafts.recordWorkflowId("d-ok", "prep-d-ok");
      assert.strictEqual(database.prepare("SELECT workflow_id FROM prep_ai_drafts WHERE id = 'd-ok'").get()?.["workflow_id"], "prep-d-ok");

      yield* drafts.markReady({
        id: "d-ok",
        body: "Plan",
        bossPlansJson: "{}",
        assignedMemberIdsJson: "[]",
        removedJson: "[]",
        messageId: "801",
        now: "2026-12-10T12:01:00.000Z",
        workflowId: "prep-d-ok",
      });
      assert.strictEqual(yield* drafts.readStatus("d-ok"), "ready");

      yield* drafts.createPending({ id: "d-fail", raidId: 1, actorId: "lead", now: NOW });
      yield* drafts.markFailed("d-fail", "802", "2026-12-10T12:01:00.000Z", "prep-d-fail");
      assert.strictEqual(yield* drafts.readStatus("d-fail"), "failed");

      yield* drafts.createPending({ id: "d-stale", raidId: 1, actorId: "lead", now: "2026-12-10T11:00:00.000Z" });
      yield* drafts.createPending({ id: "d-stalled", raidId: 1, actorId: "lead", now: "2026-12-10T11:45:00.000Z" });
      yield* drafts.failStalePending(NOW, "2026-12-10T11:30:00.000Z");
      assert.strictEqual(yield* drafts.readStatus("d-stale"), "failed");

      const stalled = yield* drafts.listStalledPending("2026-12-10T11:53:00.000Z", "2026-12-10T11:35:00.000Z", 2);
      assert.deepStrictEqual(stalled.map(row => row.id), ["d-stalled"]);

      const claimed = yield* drafts.claimStalledRestart({
        id: "d-stalled",
        workflowId: "prep-d-stalled-1",
        expectedUpdatedAt: "2026-12-10T11:45:00.000Z",
        now: NOW,
      });

      assert.strictEqual(claimed, true);
      assert.strictEqual(yield* drafts.claimStalledRestart({
        id: "d-stalled",
        workflowId: "prep-d-stalled-2",
        expectedUpdatedAt: "2026-12-10T11:45:00.000Z",
        now: NOW,
      }), false);

      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, error, created_at, updated_at, finished_at) VALUES ('j-req', 'j-req', 'preparation_ask', '{}', 'running', 1, 'old', ?, ?, '2026-12-10T11:00:00.000Z')").run(NOW, NOW);
      yield* jobs.requeue({ id: "j-req", attempt: 1, now: "2026-12-10T12:05:00.000Z" });
      const row = database.prepare("SELECT state, error, updated_at, finished_at FROM jobs WHERE id = 'j-req'").get();
      assert.strictEqual(row?.["state"], "created");
      assert.strictEqual(row?.["error"], null);
      assert.strictEqual(row?.["updated_at"], "2026-12-10T12:05:00.000Z");
      assert.strictEqual(row?.["finished_at"], "2026-12-10T11:00:00.000Z");

      const fault = new SyntheticFault({ stage: "draft-read" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(PrepDraftStore, target => target.readActiveRaidId(1)).pipe(
          Effect.provide(PrepDraftStore.layer({ prepare() { throw fault; } })),
        ),
      );

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(PrepDraftStore, target => target.readActiveRaidId(1)).pipe(
          Effect.provide(PrepDraftStore.layer(rejectingDb(d1, fault))),
        ),
      );

      assert.strictEqual(expectD1Failure(syncExit, "prep-draft.readActiveRaidId").cause, fault);
      assert.strictEqual(expectD1Failure(asyncExit, "prep-draft.readActiveRaidId").cause, fault);
    }));

  suite.effect("enforces shared assignment eligibility across signup states, active membership, ready marks, and duplicate acknowledgements", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* PreparationStore;

      seedWorld(database);
      database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (1, ?, '501', 'https://discord.test/501', '[]', ?, ?)").run(CHANNEL, NOW, NOW);
      database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', ?, '502', ?, ?)").run(THREAD, NOW, NOW);
      database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at) VALUES (1, 'Boss One', 'raider', 'Interrupt 1', ?, 'lead', ?)").run(THREAD, NOW);

      for (const state of ["in", "late", "reserve"] as const) {
        database.prepare("UPDATE signups SET state = ? WHERE raid_id = 1 AND member_id = 'raider'").run(state);
        assert.strictEqual((yield* store.findOwnBoss(RAIDER, "Boss One", NOW))?.raid_id, 1);
        assert.strictEqual((yield* store.getBoss(RAIDER, 1, "Boss One"))?.role_text, "Interrupt 1");
        assert.strictEqual((yield* store.listAssignments(RAIDER, 1, "Boss One")).length, 1);
        assert.strictEqual((yield* store.listBossAssignmentMessages(1, "Boss One")).length, 1);
        assert.ok((yield* store.readAssignmentMessage(1, "Boss One", "raider")) !== null);
      }

      for (const state of ["out", "tentative"] as const) {
        database.prepare("UPDATE signups SET state = ? WHERE raid_id = 1 AND member_id = 'raider'").run(state);
        assert.strictEqual(yield* store.findOwnBoss(RAIDER, "Boss One", NOW), null);
        const boss = yield* store.getBoss(RAIDER, 1, "Boss One");
        assert.strictEqual(boss?.message_id, "502");
        assert.strictEqual(boss?.role_text, null);
        assert.strictEqual(boss?.read_at, null);
        assert.deepStrictEqual(yield* store.listAssignments(RAIDER, 1, "Boss One"), []);
        assert.deepStrictEqual(yield* store.listBossAssignmentMessages(1, "Boss One"), []);
        assert.strictEqual(yield* store.readAssignmentMessage(1, "Boss One", "raider"), null);
        assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "no_plan");
      }

      database.prepare("UPDATE signups SET state = 'reserve' WHERE raid_id = 1 AND member_id = 'raider'").run();
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "ok");
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "duplicate");

      database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND member_id = 'raider'").run();
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "no_plan");

      database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = 'raider'").run();
      assert.strictEqual(yield* store.findOwnBoss(RAIDER, "Boss One", NOW), null);
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "no_plan");

      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'raider', 2, 'in', ?)").run(NOW);
      database.prepare("UPDATE members SET left_at = ? WHERE id = 'raider'").run(NOW);
      assert.strictEqual(yield* store.listAssignments(LEAD, 1, "Boss One").pipe(Effect.map(rows => rows.length)), 0);
      assert.strictEqual(yield* store.listBossAssignmentMessages(1, "Boss One").pipe(Effect.map(rows => rows.length)), 0);
      assert.strictEqual(yield* store.markReady(RAIDER, 1, "Boss One", NOW), "not_member");
    }));

  suite.effect("demoting an assigned raider out of a raid rank hides the assignment across all stores and queues boss refresh", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const prep = yield* PreparationStore;
      const raidView = yield* RaidViewStore;
      const signups = yield* SignupStore;

      seedWorld(database);
      database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (1, ?, '501', 'https://discord.test/501', '[]', ?, ?)").run(CHANNEL, NOW, NOW);
      database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', ?, '502', ?, ?)").run(THREAD, NOW, NOW);
      database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at) VALUES (1, 'Boss One', 'raider', 'Interrupt 1', ?, 'lead', ?)").run(THREAD, NOW);

      assert.strictEqual((yield* prep.listBossAssignmentMessages(1, "Boss One")).length, 1);
      assert.ok((yield* raidView.readAssignment(1, "Boss One", "raider")) !== null);
      assert.strictEqual((yield* raidView.readPrepOverview(1, "raider")).assignments.length, 1);
      assert.strictEqual((yield* signups.readRaidCheckDetails(1, "2026-12-12", null)).assignments.length, 1);

      database.prepare("UPDATE members SET rank = 'member', rank_set_at = ? WHERE id = 'raider'").run(NOW);

      assert.deepStrictEqual(yield* prep.listAssignments(LEAD, 1, "Boss One"), []);
      assert.deepStrictEqual(yield* prep.listBossAssignmentMessages(1, "Boss One"), []);
      assert.strictEqual(yield* prep.readAssignmentMessage(1, "Boss One", "raider"), null);
      assert.strictEqual(yield* raidView.readAssignment(1, "Boss One", "raider"), null);
      assert.deepStrictEqual((yield* raidView.readPrepOverview(1, "raider")).assignments, []);
      assert.deepStrictEqual((yield* signups.readRaidCheckDetails(1, "2026-12-12", null)).assignments, []);
      assert.strictEqual(database.prepare("SELECT revision FROM preparation_assignment_refreshes WHERE raid_id = 1 AND boss = 'Boss One'").get()?.["revision"], 1);
    }));
});
