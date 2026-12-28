import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { AddonCalendarStore } from "../../src/stores/addon-calendar-store.ts";
import { EventAccessStore } from "../../src/stores/event-access-store.ts";
import { EventIndexStore } from "../../src/stores/event-index-store.ts";
import { EventRaidStore } from "../../src/stores/event-raid-store.ts";
import { EventSeriesStore } from "../../src/stores/event-series-store.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const NOW_MS = Date.parse(NOW);

const FUTURE = "2026-11-10T02:00:00.000Z";

const FUTURE_END = "2026-11-10T05:00:00.000Z";

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

const EVENT_ID = "abcdef0123456789";

layer(TestStoresLayer, { buildPerTest: true })("EventIndexStore and AddonCalendarStore", suite => {
  suite.effect("upserts, scans, backfills, schedules, and deletes event_index rows alongside presets and display names", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const index = yield* EventIndexStore;
      const access = yield* EventAccessStore;
      const series = yield* EventSeriesStore;
      const raid = yield* EventRaidStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member One', 'officer', ?)").run(MEMBER, NOW);

      assert.strictEqual(yield* index.updateWorkDue(NOW_MS, EVENT_ID), false);

      yield* index.insertIndexIgnore({
        id: EVENT_ID,
        channelId: CHANNEL,
        startsAt: FUTURE,
        status: "published",
        createdAt: NOW,
        endsAt: FUTURE_END,
        publishAt: null,
        version: 1,
        workDueAt: NOW_MS + 10_000,
      });

      assert.strictEqual(yield* index.updateWorkDue(NOW_MS, EVENT_ID), true);
      assert.deepStrictEqual(yield* index.listDueIds(NOW_MS), [EVENT_ID]);

      yield* index.upsertIndex({
        id: EVENT_ID,
        channelId: CHANNEL,
        startsAt: FUTURE,
        status: "published",
        createdAt: NOW,
        endsAt: FUTURE_END,
        publishAt: null,
        version: 2,
        workDueAt: NOW_MS + 50_000,
      });

      assert.deepStrictEqual(yield* index.listDueIds(NOW_MS), [EVENT_ID]);

      const scanned = yield* index.scanPage({
        period: "upcoming",
        channelIdsJson: JSON.stringify([CHANNEL]),
        at: NOW,
        after: null,
        pageSize: 20,
      });

      assert.deepStrictEqual(scanned, [{ id: EVENT_ID, starts_at: FUTURE, ends_at: FUTURE_END }]);

      database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at) VALUES ('not-hex', ?, ?, 'published', ?, ?)").run(CHANNEL, FUTURE, NOW, FUTURE_END);

      const malformedScan = yield* Effect.exit(index.scanPage({
        period: "upcoming",
        channelIdsJson: JSON.stringify([CHANNEL]),
        at: NOW,
        after: null,
        pageSize: 20,
      }));

      assert.ok(expectD1Failure(malformedScan, "events-page.decodeIndexRows").cause instanceof Schema.SchemaError);
      database.prepare("DELETE FROM event_index WHERE id = 'not-hex'").run();

      database.prepare("UPDATE event_index SET ends_at = NULL WHERE id = ?").run(EVENT_ID);
      yield* index.backfillIndexEnds(FUTURE_END, null, 2, EVENT_ID);
      const row = database.prepare("SELECT ends_at FROM event_index WHERE id = ?").get(EVENT_ID);
      assert.strictEqual(row?.["ends_at"], FUTURE_END);

      yield* index.setWorkDue(null, EVENT_ID);
      assert.deepStrictEqual(yield* index.listDueIds(NOW_MS + 100_000), []);

      database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, state, connected_at) VALUES (?, 'c1', 'x', ?, 'active', ?)").run(MEMBER, NOW, NOW);
      database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'c1', ?, 'g1')").run(MEMBER, EVENT_ID);
      yield* index.deleteIndexIfNoCalendarCopies(EVENT_ID);
      assert.ok(database.prepare("SELECT id FROM event_index WHERE id = ?").get(EVENT_ID) !== undefined);

      database.prepare("DELETE FROM event_calendar_sync WHERE event_id = ?").run(EVENT_ID);
      yield* index.deleteIndexIfNoCalendarCopies(EVENT_ID);
      assert.strictEqual(database.prepare("SELECT id FROM event_index WHERE id = ?").get(EVENT_ID), undefined);

      assert.deepStrictEqual(yield* index.listMemberDisplayNames(JSON.stringify([MEMBER])), [{ id: MEMBER, display_name: "Member One" }]);

      const presetId = "a".repeat(32);
      yield* index.insertSignupPresetIgnore(presetId, "Standard", "[]", MEMBER, NOW);
      assert.strictEqual(yield* index.countSignupPresets(), 1);
      assert.strictEqual((yield* index.listSignupPresets()).length, 1);
      assert.strictEqual((yield* index.readSignupPreset(presetId))?.name, "Standard");
      yield* index.deleteSignupPreset(presetId);
      assert.strictEqual(yield* index.countSignupPresets(), 0);

      yield* access.createSession("h1", MEMBER, "2026-11-01T00:00:00.000Z");
      yield* access.createSession("h2", MEMBER, FUTURE);
      yield* access.createOAuthState("s1", "2026-11-01T00:00:00.000Z");
      yield* access.deleteSession("h2");
      yield* access.pruneExpiredSessions(NOW);
      yield* access.pruneExpiredOAuthStates(NOW);
      assert.strictEqual(database.prepare("SELECT count(*) AS n FROM event_sessions").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT count(*) AS n FROM event_oauth_states").get()?.["n"], 0);

      yield* series.insertIgnore("ser-1", MEMBER, "{}", null, NOW);
      assert.strictEqual(yield* series.readCancelledUpdatedAt("ser-1"), null);
      yield* series.markCancelled(NOW, NOW_MS, "ser-1");
      assert.strictEqual(yield* series.readCancelledUpdatedAt("ser-1"), NOW);

      assert.strictEqual(yield* raid.readRaidOptionalByEvent(EVENT_ID), false);
      database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id) VALUES (?, ?, 'MC', 'MC', 40, 1, 'planned', ?)").run(FUTURE, FUTURE_END, EVENT_ID);
      assert.strictEqual(yield* raid.readRaidOptionalByEvent(EVENT_ID), true);
    }));

  suite.effect("claims, takes over, releases, settles, and prunes addon calendar commands", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const calendar = yield* AddonCalendarStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member One', 'officer', ?)").run(MEMBER, NOW);

      assert.strictEqual(yield* calendar.readCommand(MEMBER, "cmd-0001"), null);
      assert.strictEqual(yield* calendar.insertCommandClaim(MEMBER, "cmd-0001", "signup", "d1", "tok-1", "2026-10-01T00:00:00.000Z"), true);
      assert.strictEqual(yield* calendar.insertCommandClaim(MEMBER, "cmd-0001", "signup", "d1", "tok-2", NOW), false);
      assert.strictEqual(yield* calendar.takeoverCommandClaim("tok-2", NOW, MEMBER, "cmd-0001", "d1", "tok-1", "2026-10-01T00:00:00.000Z"), true);

      assert.strictEqual(yield* calendar.settleCommand({
        outcome: "applied",
        reason: "",
        message: "ok",
        eventId: EVENT_ID,
        result: "confirmed",
        memberId: MEMBER,
        commandId: "cmd-0001",
        digest: "d1",
        token: "tok-2",
        claimedAt: NOW,
      }), true);

      assert.ok((yield* calendar.readCommand(MEMBER, "cmd-0001")) !== null);

      assert.strictEqual(yield* calendar.insertCommandClaim(MEMBER, "cmd-0002", "edit", "d2", "tok-3", "2026-10-01T00:00:00.000Z"), true);
      yield* calendar.releaseCommandClaim(true, MEMBER, "cmd-0002", "d2", "tok-3", "2026-10-01T00:00:00.000Z");
      assert.ok((yield* calendar.readCommand(MEMBER, "cmd-0002")) !== null);

      assert.strictEqual(yield* calendar.insertCommandClaim(MEMBER, "cmd-0003", "signup", "d3", "tok-4", NOW), true);
      yield* calendar.releaseCommandClaim(false, MEMBER, "cmd-0003", "d3", "tok-4", NOW);
      assert.strictEqual(yield* calendar.readCommand(MEMBER, "cmd-0003"), null);

      yield* calendar.pruneCommands("2026-10-15T00:00:00.000Z");
      assert.strictEqual(yield* calendar.readCommand(MEMBER, "cmd-0002"), null);
      assert.ok((yield* calendar.readCommand(MEMBER, "cmd-0001")) !== null);
    }));

  suite.effect("maps query errors to D1Failed", () =>
    Effect.gen(function* () {
      const cause = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw cause; } };

      const indexExit = yield* Effect.exit(
        Effect.flatMap(EventIndexStore, store => store.listDueIds(NOW_MS)).pipe(Effect.provide(EventIndexStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(indexExit, "event-index.listDueIds").cause, cause);

      const addonExit = yield* Effect.exit(
        Effect.flatMap(AddonCalendarStore, store => store.readCommand(MEMBER, "cmd-1")).pipe(Effect.provide(AddonCalendarStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(addonExit, "addon-calendar.readCommand").cause, cause);
    }));
});
