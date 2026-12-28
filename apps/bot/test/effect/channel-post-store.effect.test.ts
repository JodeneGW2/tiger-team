import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChannelPostBatchRequired, ChannelPostStore } from "../../src/stores/channel-post-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const CUTOFF = "2026-10-18T11:58:00.000Z";

const CHANNEL = "100000000000000003";

const USER = "100000000000000004";

const TestChannelPostStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => ChannelPostStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestChannelPostStoreLayer, { buildPerTest: true })("ChannelPostStore", suite => {
  suite.effect("manages drafts, claims, finalize, reopen, recovery, and member ranks", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ChannelPostStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alice', 'officer', ?)").run(USER, NOW);
      assert.strictEqual(yield* store.readActiveMemberRank(USER), "officer");
      assert.deepStrictEqual(yield* store.readActiveMemberRanks([USER]), [{ id: USER, rank: "officer" }]);

      yield* store.insertDraft({
        requestId: "req1",
        callId: "c1",
        requesterId: USER,
        targetChannelId: CHANNEL,
        targetAudience: "officers",
        content: "hello",
        pingEveryone: 0,
        previewChannelId: CHANNEL,
        createdAt: NOW,
      });

      const created = yield* store.readByCall("req1", "c1");

      assert.ok(created !== null);

      yield* store.savePreviewMessageId(created.id, "600000000000000001");
      assert.strictEqual(yield* store.updateDraftContent(created.id, "stale", "ignored"), false);
      assert.strictEqual((yield* store.readById(created.id))?.content, "hello");
      assert.strictEqual(yield* store.updateDraftContent(created.id, "hello", "updated"), true);
      assert.strictEqual((yield* store.readById(created.id))?.content, "updated");
      assert.strictEqual(yield* store.claimDraftForPost({
        id: created.id,
        actorId: USER,
        now: NOW,
        attempt: 0,
        content: "updated",
      }), true);
      assert.strictEqual(yield* store.setRecoveryReason(created.id, 1, "ambiguous_send"), true);
      assert.strictEqual(yield* store.reopenDraft(created.id, 1), true);
      assert.strictEqual((yield* store.readById(created.id))?.status, "draft");
      assert.strictEqual(yield* store.discardDraft(created.id, USER, NOW), true);
      assert.strictEqual((yield* store.readById(created.id))?.status, "discarded");

      yield* store.insertDraft({
        requestId: "req2",
        callId: "c1",
        requesterId: USER,
        targetChannelId: CHANNEL,
        targetAudience: "officers",
        content: "second",
        pingEveryone: 0,
        previewChannelId: CHANNEL,
        createdAt: "2026-10-18T11:00:00.000Z",
      });

      const second = yield* store.readByCall("req2", "c1");

      assert.ok(second !== null);

      assert.strictEqual(yield* store.claimDraftForPost({
        id: second.id,
        actorId: USER,
        now: "2026-10-18T11:00:00.000Z",
        attempt: 0,
        content: "second",
      }), true);
      assert.strictEqual((yield* store.listStalePending(CUTOFF, 50)).length, 1);
      assert.strictEqual(yield* store.claimPendingRecovery(second.id, 1, NOW, CUTOFF), true);
      assert.strictEqual(yield* store.finalizePosted(second.id, "600000000000000009"), true);
      assert.strictEqual(yield* store.hasOtherReceiptOwner("600000000000000009", created.id), true);
    }));

  suite.effect("commits markUnknownWithAlert in one batch, rolls back on failure, and rejects missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* ChannelPostStore;

      database.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, ping_everyone, status, preview_channel_id, decided_by, decided_at, attempt, claimed_at, recovery_attempts, created_at) VALUES (10, 'r10', 'c1', ?, ?, 'officers', 'x', 0, 'pending', ?, ?, ?, 1, ?, 0, ?)").run(USER, CHANNEL, CHANNEL, USER, NOW, NOW, NOW);

      const committed = yield* store.markUnknownWithAlert({
        id: 10,
        attempt: 1,
        reason: "unconfirmed",
        alertKey: "channel-post-unknown:10",
        alertLine: "review 10",
        now: NOW,
      });

      assert.strictEqual(committed, true);
      assert.strictEqual(database.prepare("SELECT status FROM channel_posts WHERE id = 10").get()?.["status"], "unknown");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'channel-post-unknown:10'").get()?.["n"], 1);

      database.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, ping_everyone, status, preview_channel_id, decided_by, decided_at, attempt, claimed_at, recovery_attempts, created_at) VALUES (11, 'r11', 'c1', ?, ?, 'officers', 'y', 0, 'pending', ?, ?, ?, 1, ?, 0, ?)").run(USER, CHANNEL, CHANNEL, USER, NOW, NOW, NOW);
      database.exec(`CREATE TRIGGER fail_bot_log_alert BEFORE INSERT ON bot_log_events
        BEGIN SELECT RAISE(ABORT, 'Synthetic unknown alert abort'); END`);

      const rollbackExit = yield* Effect.exit(store.markUnknownWithAlert({
        id: 11,
        attempt: 1,
        reason: "unconfirmed",
        alertKey: "channel-post-unknown:11",
        alertLine: "review 11",
        now: NOW,
      }));

      expectD1Failure(rollbackExit, "channel-post.markUnknownWithAlert");
      assert.strictEqual(database.prepare("SELECT status FROM channel_posts WHERE id = 11").get()?.["status"], "pending");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'channel-post-unknown:11'").get()?.["n"], 0);

      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      const missingExit = yield* Effect.exit(
        Effect.flatMap(ChannelPostStore, target => target.markUnknownWithAlert({
          id: 11,
          attempt: 1,
          reason: "unconfirmed",
          alertKey: "channel-post-unknown:11",
          alertLine: "review 11",
          now: NOW,
        })).pipe(Effect.provide(ChannelPostStore.layer(noBatch))),
      );

      const failure = expectD1Failure(missingExit, "channel-post.markUnknownWithAlert");

      assert.ok(failure.cause instanceof ChannelPostBatchRequired);
      assert.strictEqual(failure.cause.message, "Channel post recovery requires D1 batch");
    }));
});

it.effect("maps synchronous prepare failures in ChannelPostStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(ChannelPostStore, store => store.readById(1)).pipe(
        Effect.provide(ChannelPostStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "channel-post.readById").cause, cause);
  }));