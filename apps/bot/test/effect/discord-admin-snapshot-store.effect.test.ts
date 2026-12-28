import { measureEffect, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { DiscordAdminSnapshotStore } from "../../src/stores/discord-admin-snapshot-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";

const NOW = "2026-10-05T02:00:00.000Z";

const LATER = "2026-10-05T02:15:00.000Z";

const OFFICER = "400000000000000001";

const MEMBER = "400000000000000002";

const CHANNEL = "820000000000000000";

const REQUEST = "500000000000000001";

const UNDO_REQUEST = "500000000000000002";

const ROLE_ID = "720000000000000001";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/DiscordAdminSnapshotTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, rank_set_by, rank_set_at, joined_at) VALUES (?, 'Officer', 'officer', 0, '[]', ?, ?, ?)").run(OFFICER, OFFICER, NOW, NOW);
        database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, rank_set_by, rank_set_at, joined_at) VALUES (?, 'Member', 'member', 0, '[]', ?, ?, ?)").run(MEMBER, OFFICER, NOW, NOW);
        database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Aria', 'Test', 'mage', 'frost', 'ranged', 1)").run(MEMBER);
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, LATER);
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'undo', ?, ?)").run(UNDO_REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(UNDO_REQUEST, OFFICER, CHANNEL, NOW, LATER);
        database.prepare("UPDATE discord_admin_lock SET token = 'worker-a', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("DiscordAdminSnapshotStore", suite => {
  suite.effect("reads member, character, and override owner rows", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* DiscordAdminSnapshotStore;

      const memberRow = yield* store.readOwnerRow({ kind: "member", id: MEMBER });

      assert.deepStrictEqual(memberRow, { rank: "member", founding: 0, duties: "[]", rank_set_by: OFFICER, rank_set_at: NOW });

      const charRow = yield* store.readOwnerRow({ kind: "character", id: "10", memberId: MEMBER });

      assert.deepStrictEqual(charRow, { class: "mage", spec: "frost", role: "ranged" });
      assert.strictEqual(yield* store.readOwnerRow({ kind: "override", memberId: MEMBER, roleId: ROLE_ID }), null);

      database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, ?, 'give', ?, ?)").run(MEMBER, ROLE_ID, OFFICER, NOW);
      const overrideRow = yield* store.readOwnerRow({ kind: "override", memberId: MEMBER, roleId: ROLE_ID });

      assert.deepStrictEqual(overrideRow, { mode: "give", set_by: OFFICER, set_at: NOW });
      assert.strictEqual(yield* store.readOwnerRow({ kind: "member", id: "missing" }), null);
      assert.strictEqual(yield* store.readOwnerRow({ kind: "character", id: "999", memberId: MEMBER }), null);

      database.prepare("UPDATE members SET rank_set_by = NULL, rank_set_at = NULL WHERE id = ?").run(MEMBER);
      assert.deepStrictEqual(yield* store.readOwnerRow({ kind: "member", id: MEMBER }), {
        rank: "member",
        founding: 0,
        duties: "[]",
        rank_set_by: null,
        rank_set_at: null,
      });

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

      const badCharExit = yield* Effect.exit(
        Effect.flatMap(DiscordAdminSnapshotStore, target => target.readOwnerRow({ kind: "character", id: "10", memberId: MEMBER })).pipe(
          Effect.provide(DiscordAdminSnapshotStore.layer(queryDb("SELECT 123 AS class, 'frost' AS spec, 'ranged' AS role"))),
        ),
      );

      assert.strictEqual(Exit.isFailure(badCharExit) && Cause.hasDies(badCharExit.cause), true);

      const badMemberExit = yield* Effect.exit(
        Effect.flatMap(DiscordAdminSnapshotStore, target => target.readOwnerRow({ kind: "member", id: MEMBER })).pipe(
          Effect.provide(DiscordAdminSnapshotStore.layer(queryDb("SELECT 'member' AS rank, 'bad' AS founding, '[]' AS duties, NULL AS rank_set_by, NULL AS rank_set_at"))),
        ),
      );

      assert.strictEqual(Exit.isFailure(badMemberExit) && Cause.hasDies(badMemberExit.cause), true);
    }));

  suite.effect("upserts prepared owner effects under the lock and tracks undo states", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* DiscordAdminSnapshotStore;
      const undoKey = { message: UNDO_REQUEST, step: 0, action: 0 };

      const stale = yield* store.upsertPreparedOwnerEffect({
        message: REQUEST,
        step: 0,
        snapshot: "{\"v\":0}",
        writer: { token: "stale" },
        now: NOW,
      });

      assert.strictEqual(stale, false);

      const created = yield* store.upsertPreparedOwnerEffect({
        message: REQUEST,
        step: 0,
        snapshot: "{\"v\":1}",
        writer: { token: "worker-a" },
        now: NOW,
      });

      assert.strictEqual(created, true);

      const updated = yield* store.upsertPreparedOwnerEffect({
        message: REQUEST,
        step: 0,
        snapshot: "{\"v\":2}",
        writer: { token: "worker-a" },
        now: LATER,
      });

      assert.strictEqual(updated, true);
      database.prepare("UPDATE discord_admin_effects SET done = 1, state = 'applied' WHERE message_id = ?").run(REQUEST);

      const afterDone = yield* store.upsertPreparedOwnerEffect({
        message: REQUEST,
        step: 0,
        snapshot: "{\"v\":3}",
        writer: { token: "worker-a" },
        now: LATER,
      });

      assert.strictEqual(afterDone, false);

      const missingUndo = yield* store.readUndoState(undoKey);

      assert.strictEqual(missingUndo, null);

      yield* store.insertUndoRunning(undoKey);

      yield* store.insertUndoRunning(undoKey);
      assert.strictEqual(yield* store.readUndoState(undoKey), "running");

      const staleMark = yield* store.markUndoDoneFenced(undoKey, { token: "stale" });

      assert.strictEqual(staleMark, false);
      assert.strictEqual(yield* store.readUndoState(undoKey), "running");

      const markedFenced = yield* store.markUndoDoneFenced(undoKey, { token: "worker-a" });

      assert.strictEqual(markedFenced, true);

      const secondUndo = { message: UNDO_REQUEST, step: 0, action: 1 };

      yield* store.insertUndoRunning(secondUndo);
      yield* store.markUndoDone(secondUndo);

      const doneActions = yield* store.listDoneUndoActions(UNDO_REQUEST, 0);

      assert.deepStrictEqual([...doneActions].sort((left, right) => left - right), [0, 1]);
    }));

  suite.effect("restores member and character owners atomically, honors fences, and rolls back on batch abort", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* DiscordAdminSnapshotStore;
      const memberUndo = { message: UNDO_REQUEST, step: 0, action: 0 };
      const charUndo = { message: UNDO_REQUEST, step: 1, action: 0 };
      const rollbackUndo = { message: UNDO_REQUEST, step: 2, action: 0 };

      yield* store.insertUndoRunning(memberUndo);
      yield* store.insertUndoRunning(charUndo);
      yield* store.insertUndoRunning(rollbackUndo);

      const mismatch = yield* store.restoreOwner({
        target: { kind: "member", id: MEMBER, before: [["rank", "trial"], ["founding", 0]] },
        expected: [["rank", "officer"], ["founding", 0]],
        key: memberUndo,
        writer: { token: "worker-a" },
      });

      assert.strictEqual(mismatch, "not_applied");
      assert.strictEqual(yield* store.readUndoState(memberUndo), "running");

      const staleLock = yield* store.restoreOwner({
        target: { kind: "member", id: MEMBER, before: [["rank", "trial"], ["founding", 0]] },
        expected: [["rank", "member"], ["founding", 0]],
        key: memberUndo,
        writer: { token: "stale" },
      });

      assert.strictEqual(staleLock, "not_applied");
      assert.strictEqual(yield* store.readUndoState(memberUndo), "running");

      const restoredMember = yield* store.restoreOwner({
        target: { kind: "member", id: MEMBER, before: [["rank", "trial"], ["founding", 0]] },
        expected: [["rank", "member"], ["founding", 0]],
        key: memberUndo,
        writer: { token: "worker-a" },
      });

      assert.strictEqual(restoredMember, "restored");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");
      assert.strictEqual(yield* store.readUndoState(memberUndo), "done");

      database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, ?, 'give', ?, ?)").run(MEMBER, ROLE_ID, OFFICER, NOW);

      const blockedChar = yield* store.restoreOwner({
        target: { kind: "character", id: "10", memberId: MEMBER, before: { class: "priest", spec: "holy", role: "healer" } },
        expected: [["class", "mage"], ["spec", "frost"], ["role", "ranged"]],
        key: charUndo,
        writer: { token: "worker-a" },
      });

      assert.strictEqual(blockedChar, "not_applied");
      database.prepare("DELETE FROM member_discord_role_overrides WHERE member_id = ?").run(MEMBER);

      const restoredChar = yield* store.restoreOwner({
        target: { kind: "character", id: "10", memberId: MEMBER, before: { class: "priest", spec: "holy", role: "healer" } },
        expected: [["class", "mage"], ["spec", "frost"], ["role", "ranged"]],
        key: charUndo,
        writer: { token: "worker-a" },
      });

      assert.strictEqual(restoredChar, "restored");
      assert.deepStrictEqual(yield* store.readOwnerRow({ kind: "character", id: "10", memberId: MEMBER }), { class: "priest", spec: "holy", role: "healer" });

      const noBatch = countD1({ prepare: query => d1.prepare(query) });

      const noBatchResult = yield* measureEffect(
        noBatch,
        Effect.flatMap(DiscordAdminSnapshotStore, target => target.restoreOwner({
          target: { kind: "member", id: MEMBER, before: [["rank", "member"]] },
          expected: [["rank", "trial"]],
          key: rollbackUndo,
          writer: { token: "worker-a" },
        })),
      ).pipe(Effect.provide(DiscordAdminSnapshotStore.layer(noBatch)));

      assert.deepStrictEqual(noBatchResult.counts, { statements: 0, batches: 0 });
      assert.strictEqual(noBatchResult.value, "batch_required");

      database.exec(`CREATE TRIGGER fail_undo_mark BEFORE UPDATE ON discord_admin_undo_effects
        WHEN NEW.step = 2
        BEGIN SELECT RAISE(ABORT, 'Synthetic restoreOwner batch abort'); END`);

      const batchExit = yield* Effect.exit(store.restoreOwner({
        target: { kind: "member", id: MEMBER, before: [["rank", "member"]] },
        expected: [["rank", "trial"]],
        key: rollbackUndo,
        writer: { token: "worker-a" },
      }));

      expectD1Failure(batchExit, "discord-admin-snapshot.restoreOwner");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");
      assert.strictEqual(yield* store.readUndoState(rollbackUndo), "running");
    }));

  suite.effect("maps sync prepare and async query failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "prepare" });
      const syncDb: D1Database = { prepare() { throw syncCause; } };

      const syncExit = yield* Effect.exit(
        Effect.flatMap(DiscordAdminSnapshotStore, target => target.readOwnerRow({ kind: "member", id: MEMBER })).pipe(
          Effect.provide(DiscordAdminSnapshotStore.layer(syncDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(syncExit, "discord-admin-snapshot.readOwnerRow").cause, syncCause);

      const asyncCause = new SyntheticFault({ stage: "first" });

      const asyncDb: D1Database = {
        prepare(query) {
          let inner = d1.prepare(query);

          return {
            bind(...values) {
              inner = inner.bind(...values);

              return this;
            },
            run: () => inner.run(),
            first: () => Promise.reject(asyncCause),
            all: <T extends object>() => inner.all<T>(),
          };
        },
      };

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(DiscordAdminSnapshotStore, target => target.readUndoState({ message: UNDO_REQUEST, step: 0, action: 0 })).pipe(
          Effect.provide(DiscordAdminSnapshotStore.layer(asyncDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "discord-admin-snapshot.readUndoState").cause, asyncCause);
    }));
});
