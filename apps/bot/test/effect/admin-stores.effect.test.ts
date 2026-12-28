import { SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { AdminCallStore } from "../../src/stores/admin-call-store.ts";
import { AdminHistoryStore } from "../../src/stores/admin-history-store.ts";
import { AdminPlanStore } from "../../src/stores/admin-plan-store.ts";
import { AdminStore } from "../../src/stores/admin-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";

const NOW = "2026-10-05T02:00:00.000Z";

const LATER = "2026-10-05T02:10:00.000Z";

const OFFICER = "400000000000000001";

const MEMBER = "400000000000000002";

const NEW_MEMBER = "400000000000000003";

const CHANNEL = "820000000000000000";

const REQUEST = "500000000000000001";

const UNDO_REQUEST = "500000000000000002";

const TOKEN = "worker-token-1";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/AdminStoresTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Officer', 'officer', 0, '[]', ?)").run(OFFICER, NOW);
        database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Rowan', 'trial', 0, '[]', ?)").run(MEMBER, NOW);
        database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Rowan', 'Storm', 'warrior', 'arms', 'melee', 1)").run(MEMBER);
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'req', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, LATER);
        database.prepare("UPDATE discord_admin_lock SET token = ?, lease_until = ? WHERE id = 1").run(TOKEN, Date.parse(LATER));

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("AdminPlanStore", suite => {
  suite.effect("reads aliases, ranks, roster rows, main characters, and overrides with exact counts", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* AdminPlanStore;

      assert.strictEqual(store.supportsBatch, true);

      const aliases = yield* store.listMemberAliases();
      assert.strictEqual(aliases.length, 3);

      const rank = yield* store.readActiveMemberRank(MEMBER);
      assert.strictEqual(rank, "trial");
      assert.strictEqual(yield* store.readActiveMemberRank(NEW_MEMBER), null);

      const roster = yield* store.readMemberRoster(MEMBER);
      assert.deepStrictEqual(roster, {
        status: "active",
        row: { id: MEMBER, display_name: "Rowan", rank: "trial", founding: 0, duties: "[]", left_at: null },
      });
      assert.strictEqual(yield* store.readMemberRoster(NEW_MEMBER), null);

      const mains = yield* store.listActiveMainCharacters(MEMBER);
      assert.strictEqual(mains.length, 1);
      const [firstMain] = mains;

      if (firstMain === undefined) assert.fail("Expected one main character.");
      assert.deepStrictEqual(yield* firstMain, { id: 1, class: "warrior", spec: "arms", role: "melee" });
      assert.deepStrictEqual(yield* store.listActiveMainCharacters(NEW_MEMBER), []);

      const noOverride = yield* store.hasRoleOverride(MEMBER);
      assert.strictEqual(noOverride, false);

      database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, '1', 'give', ?, ?)").run(MEMBER, OFFICER, NOW);
      assert.strictEqual(yield* store.hasRoleOverride(MEMBER), true);

      const exists = yield* store.memberExists(MEMBER);
      assert.strictEqual(exists, true);
      assert.strictEqual(yield* store.memberExists(NEW_MEMBER), false);

      const activeRoster = yield* store.readActiveMemberRoster(MEMBER);
      assert.deepStrictEqual(activeRoster, { id: MEMBER, display_name: "Rowan", rank: "trial", founding: 0, duties: "[]" });
      assert.strictEqual(yield* store.readActiveMemberRoster(NEW_MEMBER), null);
    }));

  suite.effect("preserves departed precedence, per-row main decoding, and exact decode operation labels", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;

      const queryDb = (sql: string): D1Database => ({
        prepare() {
          const statement = d1.prepare(sql);

          return {
            bind() { return statement; },
            first: statement.first.bind(statement),
            all: statement.all.bind(statement),
            run: statement.run.bind(statement),
          };
        },
      });

      const departedWithBadFields = yield* Effect.flatMap(AdminPlanStore, s => s.readMemberRoster(MEMBER)).pipe(
        Effect.provide(AdminPlanStore.layer(queryDb("SELECT 'bad' AS id, 'Old' AS display_name, 'invalid_rank' AS rank, 9 AS founding, '[]' AS duties, '2026-10-05T02:00:00.000Z' AS left_at"))),
      );

      assert.deepStrictEqual(departedWithBadFields, { status: "departed" });

      const badRankExit = yield* Effect.exit(
        Effect.flatMap(AdminPlanStore, s => s.readMemberRoster(MEMBER)).pipe(
          Effect.provide(AdminPlanStore.layer(queryDb(`SELECT '${MEMBER}' AS id, 'Rowan' AS display_name, 'invalid_rank' AS rank, 0 AS founding, '[]' AS duties, NULL AS left_at`))),
        ),
      );

      expectD1Failure(badRankExit, "discord-admin-plan.decodeRoster");

      const badFoundingExit = yield* Effect.exit(
        Effect.flatMap(AdminPlanStore, s => s.readActiveMemberRoster(MEMBER)).pipe(
          Effect.provide(AdminPlanStore.layer(queryDb(`SELECT '${MEMBER}' AS id, 'Rowan' AS display_name, 'raider' AS rank, 2 AS founding, '[]' AS duties`))),
        ),
      );

      expectD1Failure(badFoundingExit, "discord-admin-plan.decodeRoster");

      const multipleMains = yield* Effect.flatMap(AdminPlanStore, s => s.listActiveMainCharacters(MEMBER)).pipe(
        Effect.provide(AdminPlanStore.layer(queryDb("SELECT 1 AS id, 'warrior' AS class, 'arms' AS spec, 'melee' AS role UNION ALL SELECT 'not-an-int', 'mage', 'frost', 'ranged'"))),
      );

      const [firstMulti, secondMulti] = multipleMains;

      assert.strictEqual(multipleMains.length, 2);

      if (firstMulti === undefined || secondMulti === undefined) assert.fail("Expected two main characters.");
      assert.strictEqual(Exit.isSuccess(yield* Effect.exit(firstMulti)), true);
      expectD1Failure(yield* Effect.exit(secondMulti), "discord-admin-plan.decodeMainCharacter");

      const singleBadMain = yield* Effect.flatMap(AdminPlanStore, s => s.listActiveMainCharacters(MEMBER)).pipe(
        Effect.provide(AdminPlanStore.layer(queryDb("SELECT 1.5 AS id, 'mage' AS class, 'frost' AS spec, 'ranged' AS role"))),
      );

      const [onlyBadMain] = singleBadMain;

      assert.strictEqual(singleBadMain.length, 1);

      if (onlyBadMain === undefined) assert.fail("Expected one main character.");
      expectD1Failure(yield* Effect.exit(onlyBadMain), "discord-admin-plan.decodeMainCharacter");
    }));

  suite.effect("commits and rolls back commitRosterChange across all owner change kinds in one batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* AdminPlanStore;
      const writer = { token: TOKEN };

      const seedStep = (step: number) => {
        database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES (?, ?, 'running')").run(REQUEST, step);
        database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, ?, 0, '{}', 0, 'prepared', ?, 'op', ?)").run(REQUEST, step, TOKEN, NOW);
      };

      const before = { id: MEMBER, rank: "trial", founding: 0, duties: "[]" };

      seedStep(0);
      seedStep(1);
      seedStep(2);
      seedStep(3);

      database.exec("CREATE TRIGGER abort_effect_last BEFORE UPDATE ON discord_admin_effects BEGIN SELECT RAISE(ABORT, 'abort last'); END");

      const abortedCreate = yield* Effect.exit(store.commitRosterChange({
        message: REQUEST,
        step: 0,
        writer,
        updatedAt: NOW,
        change: { kind: "member_create", id: NEW_MEMBER, displayName: "Newbie", officer: OFFICER, now: NOW },
      }));

      expectD1Failure(abortedCreate, "admin-plan.commitRosterChange");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = ?").get(NEW_MEMBER)?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ? AND step = 0").get(REQUEST)?.["state"], "running");

      const abortedRank = yield* Effect.exit(store.commitRosterChange({
        message: REQUEST,
        step: 1,
        writer,
        updatedAt: NOW,
        change: { kind: "rank", before, rank: "raider", founding: 1, officer: OFFICER, now: NOW },
      }));

      expectD1Failure(abortedRank, "admin-plan.commitRosterChange");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");

      const abortedDuty = yield* Effect.exit(store.commitRosterChange({
        message: REQUEST,
        step: 2,
        writer,
        updatedAt: NOW,
        change: { kind: "duty", before, duties: '["loot"]' },
      }));

      expectD1Failure(abortedDuty, "admin-plan.commitRosterChange");
      assert.strictEqual(database.prepare("SELECT duties FROM members WHERE id = ?").get(MEMBER)?.["duties"], "[]");

      const abortedChar = yield* Effect.exit(store.commitRosterChange({
        message: REQUEST,
        step: 3,
        writer,
        updatedAt: NOW,
        change: {
          kind: "character",
          before,
          prior: { id: 1, class: "warrior", spec: "arms", role: "melee" },
          next: { id: 1, class: "warrior", spec: "protection", role: "tank" },
        },
      }));

      expectD1Failure(abortedChar, "admin-plan.commitRosterChange");
      assert.strictEqual(database.prepare("SELECT role FROM characters WHERE id = 1").get()?.["role"], "melee");

      database.exec("DROP TRIGGER abort_effect_last");

      const stale = yield* store.commitRosterChange({
        message: REQUEST,
        step: 1,
        writer: { token: "wrong" },
        updatedAt: NOW,
        change: { kind: "rank", before, rank: "raider", founding: 0, officer: OFFICER, now: NOW },
      });

      assert.strictEqual(stale, "not_applied");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");

      const committed = yield* store.commitRosterChange({
        message: REQUEST,
        step: 1,
        writer,
        updatedAt: LATER,
        change: { kind: "rank", before, rank: "raider", founding: 1, officer: OFFICER, now: NOW },
      });

      assert.strictEqual(committed, "committed");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "raider");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ? AND step = 1").get(REQUEST)?.["state"], "done");
      assert.strictEqual(database.prepare("SELECT done FROM discord_admin_effects WHERE message_id = ? AND step = 1").get(REQUEST)?.["done"], 1);

      const noBatch = AdminPlanStore.layer({ prepare: query => d1.prepare(query) });

      const noBatchResult = yield* Effect.flatMap(AdminPlanStore, s => s.commitRosterChange({
        message: REQUEST,
        step: 0,
        writer,
        updatedAt: NOW,
        change: { kind: "duty", before, duties: "[]" },
      })).pipe(Effect.provide(noBatch));

      assert.strictEqual(noBatchResult, "batch_required");

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(AdminPlanStore, s => s.readActiveMemberRank(MEMBER)).pipe(Effect.provide(AdminPlanStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "admin-plan.readActiveMemberRank").cause, fault);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("AdminStore", suite => {
  suite.effect("rolls back completeStep, completeUndoStep, settleApplied, and settleFailed on last-statement trigger abort", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* AdminStore;
      const writer = { token: TOKEN };

      database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES (?, 0, 'running')").run(REQUEST);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, '{\"kind\":\"fields\"}', 1, 'applied', ?, 'op0', ?)").run(REQUEST, TOKEN, NOW);
      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'undo', ?, '2026-10-05')").run(UNDO_REQUEST, OFFICER, CHANNEL, NOW);
      database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, undo_of, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?, ?)").run(UNDO_REQUEST, OFFICER, CHANNEL, REQUEST, NOW, LATER);

      database.exec("CREATE TRIGGER abort_outbox_last BEFORE INSERT ON audit_outbox BEGIN SELECT RAISE(ABORT, 'abort outbox'); END");

      const entry = { requestId: REQUEST, step: 0, kind: "change" as const, result: "applied" as const, line: "line" };

      const abortedStep = yield* Effect.exit(store.completeStep({ messageId: REQUEST, step: 0, resource: "r1", entry, now: NOW }));
      expectD1Failure(abortedStep, "admin.completeStep");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ? AND step = 0").get(REQUEST)?.["state"], "running");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 0);

      const undoEntry = { requestId: UNDO_REQUEST, step: 0, kind: "undo" as const, result: "applied" as const, line: "undo" };
      const abortedUndoStep = yield* Effect.exit(store.completeUndoStep({ messageId: UNDO_REQUEST, step: 0, line: "Change 1: ok", entry: undoEntry, now: NOW, writer }));
      expectD1Failure(abortedUndoStep, "admin.completeUndoStep");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM discord_admin_steps WHERE message_id = ?").get(UNDO_REQUEST)?.["n"], 0);

      const abortedApplied = yield* Effect.exit(store.settleApplied({ messageId: REQUEST, result: "Done", now: NOW, entries: [entry] }));
      expectD1Failure(abortedApplied, "admin.settleApplied");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.["state"], "applying");

      const abortedUndoApplied = yield* Effect.exit(store.settleApplied({ messageId: UNDO_REQUEST, result: "Undid", now: NOW, entries: [undoEntry], writer }));
      expectD1Failure(abortedUndoApplied, "admin.settleApplied");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(UNDO_REQUEST)?.["state"], "applying");

      database.exec("DROP TRIGGER abort_outbox_last");

      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 1, 0, '{}', 0, 'sending', ?, 'op1', ?)").run(REQUEST, TOKEN, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 1, 1, '{}', 0, 'prepared', ?, 'op2', ?)").run(REQUEST, TOKEN, NOW);
      database.exec("CREATE TRIGGER abort_effect_failed_last BEFORE UPDATE ON discord_admin_effects WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'abort fail last'); END");

      const failedEntry = { requestId: REQUEST, step: 1, kind: "change" as const, result: "uncertain" as const, line: "uncertain" };
      const abortedFailed = yield* Effect.exit(store.settleFailed({ messageId: REQUEST, result: "Stopped", now: LATER, writer, entries: [failedEntry], markFailures: true }));
      expectD1Failure(abortedFailed, "admin.settleFailed");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.["state"], "applying");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 0").get(REQUEST)?.["state"], "sending");

      database.exec("DROP TRIGGER abort_effect_failed_last");

      const completedStep = yield* store.completeStep({ messageId: REQUEST, step: 0, resource: "r1", entry, now: NOW, writer });
      assert.strictEqual(completedStep, "completed");

      const settledFailed = yield* store.settleFailed({ messageId: REQUEST, result: "Stopped", now: LATER, writer, entries: [failedEntry], markFailures: true });
      assert.strictEqual(settledFailed, "completed");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.["state"], "failed");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 0").get(REQUEST)?.["state"], "uncertain");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 1").get(REQUEST)?.["state"], "failed");

      const noBatch = AdminStore.layer({ prepare: query => d1.prepare(query) });
      assert.strictEqual(yield* Effect.map(AdminStore, s => s.supportsBatch).pipe(Effect.provide(noBatch)), false);
      assert.strictEqual(yield* Effect.flatMap(AdminStore, s => s.completeStep({ messageId: REQUEST, step: 0, resource: null, entry: null, now: NOW })).pipe(Effect.provide(noBatch)), "batch_required");
      assert.strictEqual(yield* Effect.flatMap(AdminStore, s => s.completeUndoStep({ messageId: UNDO_REQUEST, step: 0, line: "x", entry: undoEntry, now: NOW, writer })).pipe(Effect.provide(noBatch)), "batch_required");
      assert.strictEqual(yield* Effect.flatMap(AdminStore, s => s.settleApplied({ messageId: REQUEST, result: "Done", now: NOW, entries: [] })).pipe(Effect.provide(noBatch)), "batch_required");
      assert.strictEqual(yield* Effect.flatMap(AdminStore, s => s.settleFailed({ messageId: REQUEST, result: "Stopped", now: NOW, entries: [], markFailures: false })).pipe(Effect.provide(noBatch)), "batch_required");

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(AdminStore, s => s.readRequest(REQUEST)).pipe(Effect.provide(AdminStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "admin.readRequest").cause, fault);

      assert.strictEqual(yield* store.lockOwned(TOKEN, Date.parse(NOW)), true);
      assert.strictEqual(yield* store.lockOwned("wrong", Date.parse(NOW)), false);
      assert.strictEqual(yield* store.lockOwned(TOKEN, Date.parse(LATER)), false);

      const cmdId = "500000000000000099";
      yield* store.insertOfficerCommandRequest({ messageId: cmdId, actorId: OFFICER, channelId: CHANNEL, text: "/discord access", now: NOW, requestDay: "2026-10-05", replyId: `discord-admin:${cmdId}` });
      assert.strictEqual(database.prepare("SELECT reason FROM bot_requests WHERE message_id = ?").get(cmdId)?.["reason"], "discord_admin");
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("AdminCallStore", suite => {
  suite.effect("records calls, settles facts, rolls back closeFailedStep on last-statement trigger abort, and skips missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* AdminCallStore;
      const writer = { token: TOKEN };

      yield* store.insertCall({ requestId: REQUEST, callId: "c1", firstStep: 0, steps: 2, now: NOW });

      const call = yield* store.readCall(REQUEST, "c1");
      assert.deepStrictEqual(call, { first_step: 0, steps: 2, result: null });
      assert.strictEqual(yield* store.readCallResult(REQUEST, "c1"), null);

      database.prepare("INSERT INTO discord_admin_steps (message_id, step, state, resource_id) VALUES (?, 0, 'done', 'r0')").run(REQUEST);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, '{\"kind\":\"fields\"}', 1, 'applied', ?, 'op0', ?)").run(REQUEST, TOKEN, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 1, 0, '{}', 0, 'sending', ?, 'op1', ?)").run(REQUEST, TOKEN, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 1, 1, '{}', 0, 'prepared', ?, 'op2', ?)").run(REQUEST, TOKEN, NOW);

      const facts = yield* store.readSettleFacts(REQUEST);
      assert.deepStrictEqual(facts, { doneSteps: [0], effectKinds: ["fields"] });
      assert.strictEqual(yield* store.hasOpenStepEffect(REQUEST, 1), true);
      assert.strictEqual(yield* store.hasOpenStepEffect(REQUEST, 0), false);

      database.exec("CREATE TRIGGER abort_call_outbox_last BEFORE INSERT ON audit_outbox BEGIN SELECT RAISE(ABORT, 'abort call outbox'); END");

      const entry = { requestId: REQUEST, step: 1, kind: "change" as const, result: "uncertain" as const, line: "uncertain" };
      const aborted = yield* Effect.exit(store.closeFailedStep({ messageId: REQUEST, step: 1, entry, now: LATER, writer }));
      expectD1Failure(aborted, "admin-call.closeFailedStep");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 0").get(REQUEST)?.["state"], "sending");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 1").get(REQUEST)?.["state"], "prepared");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 0);

      database.exec("DROP TRIGGER abort_call_outbox_last");

      yield* store.closeFailedStep({ messageId: REQUEST, step: 1, entry, now: LATER, writer });
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 0").get(REQUEST)?.["state"], "uncertain");
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1 AND action = 1").get(REQUEST)?.["state"], "failed");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 1);

      const noBatch = AdminCallStore.layer({ prepare: query => d1.prepare(query) });
      yield* Effect.flatMap(AdminCallStore, s => s.closeFailedStep({ messageId: REQUEST, step: 1, entry, now: LATER, writer })).pipe(Effect.provide(noBatch));

      assert.strictEqual(yield* store.finishCall({ requestId: REQUEST, callId: "c1", result: '{"ok":true}', writer: { token: "wrong" } }), false);
      assert.strictEqual(yield* store.finishCall({ requestId: REQUEST, callId: "c1", result: '{"ok":true}', writer }), true);
      assert.strictEqual(yield* store.readCallResult(REQUEST, "c1"), '{"ok":true}');

      assert.strictEqual(yield* store.settleRequest({ messageId: REQUEST, state: "applied", result: "Done", now: LATER, writer }), true);
      assert.strictEqual(database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.["state"], "applied");

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(AdminCallStore, s => s.readCall(REQUEST, "c1")).pipe(Effect.provide(AdminCallStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "admin-call.readCall").cause, fault);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("AdminHistoryStore", suite => {
  suite.effect("reads roster ranks, history, and failure receipts while filtering non-boolean ok and hiding private fields", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* AdminHistoryStore;

      const ranks = yield* store.readRosterRanks([OFFICER, MEMBER, NEW_MEMBER]);
      assert.strictEqual(ranks.length, 2);

      database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alt', 'Vale', 'mage', 'frost', 'ranged', 0)").run(MEMBER);
      database.prepare("UPDATE characters SET first_name = 'Mira', last_name = 'Vale' WHERE member_id = ? AND is_main = 1").run(MEMBER);
      const mains = yield* store.readRosterMains([OFFICER, MEMBER, NEW_MEMBER]);
      assert.strictEqual(mains.length, 2);
      assert.deepStrictEqual(mains.filter(row => row.id === MEMBER).map(row => row.character), ["Mira Vale"]);

      database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES ('820000000000000099', ?, ?)").run(OFFICER, NOW);
      database.prepare("UPDATE discord_admin_requests SET state = 'failed', completed_at = ? WHERE message_id = ?").run(NOW, REQUEST);
      database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES ('a0', ?, 0, 'change', 'failed', 'op0', 'Failed line', ?)").run(REQUEST, NOW);
      database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, 'bad', 0, 1, ?, ?)").run(REQUEST, JSON.stringify({ ok: false, changeId: REQUEST, applied: [], failedStep: "Step", error: "Reason", arguments: "secret-arg" }), NOW);
      database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, 'zero', 1, 1, ?, ?)").run(REQUEST, JSON.stringify({ ok: 0, changeId: REQUEST, applied: [], failedStep: "Step", error: "Ignored" }), NOW);
      database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, 'malformed', 2, 1, '{bad', ?)").run(REQUEST, NOW);

      const history = yield* store.readHistory(OFFICER, 8);
      assert.deepStrictEqual(history.ownDmChannels, ["820000000000000099"]);
      assert.strictEqual(history.changes.length, 1);
      assert.deepStrictEqual(history.steps, [{ requestId: REQUEST, line: "Failed line" }]);

      const receipts = yield* store.readFailureReceipts([REQUEST]);
      assert.deepStrictEqual(receipts, [{
        requestId: REQUEST,
        changeId: REQUEST,
        firstStep: 0,
        steps: 1,
        applied: 0,
        failedStep: "Step",
        error: "Reason",
        uncertain: null,
      }]);
      assert.notMatch(JSON.stringify(receipts), /secret-arg|Ignored/u);

      const OTHER_REQUEST = "500000000000000099";

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'req2', ?, '2026-10-05')").run(OTHER_REQUEST, OFFICER, CHANNEL, NOW);
      database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'failed', ?, ?)").run(OTHER_REQUEST, OFFICER, CHANNEL, NOW, LATER);

      const insertCall = database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, ?, ?, ?, ?, ?)");

      insertCall.run(OTHER_REQUEST, "mismatch", 0, 1, JSON.stringify({ ok: false, changeId: REQUEST, applied: [], failedStep: "Step", error: "Mismatch", uncertain: null }), NOW);
      insertCall.run(OTHER_REQUEST, "too-long-step", 1, 1, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: [], failedStep: "x".repeat(301), error: "Err", uncertain: 0 }), NOW);
      insertCall.run(OTHER_REQUEST, "too-long-error", 2, 1, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: [], failedStep: "Step", error: "e".repeat(1001), uncertain: 1 }), NOW);
      insertCall.run(OTHER_REQUEST, "bad-applied", 3, 1, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: ["a"], failedStep: "Step", error: "Err", uncertain: 0 }), NOW);
      insertCall.run(OTHER_REQUEST, "bad-total", 9, 2, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: [], failedStep: "Step", error: "Err", uncertain: 0 }), NOW);
      insertCall.run(OTHER_REQUEST, "bad-uncertain", 4, 1, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: [], failedStep: "Step", error: "Err", uncertain: 2 }), NOW);
      insertCall.run(OTHER_REQUEST, "valid-uncertain", 5, 2, JSON.stringify({ ok: false, changeId: OTHER_REQUEST, applied: ["step1"], failedStep: "Set member rank", error: "Refused", uncertain: 1, privateField: "hidden" }), NOW);

      const filtered = yield* store.readFailureReceipts([OTHER_REQUEST]);

      assert.deepStrictEqual(filtered, [{
        requestId: OTHER_REQUEST,
        changeId: OTHER_REQUEST,
        firstStep: 5,
        steps: 2,
        applied: 1,
        failedStep: "Set member rank",
        error: "Refused",
        uncertain: 1,
      }]);
      assert.notMatch(JSON.stringify(filtered), /hidden|Mismatch/u);
      assert.deepStrictEqual(yield* store.readFailureReceipts(["500000000000000088"]), []);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(AdminHistoryStore, s => s.readRosterRanks([OFFICER])).pipe(Effect.provide(AdminHistoryStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "admin-history.readRosterRanks").cause, fault);
    }));
});
