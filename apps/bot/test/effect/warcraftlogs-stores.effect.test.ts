import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { countD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { LogBudgetStore } from "../../src/stores/log-budget-store.ts";
import { LogReportStore } from "../../src/stores/log-report-store.ts";

const NOW = "2026-12-17T12:00:00.000Z";

const NOW_MS = Date.parse(NOW);

const CODE = "AbCdEfGh12345678";

const OTHER_CODE = "ZyXwVuTs98765432";

const OFFICER_ID = "400000000000000001";

const MEMBER_ID = "400000000000000002";

layer(TestStoresLayer, { buildPerTest: true })("LogBudgetStore and LogReportStore", suite => {
  suite.effect("tracks quota, query receipts, and search pages", () =>
    Effect.gen(function* () {
      const budget = yield* LogBudgetStore;

      const empty = yield* budget.readBlockUntil(0.8);
      assert.strictEqual(empty, null);

      yield* budget.recordQuota({
        limitPerHour: 1_000,
        spent: 850,
        resetsAt: "2026-12-17T12:30:00.000Z",
        now: NOW,
      });

      const blocked = yield* budget.readBlockUntil(0.8);
      assert.strictEqual(blocked, "2026-12-17T12:30:00.000Z");

      yield* budget.deferUntil("2026-12-17T12:45:00.000Z", NOW);

      const blockedEssential = yield* budget.readBlockUntil(0.95);
      assert.strictEqual(blockedEssential, "2026-12-17T12:45:00.000Z");

      const reserved = yield* budget.reserveQueryCall({
        requestId: "req-1",
        queryKey: "k1",
        callId: "c1",
        now: NOW,
        maxQueries: 1,
      });

      assert.strictEqual(reserved, true);

      const full = yield* budget.reserveQueryCall({
        requestId: "req-1",
        queryKey: "k2",
        callId: "c2",
        now: NOW,
        maxQueries: 1,
      });

      assert.strictEqual(full, false);

      yield* budget.saveQueryCallResult("req-1", "k1", "{\"ok\":true}");

      const read = yield* budget.readQueryCall("req-1", "k1");
      assert.deepStrictEqual(read, { call_id: "c1", result: "{\"ok\":true}" });

      yield* budget.releaseQueryCall("req-1", "k1");

      yield* budget.pruneSearchPages(NOW_MS);

      const page = yield* budget.reserveSearchPage({
        requestId: "req-s",
        source: "guild",
        expiresAtMs: NOW_MS + 3_600_000,
        limit: 10,
      });

      assert.ok(page !== null);

      yield* budget.saveSearchPageCodes(page, "req-s", JSON.stringify([CODE]));

      const discovered = yield* budget.readDiscoveredSource("req-s", NOW_MS, CODE);
      assert.strictEqual(discovered, "guild");
    }));

  suite.effect("rolls back putCache batch on last-statement RAISE(ABORT) trigger and supports sequential fallback", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      const reports = yield* LogReportStore;

      database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, 'expired', '{}', '2026-12-17T08:00:00.000Z', '2026-12-17T09:00:00.000Z')").run(CODE);
      database.prepare("INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, 'evict-me', '{}', '2026-12-17T10:00:00.000Z', '2026-12-17T18:00:00.000Z')").run(CODE);
      database.exec("CREATE TRIGGER abort_cache_trim BEFORE DELETE ON wcl_report_cache WHEN OLD.scope = 'evict-me' BEGIN SELECT RAISE(ABORT, 'abort cache trim'); END");

      const before = counted.counts();

      const exit = yield* Effect.exit(reports.putCache({
        reportCode: CODE,
        scope: "fresh",
        body: "{\"ok\":1}",
        now: NOW,
        expiresAt: "2026-12-17T19:00:00.000Z",
        maxRows: 1,
      }));

      const after = counted.counts();

      expectD1Failure(exit, "log-report.putCache");
      assert.strictEqual(after.batches - before.batches, 1);
      assert.strictEqual(after.statements - before.statements, 3);

      const remaining = database.prepare("SELECT scope FROM wcl_report_cache ORDER BY scope").all();
      assert.deepStrictEqual(remaining.map(row => row["scope"]), ["evict-me", "expired"]);
      database.exec("DROP TRIGGER abort_cache_trim");

      const noBatchCounted = countD1({ prepare: query => d1.prepare(query) });
      const noBatchLayer = LogReportStore.layer(noBatchCounted);

      yield* Effect.flatMap(LogReportStore, store => store.putCache({
          reportCode: CODE,
          scope: "fresh",
          body: "{\"ok\":2}",
          now: NOW,
          expiresAt: "2026-12-17T19:00:00.000Z",
          maxRows: 1,
        })).pipe(Effect.provide(noBatchLayer));

      const kept = database.prepare("SELECT scope FROM wcl_report_cache ORDER BY scope").all();
      assert.deepStrictEqual(kept.map(row => row["scope"]), ["fresh"]);
    }));

  suite.effect("saves report links, reads live reports and linked requests, and maps synchronous throws to D1Failed", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const reports = yield* LogReportStore;

      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-07T02:00:00Z', '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', '2026-09-01T00:00:00Z')").run(MEMBER_ID);

      const linked = yield* reports.saveLink({ raidId: 1, code: CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: false });
      assert.deepStrictEqual(linked, { outcome: "linked" });

      const unchanged = yield* reports.saveLink({ raidId: 1, code: CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: false });
      assert.deepStrictEqual(unchanged, { outcome: "unchanged" });

      const exists = yield* reports.saveLink({ raidId: 1, code: OTHER_CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: false });
      assert.deepStrictEqual(exists, { outcome: "exists", code: CODE });

      const mismatch = yield* reports.saveLink({ raidId: 1, code: OTHER_CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: true, expected: "WrongCode99" });
      assert.deepStrictEqual(mismatch, { outcome: "changed_meanwhile" });

      const inUse = yield* reports.saveLink({ raidId: 2, code: CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: false });
      assert.deepStrictEqual(inUse, { outcome: "code_in_use", raidId: 1 });

      const replaced = yield* reports.saveLink({ raidId: 1, code: OTHER_CODE, method: "manual", actor: OFFICER_ID, now: NOW, replace: true, expected: CODE });
      assert.deepStrictEqual(replaced, { outcome: "replaced" });

      database.prepare("INSERT INTO live_pulls (report_code, fight, raid_id, boss, pull_number, state, created_at, updated_at) VALUES (?, 2, 2, 'Rage Winterchill', 1, 'posted', ?, ?)").run(CODE, NOW, NOW);
      const live = yield* reports.readLiveReport(2);
      assert.deepStrictEqual(live, { code: CODE, fights: new Set([2]) });

      const latest = yield* reports.readLatestLoggedRaidId(NOW, MEMBER_ID);
      assert.strictEqual(latest, 1);

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES ('900', ?, 'tag', '300', ?, '2026-12-16T00:00:00.000Z', '2026-12-16', 'filed')").run(MEMBER_ID, `https://forever.warcraftlogs.com/reports/${OTHER_CODE}`);
      const texts = yield* reports.readLinkedRequestTexts({ channelId: "300", since: "2026-12-10T12:00:00.000Z", now: NOW, codePattern: `%${OTHER_CODE}%` });
      assert.strictEqual(texts.length, 1);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncBudget = yield* Effect.exit(Effect.flatMap(LogBudgetStore, store => store.readBlockUntil(0.8)).pipe(Effect.provide(LogBudgetStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncBudget, "log-budget.readBlockUntil").cause, fault);

      const syncReport = yield* Effect.exit(Effect.flatMap(LogReportStore, store => store.readLink(1)).pipe(Effect.provide(LogReportStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncReport, "log-report.readLink").cause, fault);
    }));
});
