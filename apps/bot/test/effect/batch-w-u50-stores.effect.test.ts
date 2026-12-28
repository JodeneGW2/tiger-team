import { isActiveMember } from "../../src/domain/members.ts";
import { expectD1Failure, SyntheticFault, TestDatabase, TestStoresLayer } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { type CountingD1, type D1Counts } from "../../../../packages/core/test/data-test-adapter.ts";
import { AuctionStore } from "../../src/stores/auction-store.ts";
import { NewsStore } from "../../src/stores/news-store.ts";
import { PATCH_BATCH_REQUIRED_MESSAGE, PatchStore, PatchStoreBatchRequired } from "../../src/stores/patch-store.ts";
import { ResearchStore } from "../../src/stores/research-store.ts";

const NOW = "2026-12-17T12:00:00.000Z";

const NOW_MS = Date.parse(NOW);

const MEMBER_ID = "400000000000000001";

interface MeasuredExit<A, E> {
  readonly exit: Exit.Exit<A, E>;
  readonly counts: D1Counts;
}

function measureExit<A, E, R>(
  counted: CountingD1,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<MeasuredExit<A, E>, never, R> {
  return Effect.gen(function* () {
    const before = counted.counts();
    const exit = yield* Effect.exit(effect);
    const after = counted.counts();

    return {
      exit,
      counts: {
        statements: after.statements - before.statements,
        batches: after.batches - before.batches,
      },
    };
  });
}

layer(TestStoresLayer)("Batch W U50 stores", suite => {
  suite.effect("Auction commands check active members and the store manages pointers and sync leases", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const auction = yield* AuctionStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'raider', ?)").run(MEMBER_ID, NOW);

      assert.strictEqual(yield* isActiveMember(MEMBER_ID), true);
      assert.strictEqual(yield* isActiveMember("400000000000000099"), false);

      const claimed = yield* auction.claimSyncLease({ token: "tok-1", leaseUntil: NOW_MS + 600_000, slot: 100, nowMs: NOW_MS });
      assert.strictEqual(claimed, true);

      const second = yield* auction.claimSyncLease({ token: "tok-2", leaseUntil: NOW_MS + 600_000, slot: 100, nowMs: NOW_MS });
      assert.strictEqual(second, false);

      yield* auction.releaseSyncLease(NOW_MS + 1_000, "tok-1");
      assert.strictEqual(yield* auction.claimSyncLease({ token: "tok-3", leaseUntil: NOW_MS + 600_000, slot: 100, nowMs: NOW_MS }), false);
      assert.strictEqual(yield* auction.claimSyncLease({ token: "tok-3", leaseUntil: NOW_MS + 600_000, slot: 100, nowMs: NOW_MS + 1_000 }), true);

      const published = yield* auction.publishSyncSnapshot({
        version: "v-1",
        slot: 100,
        now: NOW,
        rulesetId: 2,
        auctionHouseId: 222,
        auctionsLastModified: "lm-a",
        commoditiesLastModified: null,
        token: "tok-3",
      });

      assert.strictEqual(published, true);
      const pointer = yield* auction.readSnapshotPointer();
      assert.deepStrictEqual(pointer, { last_synced_at: NOW, snapshot_version: "v-1" });

      const state = yield* auction.readSyncState();
      assert.strictEqual(state?.auction_house_id, 222);
      assert.strictEqual(state?.auctions_last_modified, "lm-a");
    }));

  suite.effect("PatchStore rolls back saveWowhead and saveSource atomically on last-statement abort and rejects missing batch", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      const patch = yield* PatchStore;

      const initialWowheadSuccess = database.prepare("SELECT last_success_at FROM patchbot_state WHERE id = 1").get()?.["last_success_at"];
      database.exec("CREATE TRIGGER abort_wowhead_state BEFORE UPDATE ON patchbot_state BEGIN SELECT RAISE(ABORT, 'abort wowhead'); END;");

      const wowheadItem = {
        id: "9001",
        title: "Title",
        summary: "Summary",
        content: "Content",
        url: "https://www.wowhead.com/news=9001",
        published_at: NOW,
      };

      const wowheadAbort = yield* measureExit(counted, patch.saveWowhead([wowheadItem], 5, NOW));
      expectD1Failure(wowheadAbort.exit, "patch.saveWowhead");
      assert.strictEqual(database.prepare("SELECT id FROM patchbot_items WHERE id = '9001'").get(), undefined);
      assert.strictEqual(database.prepare("SELECT last_success_at FROM patchbot_state WHERE id = 1").get()?.["last_success_at"], initialWowheadSuccess);

      database.exec("DROP TRIGGER abort_wowhead_state;");

      const wowheadOk = yield* measureExit(counted, patch.saveWowhead([wowheadItem], 5, NOW));
      assert.isTrue(Exit.isSuccess(wowheadOk.exit));
      assert.strictEqual(database.prepare("SELECT state FROM patchbot_items WHERE id = '9001'").get()?.["state"], "pending");

      const initialSourceSuccess = database.prepare("SELECT last_success_at FROM patchbot_sources WHERE source = 'icy-veins'").get()?.["last_success_at"];
      database.exec("CREATE TRIGGER abort_source_state BEFORE UPDATE ON patchbot_sources BEGIN SELECT RAISE(ABORT, 'abort source'); END;");

      const sourceItem = {
        id: "icy-9002",
        title: "Icy",
        summary: "Summary",
        content: "Content",
        url: "https://www.icy-veins.com/forums/topic/9002",
        published_at: NOW,
      };

      const sourceAbort = yield* measureExit(counted, patch.saveSource("icy-veins", [sourceItem], NOW));
      expectD1Failure(sourceAbort.exit, "patch.saveSource");
      assert.strictEqual(database.prepare("SELECT id FROM patchbot_items WHERE id = 'icy-9002'").get(), undefined);
      assert.strictEqual(database.prepare("SELECT last_success_at FROM patchbot_sources WHERE source = 'icy-veins'").get()?.["last_success_at"], initialSourceSuccess);

      database.exec("DROP TRIGGER abort_source_state;");

      const sourceOk = yield* measureExit(counted, patch.saveSource("icy-veins", [sourceItem], NOW));
      assert.isTrue(Exit.isSuccess(sourceOk.exit));
      assert.strictEqual(yield* patch.readLastSuccess("icy-veins"), NOW);

      const noBatchDb: D1Database = { prepare: sql => d1.prepare(sql) };

      const missingWowhead = yield* Effect.exit(
        Effect.flatMap(PatchStore, store => store.saveWowhead([wowheadItem], 5, NOW)).pipe(Effect.provide(PatchStore.layer(noBatchDb))),
      );

      const missingWowheadErr = expectD1Failure(missingWowhead, "patch.saveWowhead");
      assert.instanceOf(missingWowheadErr.cause, PatchStoreBatchRequired);
      assert.strictEqual(missingWowheadErr.cause.message, PATCH_BATCH_REQUIRED_MESSAGE);

      const missingSource = yield* Effect.exit(
        Effect.flatMap(PatchStore, store => store.saveSource("icy-veins", [sourceItem], NOW)).pipe(Effect.provide(PatchStore.layer(noBatchDb))),
      );

      const missingSourceErr = expectD1Failure(missingSource, "patch.saveSource");
      assert.instanceOf(missingSourceErr.cause, PatchStoreBatchRequired);
      assert.strictEqual(missingSourceErr.cause.message, PATCH_BATCH_REQUIRED_MESSAGE);

      assert.strictEqual(yield* patch.claimPollLease({ slot: 10, token: "pt-1", leaseUntil: NOW_MS + 120_000, due: false, nowMs: NOW_MS }), true);
      assert.strictEqual(yield* patch.renewPollLease(NOW_MS + 240_000, "pt-1"), true);
      assert.strictEqual((yield* patch.listPendingItems(10)).length, 1);

      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('patchbot:9001', '*', 'legacy', ?)").run(NOW);
      yield* patch.deferLegacyAttempt("2026-12-17T12:00:01.000Z", "patchbot:9001", "pt-1");
      assert.strictEqual(database.prepare("SELECT updated_at FROM post_once_attempts WHERE job_key = 'patchbot:9001'").get()?.["updated_at"], "2026-12-17T12:00:01.000Z");

      yield* patch.markItemPosted("9001", "msg-1");
      assert.strictEqual(yield* patch.readItemResultRef("9001"), "msg-1");

      yield* patch.releasePollLease(true, 9, "pt-1");
      assert.strictEqual(database.prepare("SELECT last_poll_slot, lease_token FROM patchbot_state WHERE id = 1").get()?.["last_poll_slot"], 9);
    }));

  suite.effect("NewsStore and ResearchStore manage records and map synchronous prepare throws to D1Failed", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const news = yield* NewsStore;
      const research = yield* ResearchStore;

      yield* news.ensureDayRow("2026-12-16", NOW);
      yield* news.upsertDayThread("2026-12-16", "500000000000000001", "Forever news", NOW);
      assert.strictEqual((yield* news.readDay("2026-12-16"))?.thread_id, "500000000000000001");

      yield* news.clearDayThread("2026-12-16", "500000000000000001");
      assert.strictEqual((yield* news.readDay("2026-12-16"))?.thread_id, null);

      yield* news.saveSummaryParts("2026-12-16", NOW, "[]");
      yield* news.markSummaryDone(NOW, "2026-12-16");
      assert.strictEqual((yield* news.readDay("2026-12-16"))?.summary_done_at, NOW);

      yield* news.savePostResultRef("news-summary:2026-12-16:1", "m-1", NOW);
      assert.strictEqual(yield* news.readPostResultRef("news-summary:2026-12-16:1"), "m-1");

      database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES ('9099', 'ArchiveCheck', 'Sum', 'Body', 'https://www.wowhead.com/news=9099', ?, 'posted', ?)").run(NOW, NOW);

      const archived = yield* news.searchArchive({
        excerptLength: 100,
        start: "2026-12-01T00:00:00.000Z",
        end: "2026-12-31T00:00:00.000Z",
        patterns: ["%ArchiveCheck%"],
        limit: 5,
      });

      assert.strictEqual(archived.length, 1);

      assert.strictEqual(yield* research.readWebSearchReceipt("r1.1", "forever"), null);

      const reservedWeb = yield* research.reserveWebSearch({
        requestId: "r1.1",
        scope: "forever",
        requesterId: MEMBER_ID,
        now: NOW,
        paid: 1,
        cachedJson: null,
      });

      assert.strictEqual(reservedWeb, true);
      assert.deepStrictEqual(yield* research.readWebSearchReceipt("r1.1", "forever"), { result: null });
      yield* research.saveWebSearchResult('{"items":[]}', "r1.1", "forever");
      assert.deepStrictEqual(yield* research.readWebSearchReceipt("r1.1", "forever"), { result: '{"items":[]}' });
      assert.strictEqual(yield* research.readCompletedWebSearch("r1.1"), '{"items":[]}');

      database.exec("PRAGMA ignore_check_constraints = ON");
      database.prepare("UPDATE web_search_requests SET result = X'01' WHERE request_id = 'r1.1' AND scope = 'forever'").run();
      const malformedReceipt = yield* Effect.exit(research.readWebSearchReceipt("r1.1", "forever"));
      assert.ok(expectD1Failure(malformedReceipt, "research.readWebSearchReceipt").cause instanceof Schema.SchemaError);
      database.prepare("UPDATE web_search_requests SET result = '{\"items\":[]}' WHERE request_id = 'r1.1' AND scope = 'forever'").run();
      database.exec("PRAGMA ignore_check_constraints = OFF");

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES ('600', ?, 'Alpha', '300', 'hi', ?, '2026-12-17')").run(MEMBER_ID, NOW);
      yield* research.adoptForwardReference("599", "600", MEMBER_ID);
      assert.strictEqual(database.prepare("SELECT reference_id FROM bot_requests WHERE message_id = '600'").get()?.["reference_id"], "599");

      assert.strictEqual(yield* research.reserveGifProviderCall({ messageId: "g1", provider: "giphy", now: NOW, since: "2026-12-17T11:00:00.000Z", hourlyLimit: 90 }), true);
      assert.strictEqual(yield* research.reserveGifProviderCall({ messageId: "g1", provider: "giphy", now: NOW, since: "2026-12-17T11:00:00.000Z", hourlyLimit: 90 }), false);
      yield* research.pruneGifProviderCalls("2026-12-18T12:00:00.000Z");
      assert.strictEqual(yield* research.reserveGifProviderCall({ messageId: "g1", provider: "giphy", now: NOW, since: "2026-12-17T11:00:00.000Z", hourlyLimit: 90 }), true);

      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const syncAuction = yield* Effect.exit(Effect.flatMap(AuctionStore, store => store.readSnapshotPointer()).pipe(Effect.provide(AuctionStore.layer(broken))));
      assert.strictEqual(expectD1Failure(syncAuction, "auction.readSnapshotPointer").cause, fault);

      const syncPatch = yield* Effect.exit(Effect.flatMap(PatchStore, store => store.readLastSuccess("wowhead")).pipe(Effect.provide(PatchStore.layer(broken))));
      assert.strictEqual(expectD1Failure(syncPatch, "patch.readLastSuccess").cause, fault);

      const syncNews = yield* Effect.exit(Effect.flatMap(NewsStore, store => store.readDay("2026-12-16")).pipe(Effect.provide(NewsStore.layer(broken))));
      assert.strictEqual(expectD1Failure(syncNews, "news.readDay").cause, fault);

      const syncResearch = yield* Effect.exit(Effect.flatMap(ResearchStore, store => store.readCompletedWebSearch("r1.1")).pipe(Effect.provide(ResearchStore.layer(broken))));
      assert.strictEqual(expectD1Failure(syncResearch, "research.readCompletedWebSearch").cause, fault);
    }));
});
