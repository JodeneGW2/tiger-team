import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Row } from "@tiger/core/d1-types";
import type { EventNamespace } from "../../src/events-object.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { decodeEventInput } from "../../src/events-domain.ts";
import {
  EVENT_REPEAT_ERROR_BACKOFF_MS,
  beginEventRepeatCreate,
  confirmEventRepeatCreate,
  confirmEventRepeatOccurrence,
  runEventRepeatMaintenance,
} from "../../src/events-repeat.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { EventCalendarStore } from "../../src/stores/event-calendar-store.ts";
import { EventRepeatStore, type RepeatRow } from "../../src/stores/event-repeat-store.ts";
import { EventSeriesStore } from "../../src/stores/event-series-store.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const NOW_MS = Date.parse(NOW);

const FUTURE = "2026-11-10T02:00:00.000Z";

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

const BATCH_ID = "1111111111111111";

const SECOND_ID = "2222222222222222";

const THIRD_ID = "3333333333333333";

const KEY_DIGEST = "a".repeat(64);

const INPUT_DIGEST = "b".repeat(64);

function sampleRepeatRow(id: string): RepeatRow {
  return {
    id,
    creator_id: MEMBER,
    channel_id: CHANNEL,
    key_digest: KEY_DIGEST,
    input_digest: INPUT_DIGEST,
    input_json: "{}",
    occurrence_ids_json: JSON.stringify([id, SECOND_ID]),
    occurrence_states: "uu",
    total_count: 2,
    saved_count: 0,
    missing_count: 0,
    scan_index: 0,
    first_starts_at: FUTURE,
    status: "pending",
    reconcile_due_at: NOW_MS,
    lease_owner: null,
    lease_until: null,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

function stubRepeatDb(handlers: {
  readonly first?: () => Promise<object | null>;
  readonly all?: () => Promise<readonly object[]>;
  readonly run?: () => Promise<D1Result>;
}): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    first: async () => {
      const box = JSON.parse("{}");

      box.value = handlers.first ? await handlers.first() : null;

      return box.value;
    },
    all: async () => {
      const copied = JSON.parse("[]");
      const results = handlers.all ? await handlers.all() : [];

      copied.push(...results);

      return { results: copied };
    },
    run: async () => (handlers.run ? await handlers.run() : { success: true, meta: { changes: 0, last_row_id: 0 } }),
  };

  return { prepare: () => statement };
}

function runResult(changes: number, results?: readonly D1Row[]): D1Result {
  if (results === undefined) {
    return { success: true, meta: { changes, last_row_id: 0 } };
  }

  return { success: true, results, meta: { changes, last_row_id: 0 } };
}

const EMPTY_OBJECTS: EventNamespace = {
  getByName: () => ({
    create: async () => ({ error: "unused", status: 400 }),
    read: async () => null,
    signup: async () => ({ error: "unused", status: 400 }),
    edit: async () => ({ error: "unused", status: 400 }),
    transition: async () => ({ error: "unused", status: 400 }),
    wake: async () => undefined,
  }),
};

layer(TestStoresLayer, { buildPerTest: true })("EventSeriesStore", suite => {
  suite.effect("inserts, reads, advances, cancels, and records cancellation progress", () =>
    Effect.gen(function* () {
      const store = yield* EventSeriesStore;

      yield* store.insertIgnore("series-1", MEMBER, "{}", null, NOW);
      const row = yield* store.readSeries("series-1");
      assert.strictEqual(row?.status, "active");
      assert.strictEqual(row?.next_index, 0);
      assert.strictEqual(yield* store.readSeries("missing"), null);

      yield* store.advanceNextIndex(1, NOW, "series-1", 0);
      assert.strictEqual((yield* store.readSeries("series-1"))?.next_index, 1);
      assert.strictEqual((yield* store.listActive()).length, 1);

      yield* store.markCancelled(NOW, NOW_MS, "series-1");
      assert.strictEqual(yield* store.readStatus("series-1"), "cancelled");
      assert.strictEqual((yield* store.listDueCancellations(NOW_MS)).length, 1);

      yield* store.deferCancellation(NOW_MS + 60_000, "series-1", NOW_MS);
      const cancelled = yield* store.readCancelled("series-1");
      assert.strictEqual(cancelled?.cancel_due_at, NOW_MS + 60_000);

      assert.strictEqual(yield* store.saveCancellationProgress("{\"next\":0,\"retry\":[]}", NOW_MS, "series-1", null, NOW_MS + 60_000), true);
      assert.strictEqual(yield* store.saveCancellationProgress(null, null, "series-1", "{\"next\":0,\"retry\":[]}", NOW_MS), true);
      assert.strictEqual(yield* store.saveCancellationProgress(null, null, "series-1", "{\"next\":0,\"retry\":[]}", NOW_MS), false);

      yield* store.insertIgnore("series-2", MEMBER, "{}", null, NOW);
      yield* store.markEnded("series-2", NOW);
      assert.strictEqual(yield* store.readStatus("series-2"), "ended");
    }));

  suite.effect("maps query errors to D1Failed", () =>
    Effect.gen(function* () {
      const cause = new SyntheticFault({ stage: "prepare" });

      const exit = yield* Effect.exit(
        Effect.flatMap(EventSeriesStore, store => store.readSeries("s")).pipe(
          Effect.provide(EventSeriesStore.layer({ prepare() { throw cause; } })),
        ),
      );

      assert.strictEqual(expectD1Failure(exit, "event-series.readSeries").cause, cause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("EventRepeatStore and calendar copy check", suite => {
  suite.effect("manages repeat creation records, leases, dismissal, pruning, and calendar copies", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* EventRepeatStore;
      const calendar = yield* EventCalendarStore;
      const keyDigest = "a".repeat(64);
      const inputDigest = "b".repeat(64);

      const inserted = yield* store.insertIgnore({
        id: "1111111111111111",
        creatorId: MEMBER,
        channelId: CHANNEL,
        keyDigest,
        inputDigest,
        inputJson: "{}",
        occurrenceIdsJson: "[\"1111111111111111\",\"2222222222222222\"]",
        occurrenceStates: "uu",
        totalCount: 2,
        firstStartsAt: "2026-11-10T02:00:00.000Z",
        leaseOwner: "owner-1",
        leaseUntil: NOW_MS + 45_000,
        nowIso: NOW,
      });

      assert.strictEqual(inserted, true);
      assert.ok((yield* store.readRawRow("1111111111111111")) !== null);
      assert.strictEqual((yield* store.listAll(JSON.stringify([CHANNEL]), 10)).length, 1);
      assert.strictEqual((yield* store.listOpen(JSON.stringify([CHANNEL]), NOW, 10)).length, 1);

      assert.strictEqual(yield* store.markRetry("su", 1, NOW_MS, NOW, "1111111111111111", "owner-1", false), true);
      assert.strictEqual((yield* store.listDue(NOW_MS, 10)).length, 1);

      assert.strictEqual(yield* store.dismiss(NOW, "1111111111111111", NOW_MS), true);
      assert.strictEqual(yield* store.dismiss(NOW, "1111111111111111", NOW_MS), false);

      assert.strictEqual(yield* store.prune(NOW_MS, "2027-01-01T00:00:00.000Z", 10), 1);
      assert.strictEqual(yield* store.readRawRow("1111111111111111"), null);

      assert.strictEqual(yield* calendar.hasCalendarCopies("abcdef0123456789"), false);
      database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, state, connected_at) VALUES (?, 'c1', 'x', ?, 'active', ?)").run(MEMBER, NOW, NOW);
      database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES ('abcdef0123456789', ?, ?, 'published', ?)").run(CHANNEL, NOW, NOW);
      database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'c1', 'abcdef0123456789', 'g1')").run(MEMBER);
      assert.strictEqual(yield* calendar.hasCalendarCopies("abcdef0123456789"), true);
    }));

  suite.effect("maps repeat query errors to D1Failed", () =>
    Effect.gen(function* () {
      const cause = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw cause; } };

      const checks: readonly [string, Effect.Effect<unknown, D1Failed, EventRepeatStore>][] = [
        ["event-repeat.readRawRow", Effect.flatMap(EventRepeatStore, store => store.readRawRow(BATCH_ID))],
        ["event-repeat.listOpen", Effect.flatMap(EventRepeatStore, store => store.listOpen(JSON.stringify([CHANNEL]), NOW, 10))],
        ["event-repeat.listAll", Effect.flatMap(EventRepeatStore, store => store.listAll(JSON.stringify([CHANNEL]), 10))],
        ["event-repeat.listDue", Effect.flatMap(EventRepeatStore, store => store.listDue(NOW_MS, 10))],
        ["event-repeat.confirmLease", Effect.flatMap(EventRepeatStore, store => store.confirmLease({
          batchId: BATCH_ID,
          leaseOwner: "owner-1",
          resumed: false,
          nowMs: NOW_MS,
          nowIso: NOW,
          renewBefore: NOW_MS + 30_000,
          nextLeaseUntil: NOW_MS + 45_000,
        }))],
      ];

      for (const [operation, program] of checks) {
        const exit = yield* Effect.exit(program.pipe(Effect.provide(EventRepeatStore.layer(broken))));
        assert.strictEqual(expectD1Failure(exit, operation).cause, cause);
      }
    }));

  suite.effect("decodes strict single and list repeat rows with separate parse labels", () =>
    Effect.gen(function* () {
      const badRow = { ...sampleRepeatRow(BATCH_ID), status: "bogus" };

      const readMissing = yield* Effect.flatMap(EventRepeatStore, store => store.readRawRow(BATCH_ID)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({ first: async () => null }))),
      );

      assert.strictEqual(readMissing, null);

      const readBadExit = yield* Effect.exit(
        Effect.flatMap(EventRepeatStore, store => store.readRawRow(BATCH_ID)).pipe(
          Effect.provide(EventRepeatStore.layer(stubRepeatDb({ first: async () => badRow }))),
        ),
      );

      expectD1Failure(readBadExit, "event-repeat.parseRecord");

      const mixedDb = stubRepeatDb({ all: async () => [sampleRepeatRow(BATCH_ID), badRow] });

      const listOpenExit = yield* Effect.exit(
        Effect.flatMap(EventRepeatStore, store => store.listOpen(JSON.stringify([CHANNEL]), NOW, 10)).pipe(
          Effect.provide(EventRepeatStore.layer(mixedDb)),
        ),
      );

      expectD1Failure(listOpenExit, "event-repeat.listParse");

      const listAllExit = yield* Effect.exit(
        Effect.flatMap(EventRepeatStore, store => store.listAll(JSON.stringify([CHANNEL]), 10)).pipe(
          Effect.provide(EventRepeatStore.layer(mixedDb)),
        ),
      );

      expectD1Failure(listAllExit, "event-repeat.listParse");
    }));

  suite.effect("preserves invalid due rows in listDue and backs off invalid occurrence JSON in maintenance", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const valid = sampleRepeatRow(BATCH_ID);
      const invalid = { ...sampleRepeatRow(THIRD_ID), revision: 0 };

      const due = yield* Effect.flatMap(EventRepeatStore, store => store.listDue(NOW_MS, 10)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({ all: async () => [valid, invalid] }))),
      );

      assert.strictEqual(due.length, 2);
      assert.strictEqual(due[0] !== undefined && Option.isSome(due[0]), true);
      assert.strictEqual(due[1] !== undefined && Option.isNone(due[1]), true);

      const deferred: number[] = [];

      const maintDb: D1Database = {
        prepare(sql) {
          const statement: D1PreparedStatement = {
            bind(...values) {
              if (sql.includes("UPDATE event_repeat_creates")) {
                const dueAt = Schema.decodeUnknownOption(Schema.Number)(values[0]);

                if (Option.isSome(dueAt)) deferred.push(dueAt.value);
              }

              return statement;
            },
            first: async () => null,
            all: async () => {
              const copied = JSON.parse("[]");

              copied.push(invalid, { ...valid, occurrence_ids_json: "not-json" });

              return { results: copied };
            },
            run: async () => runResult(0),
          };

          return statement;
        },
      };

      const maintResult = yield* runEventRepeatMaintenance(EMPTY_OBJECTS, NOW).pipe(
        Effect.provide(EventRepeatStore.layer(maintDb)),
      );

      assert.strictEqual(maintResult.scannedBatches, 2);
      assert.strictEqual(maintResult.peekedOccurrences, 0);
      assert.deepStrictEqual(deferred, [NOW_MS + EVENT_REPEAT_ERROR_BACKOFF_MS]);

      const realStore = yield* EventRepeatStore;

      const insertedBadInput = yield* realStore.insertIgnore({
        id: BATCH_ID,
        creatorId: MEMBER,
        channelId: CHANNEL,
        keyDigest: KEY_DIGEST,
        inputDigest: INPUT_DIGEST,
        inputJson: "{}",
        occurrenceIdsJson: JSON.stringify([BATCH_ID, SECOND_ID]),
        occurrenceStates: "uu",
        totalCount: 2,
        firstStartsAt: FUTURE,
        leaseOwner: "owner-1",
        leaseUntil: NOW_MS - 1000,
        nowIso: NOW,
      });

      assert.strictEqual(insertedBadInput, true);

      database.prepare("UPDATE event_repeat_creates SET reconcile_due_at = ? WHERE id = ?").run(NOW_MS - 1000, BATCH_ID);
      const realMaint = yield* runEventRepeatMaintenance(EMPTY_OBJECTS, NOW);
      assert.strictEqual(realMaint.scannedBatches, 1);

      const rowAfter = yield* realStore.readRawRow(BATCH_ID);
      assert.strictEqual(rowAfter?.reconcile_due_at, NOW_MS + EVENT_REPEAT_ERROR_BACKOFF_MS);
    }));

  suite.effect("decodes confirmLease results for zero and one change with valid, absent, and malformed rows", () =>
    Effect.gen(function* () {
      const scope = { eventId: BATCH_ID, creatorId: MEMBER, channelId: CHANNEL };

      const leaseInput = {
        batchId: BATCH_ID,
        leaseOwner: "owner-1",
        resumed: false,
        nowMs: NOW_MS,
        nowIso: NOW,
        renewBefore: NOW_MS + 30_000,
        nextLeaseUntil: NOW_MS + 45_000,
        scope,
      };

      const validLease = yield* Effect.flatMap(EventRepeatStore, store => store.confirmLease(leaseInput)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, [{ lease_until: NOW_MS + 45_000, first_starts_at: FUTURE }]),
        }))),
      );

      assert.strictEqual(validLease.changes, 1);
      assert.strictEqual(Option.isSome(validLease.row), true);

      const absentLease = yield* Effect.flatMap(EventRepeatStore, store => store.confirmLease(leaseInput)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, []),
        }))),
      );

      assert.strictEqual(absentLease.changes, 1);
      assert.strictEqual(Option.isNone(absentLease.row), true);

      const malformedLease = yield* Effect.flatMap(EventRepeatStore, store => store.confirmLease(leaseInput)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, [{ lease_until: "bad", first_starts_at: "" }]),
        }))),
      );

      assert.strictEqual(malformedLease.changes, 1);
      assert.strictEqual(Option.isNone(malformedLease.row), true);

      const zeroChanges = yield* Effect.flatMap(EventRepeatStore, store => store.confirmLease(leaseInput)).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(0, []),
        }))),
      );

      assert.strictEqual(zeroChanges.changes, 0);
      assert.strictEqual(Option.isNone(zeroChanges.row), true);

      const occurrenceRequest = {
        writer: { batchId: BATCH_ID, leaseOwner: "owner-1", resumed: false },
        eventId: BATCH_ID,
        creatorId: MEMBER,
        channelId: CHANNEL,
        nowMs: NOW_MS,
      };

      const okConfirm = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, [{ lease_until: NOW_MS + 45_000, first_starts_at: FUTURE }]),
        }))),
      );

      assert.strictEqual(okConfirm.kind, "ok");

      const unavailableAbsent = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, []),
        }))),
      );

      assert.strictEqual(unavailableAbsent.kind, "unavailable");

      if (unavailableAbsent.kind === "unavailable") {
        assert.strictEqual(unavailableAbsent.cause instanceof Error ? unavailableAbsent.cause.message : "", "Repeat lease confirmation returned no lease row.");
      }

      const unavailableMalformed = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, [{ lease_until: 12.5, first_starts_at: FUTURE }]),
        }))),
      );

      assert.strictEqual(unavailableMalformed.kind, "unavailable");

      if (unavailableMalformed.kind === "unavailable") {
        assert.strictEqual(unavailableMalformed.cause instanceof Error ? unavailableMalformed.cause.message : "", "Repeat lease confirmation returned no lease row.");
      }

      const occurrenceStoreBoom = new Error("confirmLease store failed");

      const unavailableStore = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => { throw occurrenceStoreBoom; },
        }))),
      );

      assert.strictEqual(unavailableStore.kind, "unavailable");

      if (unavailableStore.kind === "unavailable") {
        assert.isTrue(!(unavailableStore.cause instanceof Error) && unavailableStore.cause.kind === "store");

        if (!(unavailableStore.cause instanceof Error) && unavailableStore.cause.kind === "store") {
          assert.isTrue(unavailableStore.cause.error instanceof D1Failed);
          assert.strictEqual(unavailableStore.cause.error.operation, "event-repeat.confirmLease");
          assert.strictEqual(unavailableStore.cause.error.cause, occurrenceStoreBoom);
        }
      }

      const deniedZeroChanges = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(0, []),
          first: async () => null,
        }))),
      );

      assert.strictEqual(deniedZeroChanges.kind, "denied");

      if (deniedZeroChanges.kind === "denied") {
        assert.strictEqual(deniedZeroChanges.status, 409);
      }

      const readNowBoom = new Error("clock unavailable");

      const unavailableReadNow = yield* confirmEventRepeatOccurrence({
        ...occurrenceRequest,
        readNowMs: () => { throw readNowBoom; },
      }).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(1, [{ lease_until: NOW_MS + 45_000, first_starts_at: FUTURE }]),
        }))),
      );

      assert.strictEqual(unavailableReadNow.kind, "unavailable");

      if (unavailableReadNow.kind === "unavailable") {
        assert.isTrue(!(unavailableReadNow.cause instanceof Error) && unavailableReadNow.cause.kind === "store");

        if (!(unavailableReadNow.cause instanceof Error) && unavailableReadNow.cause.kind === "store") {
          assert.strictEqual(unavailableReadNow.cause.error.operation, "event-repeat.readNowMs");
          assert.strictEqual(unavailableReadNow.cause.error.cause, readNowBoom);
        }
      }

      const repeatInput = decodeEventInput({
        kind: "general",
        title: "Repeat Op Retention",
        description: "",
        startsAt: FUTURE,
        endsAt: "2026-11-10T04:00:00.000Z",
        timeZone: "America/Chicago",
        channelId: CHANNEL,
        status: "published",
        options: [{ id: "yes", label: "Going", capacity: null }],
        repeat: { frequency: "weekly", interval: 1, count: 2 },
      });

      const insertBoom = new Error("insertIgnore failed");

      const insertUnavailable = yield* beginEventRepeatCreate(EMPTY_OBJECTS, {
        actorId: MEMBER,
        key: "repeat-op-insert",
        input: repeatInput,
        occurrenceIds: [BATCH_ID, SECOND_ID],
        now: NOW,
      }).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => { throw insertBoom; },
        }))),
      );

      assert.strictEqual(insertUnavailable.kind, "unavailable");

      if (insertUnavailable.kind === "unavailable") {
        assert.isTrue(!(insertUnavailable.cause instanceof Error) && insertUnavailable.cause.kind === "store");

        if (!(insertUnavailable.cause instanceof Error) && insertUnavailable.cause.kind === "store") {
          assert.strictEqual(insertUnavailable.cause.error.operation, "event-repeat.insertIgnore");
          assert.strictEqual(insertUnavailable.cause.error.cause, insertBoom);
        }
      }

      const readRawBoom = new Error("readRawRow failed");

      const readRawUnavailable = yield* beginEventRepeatCreate(EMPTY_OBJECTS, {
        actorId: MEMBER,
        key: "repeat-op-read-raw",
        input: repeatInput,
        occurrenceIds: [BATCH_ID, SECOND_ID],
        now: NOW,
      }).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => runResult(0),
          first: async () => { throw readRawBoom; },
        }))),
      );

      assert.strictEqual(readRawUnavailable.kind, "unavailable");

      if (readRawUnavailable.kind === "unavailable") {
        assert.isTrue(!(readRawUnavailable.cause instanceof Error) && readRawUnavailable.cause.kind === "store");

        if (!(readRawUnavailable.cause instanceof Error) && readRawUnavailable.cause.kind === "store") {
          assert.strictEqual(readRawUnavailable.cause.error.operation, "event-repeat.readRawRow");
          assert.strictEqual(readRawUnavailable.cause.error.cause, readRawBoom);
        }
      }

      const confirmBoom = new Error("confirmLease failed");

      const claim = {
        id: BATCH_ID,
        totalCount: 2,
        keyDigest: KEY_DIGEST,
        inputDigest: INPUT_DIGEST,
        inserted: true,
        resumed: false,
        firstStartsAt: FUTURE,
        leaseOwner: "owner-1",
      };

      const confirmUnavailable = yield* confirmEventRepeatCreate(claim, NOW).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => { throw confirmBoom; },
        }))),
      );

      assert.strictEqual(confirmUnavailable.kind, "unavailable");

      if (confirmUnavailable.kind === "unavailable") {
        assert.isTrue(!(confirmUnavailable.cause instanceof Error) && confirmUnavailable.cause.kind === "store");

        if (!(confirmUnavailable.cause instanceof Error) && confirmUnavailable.cause.kind === "store") {
          assert.strictEqual(confirmUnavailable.cause.error.operation, "event-repeat.confirmLease");
          assert.strictEqual(confirmUnavailable.cause.error.cause, confirmBoom);
        }
      }

      const invalidTimeConfirm = yield* confirmEventRepeatCreate(claim, "not-a-timestamp").pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({}))),
      );

      assert.strictEqual(invalidTimeConfirm.kind, "unavailable");

      if (invalidTimeConfirm.kind === "unavailable") {
        assert.isTrue(!(invalidTimeConfirm.cause instanceof Error) && invalidTimeConfirm.cause.kind === "store");

        if (!(invalidTimeConfirm.cause instanceof Error) && invalidTimeConfirm.cause.kind === "store") {
          assert.strictEqual(invalidTimeConfirm.cause.error.operation, "event-repeat.confirm");
          assert.isTrue(invalidTimeConfirm.cause.error.cause instanceof RangeError);
        }
      }

      const leaseBoom = new LeaseLost("repeat-confirm-lease");

      const leaseFailure = yield* confirmEventRepeatOccurrence(occurrenceRequest).pipe(
        Effect.provide(EventRepeatStore.layer(stubRepeatDb({
          run: async () => { throw leaseBoom; },
        }))),
        Effect.flip,
      );

      assert.strictEqual(leaseFailure.operation, "event-repeat.confirmLease");
      assert.strictEqual(leaseFailure.cause, leaseBoom);
    }));
});
