import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { EffectStore } from "../../src/stores/effect-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const SINCE = "2026-10-18T11:58:00.000Z";

const CHANNEL = "100000000000000003";

const USER = "100000000000000004";

const TestEffectStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => EffectStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestEffectStoreLayer, { buildPerTest: true })("EffectStore", suite => {
  suite.effect("inserts, claims, sends, cancels, and lists reactions and GIF effects", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EffectStore;

      assert.strictEqual(yield* store.hasUnsent("r1"), false);
      assert.strictEqual(yield* store.insertReaction({
        key: "r1:c1",
        requestId: "r1",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m1",
        payloadJson: JSON.stringify({ emoji: "👍" }),
        now: NOW,
      }), true);
      assert.strictEqual(yield* store.insertReaction({
        key: "r1:c1",
        requestId: "r1",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m1",
        payloadJson: JSON.stringify({ emoji: "👍" }),
        now: NOW,
      }), false);
      assert.strictEqual(yield* store.hasLiveEffectKey("r1:c1"), true);
      assert.deepStrictEqual(yield* store.listRecentReactionEmojis("r2", 4, SINCE), ["👍"]);

      assert.strictEqual(yield* store.insertGifReservation({
        key: "r1:c2",
        requestId: "r1",
        callId: "c2",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m1",
        payloadJson: JSON.stringify({ phrase: "slow clap", wow: false }),
        quotaDay: "2026-10-18",
        now: NOW,
        since: SINCE,
        dailyLimit: 10,
      }), true);
      assert.deepStrictEqual(yield* store.readLiveGif("r1"), { key: "r1:c2", link: null });
      assert.strictEqual(yield* store.claimGif({
        key: "r1:c2",
        provider: "giphy",
        link: "https://g/1",
        content: "https://g/1",
        since: SINCE,
      }), true);
      yield* store.cancelGifSearch("r1:c2");
      assert.deepStrictEqual(yield* store.readLiveGif("r1"), { key: "r1:c2", link: "https://g/1" });
      yield* store.cancelGifSearch("r1:c1");
      assert.strictEqual(yield* store.hasLiveEffectKey("r1:c1"), true);
      assert.deepStrictEqual(yield* store.listRecentGifs(SINCE), [{ provider: "giphy", link: "https://g/1" }]);
      assert.strictEqual(yield* store.hasUnsent("r1"), true);
      assert.strictEqual((yield* store.listPendingForDelivery("r1")).length, 2);

      yield* store.startReactionSend("r1:c1");
      yield* store.markReactionSent("r1:c1");
      assert.strictEqual(yield* store.startGifSend("r1:c2", NOW, SINCE), true);
      yield* store.markSendingGifsUncertain("r1");
      assert.strictEqual(yield* store.hasUnsent("r1"), false);

      assert.strictEqual(yield* store.insertReaction({
        key: "r2:c1",
        requestId: "r2",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m2",
        payloadJson: JSON.stringify({ emoji: "🔥" }),
        now: NOW,
      }), true);
      yield* store.startReactionSend("r2:c1");
      yield* store.markReactionFailed("r2:c1");
      assert.strictEqual(yield* store.hasLiveEffectKey("r2:c1"), false);

      assert.strictEqual(yield* store.insertReaction({
        key: "r3:c1",
        requestId: "r3",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m3",
        payloadJson: JSON.stringify({ emoji: "✨" }),
        now: NOW,
      }), true);
      yield* store.cancel("r3:c1");
      assert.strictEqual(yield* store.hasLiveEffectKey("r3:c1"), false);

      assert.strictEqual(yield* store.insertGifReservation({
        key: "r6:c1",
        requestId: "r6",
        callId: "c1",
        channelId: "100000000000000009",
        memberId: "100000000000000010",
        targetMessageId: "m6",
        payloadJson: JSON.stringify({ phrase: "slow clap", wow: false }),
        quotaDay: "2026-10-18",
        now: NOW,
        since: SINCE,
        dailyLimit: 10,
      }), true);
      yield* store.cancelGifSearch("r6:c1");
      assert.strictEqual(yield* store.readLiveGif("r6"), null);

      database.prepare("INSERT INTO meme_post_ledger (day, outcome, provider, link, created_at, updated_at) VALUES ('2026-10-17', 'posted', 'giphy', 'https://g/meme', ?, ?)").run(NOW, NOW);
      assert.deepStrictEqual(yield* store.listRecentMemeGifs("2026-10-01"), [{ provider: "giphy", link: "https://g/meme" }]);
    }));

  suite.effect("a cancelled reaction is not sent and no late result changes it", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EffectStore;

      assert.strictEqual(yield* store.insertReaction({
        key: "r4:c1",
        requestId: "r4",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m4",
        payloadJson: JSON.stringify({ emoji: "👍" }),
        now: NOW,
      }), true);
      yield* store.cancel("r4:c1");

      assert.strictEqual(yield* store.startReactionSend("r4:c1"), false);
      yield* store.markReactionSent("r4:c1");
      yield* store.markReactionFailed("r4:c1");
      assert.strictEqual(database.prepare("SELECT status FROM bot_effects WHERE effect_key = 'r4:c1'").get()?.["status"], "cancelled");

      assert.strictEqual(yield* store.insertReaction({
        key: "r5:c1",
        requestId: "r5",
        callId: "c1",
        channelId: CHANNEL,
        memberId: USER,
        targetMessageId: "m5",
        payloadJson: JSON.stringify({ emoji: "👍" }),
        now: NOW,
      }), true);
      assert.strictEqual(yield* store.startReactionSend("r5:c1"), true);
      assert.strictEqual(yield* store.startReactionSend("r5:c1"), true);
      yield* store.cancel("r5:c1");
      yield* store.markReactionSent("r5:c1");
      assert.strictEqual(database.prepare("SELECT status FROM bot_effects WHERE effect_key = 'r5:c1'").get()?.["status"], "cancelled");
    }));
});

it.effect("maps synchronous prepare failures in EffectStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(EffectStore, store => store.hasUnsent("r1")).pipe(
        Effect.provide(EffectStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "effect.hasUnsent").cause, cause);
  }));