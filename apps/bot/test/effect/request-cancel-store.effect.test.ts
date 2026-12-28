import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RequestCancelStore } from "../../src/stores/request-cancel-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const REQUEST = "900000000000000020";

const MEMBER = "400000000000000001";

const GM = "400000000000000002";

const OTHER = "400000000000000003";

const CHANNEL = "300000000000000001";

const REPLY = "700000000000000020";

const TestCancelStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => RequestCancelStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestCancelStoreLayer, { buildPerTest: true })("RequestCancelStore", suite => {
  suite.effect("guards cancel by actor and state, keeps winning receipt, and tracks pending edits", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RequestCancelStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'GM', 'gm', ?)").run(GM, NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Other', 'raider', ?)").run(OTHER, NOW);
      database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id)
        VALUES (?, ?, 'Member', ?, 'help', ?, '2026-10-18', 'refused', 'needs_clarification', ?)`).run(REQUEST, MEMBER, CHANNEL, NOW, REPLY);
      database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
        VALUES (?, 'k', 'x', '{}', 'done', 1, '300000000000000001:700000000000000021', ?, ?)`).run(`discord-admin-card:${REQUEST}`, NOW, NOW);

      const target = yield* store.readRequest(REQUEST);

      assert.deepStrictEqual(target, { requester_id: MEMBER, state: "refused" });
      assert.strictEqual(yield* store.isActiveGm(GM), true);
      assert.strictEqual(yield* store.isActiveGm(OTHER), false);
      assert.strictEqual(yield* store.cancel(REQUEST, OTHER, NOW), false);

      const cancelled = yield* store.cancel(REQUEST, MEMBER, NOW);

      assert.strictEqual(cancelled, true);
      assert.strictEqual(yield* store.cancel(REQUEST, GM, NOW), false);

      const saved = database.prepare("SELECT state, cancelled_by, reply_id FROM bot_requests WHERE message_id = ?").get(REQUEST);

      assert.deepStrictEqual([saved?.["state"], saved?.["cancelled_by"], saved?.["reply_id"]], ["cancelled", MEMBER, REPLY]);

      const pending = yield* store.listPendingEdits(null);

      assert.strictEqual(pending.length, 1);

      const card = yield* store.readAdminCardJob(REQUEST);

      assert.deepStrictEqual(card, { state: "done", result_ref: "300000000000000001:700000000000000021" });

      yield* store.markEditDone(REQUEST);

      assert.deepStrictEqual(yield* store.listPendingEdits(REQUEST), []);
    }));
});

it.effect("maps synchronous D1 errors in RequestCancelStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(RequestCancelStore, store => store.readRequest(REQUEST)).pipe(
        Effect.provide(RequestCancelStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "request-cancel.readRequest").cause, cause);
  }));
