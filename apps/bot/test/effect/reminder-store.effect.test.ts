import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PostOnceStore } from "../../src/stores/post-once-store.ts";
import { ReminderStore, reminderPostOnceFence } from "../../src/stores/reminder-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const STALE = "2026-10-18T11:56:00.000Z";

const DUE = "2026-10-18T11:00:00.000Z";

const CHANNEL = "100000000000000003";

const USER = "100000000000000004";

const TestReminderStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => Layer.mergeAll(ReminderStore.layer(counted), PostOnceStore.layer(counted))),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestReminderStoreLayer, { buildPerTest: true })("ReminderStore", suite => {
  suite.effect("inserts, reads timing, lists open, and guards cancellation against attempts, receipts, and call reuse", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ReminderStore;

      database.prepare("INSERT INTO members (id, display_name, rank, timezone, joined_at) VALUES (?, 'Alice', 'raider', 'America/Chicago', ?)").run(USER, NOW);
      yield* store.insert({
        id: "rem1",
        memberId: USER,
        requestId: "req1",
        callId: "c1",
        channelId: CHANNEL,
        body: "check flasks",
        dueAt: DUE,
        zone: "America/Chicago",
        now: NOW,
        zoneSource: "saved",
        openLimit: 25,
      });

      yield* store.insert({
        id: "rem2",
        memberId: USER,
        requestId: "req1",
        callId: "c2",
        channelId: CHANNEL,
        body: "bring potions",
        dueAt: DUE,
        zone: "America/Chicago",
        now: NOW,
        zoneSource: "saved",
        openLimit: 25,
      });

      const timing = yield* store.readTiming(USER, "req1", "c1", CHANNEL, "check flasks");

      assert.strictEqual(timing?.memberZone, "America/Chicago");
      assert.strictEqual(timing?.dueAt, DUE);
      assert.strictEqual((yield* store.listOpen(USER, 25, CHANNEL)).length, 2);

      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, updated_at) VALUES ('reminder:rem1', ?, ?)").run(CHANNEL, NOW);
      assert.strictEqual(yield* store.cancel({
        id: "rem1",
        memberId: USER,
        now: NOW,
        requestId: "req-c",
        callId: "cc1",
        channelJobKey: "reminder:rem1",
        dmJobKey: "reminder-dm:rem1",
      }), false);
      database.prepare("DELETE FROM post_once_attempts WHERE job_key = 'reminder:rem1'").run();

      assert.strictEqual(yield* store.cancel({
        id: "rem1",
        memberId: USER,
        now: NOW,
        requestId: "req-c",
        callId: "cc1",
        channelJobKey: "reminder:rem1",
        dmJobKey: "reminder-dm:rem1",
      }), true);
      assert.strictEqual(yield* store.confirmCancelledByCall("rem1", USER, "req-c", "cc1"), true);
      assert.strictEqual(yield* store.confirmCancelledByCall("rem1", "other", "req-c", "cc1"), false);
      assert.strictEqual(yield* store.cancel({
        id: "rem2",
        memberId: USER,
        now: NOW,
        requestId: "req-c",
        callId: "cc1",
        channelJobKey: "reminder:rem2",
        dmJobKey: "reminder-dm:rem2",
      }), false);

      assert.deepStrictEqual(yield* store.listDueIds(NOW, STALE, 20), ["rem2"]);
      assert.strictEqual(yield* store.claim("rem2", NOW, STALE), true);
      assert.strictEqual(yield* store.claim("rem2", NOW, STALE), false);
      assert.strictEqual(yield* store.setDeliveryRef("rem2", false, `${CHANNEL}:99`, NOW), true);
      assert.strictEqual(yield* store.readDeliveryRef("rem2", false), `${CHANNEL}:99`);
      assert.strictEqual(yield* store.cancel({
        id: "rem2",
        memberId: USER,
        now: NOW,
        requestId: "req-c2",
        callId: "cc2",
        channelJobKey: "reminder:rem2",
        dmJobKey: "reminder-dm:rem2",
      }), false);

      assert.strictEqual((yield* store.readDue("rem2", NOW))?.id, "rem2");
      assert.strictEqual(yield* store.setAttempts("rem2", 2, NOW), true);
      assert.strictEqual(yield* store.retryLater("rem2", NOW), true);
      assert.strictEqual(database.prepare("SELECT attempts FROM member_reminders WHERE id = 'rem2'").get()?.["attempts"], 3);
      assert.strictEqual(yield* store.claim("rem2", NOW, STALE), true);
      assert.strictEqual(yield* store.finish("rem2", "sent", "channel", NOW, NOW), true);
      assert.strictEqual((yield* store.readStatus("rem2"))?.status, "sent");
    }));

  suite.effect("blocks insert, due selection, claim, readDue, and post-once attempt for archived or missing members", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ReminderStore;
      const postOnce = yield* PostOnceStore;
      const archived = "100000000000000005";
      const missing = "100000000000000006";

      database.prepare("INSERT INTO members (id, display_name, rank, timezone, joined_at, left_at) VALUES (?, 'Left', 'raider', 'UTC', ?, ?)").run(archived, NOW, NOW);

      for (const [id, memberId, callId] of [["rem-arch-new", archived, "c-arch"], ["rem-miss-new", missing, "c-miss"]] as const) {
        yield* store.insert({
          id,
          memberId,
          requestId: "req-blocked",
          callId,
          channelId: CHANNEL,
          body: "blocked",
          dueAt: DUE,
          zone: "UTC",
          now: NOW,
          zoneSource: "given",
          openLimit: 25,
        });
      }

      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"], 0);

      for (const [id, memberId, callId] of [["rem-arch-open", archived, "c-ao"], ["rem-miss-open", missing, "c-mo"]] as const) {
        database.prepare("INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, claimed_at, created_at) VALUES (?, ?, 'req-open', ?, ?, 'req-open', 'open', ?, 'UTC', NULL, ?)").run(id, memberId, callId, CHANNEL, DUE, NOW);
      }

      assert.deepStrictEqual(yield* store.listDueIds(NOW, STALE, 20), []);
      assert.strictEqual(yield* store.claim("rem-arch-open", NOW, STALE), false);
      assert.strictEqual(yield* store.claim("rem-miss-open", NOW, STALE), false);

      database.prepare("UPDATE member_reminders SET claimed_at = ? WHERE id IN ('rem-arch-open', 'rem-miss-open')").run(NOW);

      assert.strictEqual(yield* store.readDue("rem-arch-open", NOW), null);
      assert.strictEqual(yield* store.readDue("rem-miss-open", NOW), null);
      assert.strictEqual(yield* postOnce.beginAttempt("reminder:rem-arch-open", CHANNEL, null, NOW, reminderPostOnceFence("rem-arch-open", NOW)), false);
      assert.strictEqual(yield* postOnce.beginAttempt("reminder:rem-miss-open", CHANNEL, null, NOW, reminderPostOnceFence("rem-miss-open", NOW)), false);
    }));

  suite.effect("prevents a stale claim from overwriting a newer claim or a terminal reminder row", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ReminderStore;
      const postOnce = yield* PostOnceStore;
      const firstClaim = "2026-10-18T12:00:00.000Z";
      const secondClaim = "2026-10-18T12:05:00.000Z";
      const secondStale = "2026-10-18T12:01:00.000Z";

      database.prepare("INSERT INTO members (id, display_name, rank, timezone, joined_at) VALUES (?, 'Alice', 'raider', 'UTC', ?)").run(USER, NOW);
      yield* store.insert({
        id: "rem-lease",
        memberId: USER,
        requestId: "req-lease",
        callId: "c-lease",
        channelId: CHANNEL,
        body: "check potions",
        dueAt: DUE,
        zone: "UTC",
        now: NOW,
        zoneSource: "given",
        openLimit: 25,
      });

      assert.strictEqual(yield* store.claim("rem-lease", firstClaim, STALE), true);
      assert.strictEqual(yield* store.claim("rem-lease", secondClaim, secondStale), true);

      assert.strictEqual(yield* store.readDue("rem-lease", firstClaim), null);
      assert.strictEqual(yield* store.setAttempts("rem-lease", 3, firstClaim), false);
      assert.strictEqual(yield* store.retryLater("rem-lease", firstClaim), false);
      assert.strictEqual(yield* store.failWithAttempts("rem-lease", 3, secondClaim, firstClaim), false);
      assert.strictEqual(yield* store.setDeliveryRef("rem-lease", false, `${CHANNEL}:stale`, firstClaim), false);
      assert.strictEqual(yield* store.finish("rem-lease", "sent", "channel", secondClaim, firstClaim), false);
      assert.strictEqual(yield* postOnce.beginAttempt("reminder:rem-lease", CHANNEL, null, secondClaim, reminderPostOnceFence("rem-lease", firstClaim)), false);

      assert.deepStrictEqual(
        { ...database.prepare("SELECT status, attempts, claimed_at, channel_ref, dm_ref FROM member_reminders WHERE id = 'rem-lease'").get() },
        { status: "open", attempts: 0, claimed_at: secondClaim, channel_ref: null, dm_ref: null },
      );

      database.prepare("UPDATE member_reminders SET status = 'cancelled', finished_at = ?, claimed_at = NULL WHERE id = 'rem-lease'").run(secondClaim);
      assert.strictEqual(yield* store.setDeliveryRef("rem-lease", false, `${CHANNEL}:late`, secondClaim), false);
      assert.strictEqual(yield* store.finish("rem-lease", "sent", "channel", secondClaim, secondClaim), false);
      assert.strictEqual(yield* store.failWithAttempts("rem-lease", 4, secondClaim, secondClaim), false);
      assert.strictEqual(yield* store.retryLater("rem-lease", secondClaim), false);
      assert.strictEqual(yield* store.setAttempts("rem-lease", 4, secondClaim), false);

      assert.deepStrictEqual(
        { ...database.prepare("SELECT status, attempts, claimed_at, channel_ref, dm_ref FROM member_reminders WHERE id = 'rem-lease'").get() },
        { status: "cancelled", attempts: 0, claimed_at: null, channel_ref: null, dm_ref: null },
      );
    }));
});

it.effect("calls onDispatch only after prepare and bind succeed", () =>
  Effect.gen(function* () {
    const prepareCause = new SyntheticFault({ stage: "prepare" });
    const runCause = new SyntheticFault({ stage: "run" });
    let dispatchedOnPrepare = false;

    const prepareExit = yield* Effect.exit(
      Effect.flatMap(ReminderStore, store => store.cancel({
        id: "r1",
        memberId: USER,
        now: NOW,
        requestId: null,
        callId: null,
        channelJobKey: "reminder:r1",
        dmJobKey: "reminder-dm:r1",
      }, () => { dispatchedOnPrepare = true; })).pipe(
        Effect.provide(ReminderStore.layer({ prepare() { throw prepareCause; } })),
      ),
    );

    assert.strictEqual(dispatchedOnPrepare, false);
    assert.strictEqual(expectD1Failure(prepareExit, "reminder.cancel").cause, prepareCause);

    let dispatchedOnRun = false;

    const runFailingDb = {
      prepare() {
        const statement = {
          bind: () => statement,
          first: async () => { throw runCause; },
          all: async () => { throw runCause; },
          run: async () => { throw runCause; },
        };

        return statement;
      },
    };

    const runExit = yield* Effect.exit(
      Effect.flatMap(ReminderStore, store => store.cancel({
        id: "r1",
        memberId: USER,
        now: NOW,
        requestId: null,
        callId: null,
        channelJobKey: "reminder:r1",
        dmJobKey: "reminder-dm:r1",
      }, () => { dispatchedOnRun = true; })).pipe(
        Effect.provide(ReminderStore.layer(runFailingDb)),
      ),
    );

    assert.strictEqual(dispatchedOnRun, true);
    assert.strictEqual(expectD1Failure(runExit, "reminder.cancel").cause, runCause);
  }));