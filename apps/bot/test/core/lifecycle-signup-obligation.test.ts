import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import * as Schema from "effect/Schema";
import {
  DischargedWithdrawalOutcomeSchema,
  SIGNUP_OBLIGATION_DISCHARGED,
  SIGNUP_OBLIGATION_PENDING,
  SignupObligationState,
  dischargeDecision,
  withdrawalOutcomeOf,
  type DischargedWithdrawalOutcome,
  type SignupObligationStatus,
} from "@tiger/core/lifecycle/signup-obligation";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, roleOptions, type GuildEvent } from "../../src/events-domain.ts";
import { syncRaidRecord } from "../../src/events-raid-record.ts";
import {
  applySignupDecision,
  dischargeSignupObligation,
  ensureSignupOwnerSchema,
  hasPendingSignupObligations,
  listPendingSignupObligations,
  memberDecisionSeq,
  peekSignupReplay,
  type SignupOwnerAdapter,
  type SignupOwnerSql,
} from "../../src/events-signup-owner.ts";
import { drainPendingSignupObligations } from "../../src/events-signup-projection.ts";
import { sqliteEventSql } from "../event-store-fixture.ts";
import { run } from "../run-effect.ts";

const EVENT_ID = "0123456789abcdef";

const CHANNEL_ID = "300000000000000002";

const OFFICER_ID = "400000000000000009";

const MEMBER_A = "400000000000000001";

const MEMBER_B = "400000000000000002";

const MEMBER_C = "400000000000000003";

const NOW = "2026-11-02T18:00:00.000Z";

const START = "2026-11-04T02:00:00.000Z";

const END = "2026-11-04T04:00:00.000Z";

const decodeStatus = Schema.decodeUnknownSync(SignupObligationState);

const decodeOutcome = Schema.decodeUnknownSync(DischargedWithdrawalOutcomeSchema);

const decodeStoredObligation = Schema.decodeUnknownSync(Schema.Struct({
  status: SignupObligationState,
  outcome: Schema.NullOr(DischargedWithdrawalOutcomeSchema),
  had_place: Schema.Literals([0, 1]),
  keep_outcome: Schema.Literals([0, 1]),
}));

interface RecordedSqlCall {
  readonly query: string;
  readonly bindings: readonly (string | number | null)[];
}

function normalizeSql(query: string): string {
  return query.replace(/\s+/gu, " ").trim();
}

function makeRaidEvent(optional = true): GuildEvent {
  const input = decodeEventInput({
    kind: "raid",
    optional,
    title: "Synth Raid",
    description: "",
    startsAt: START,
    endsAt: END,
    timeZone: "America/Chicago",
    channelId: CHANNEL_ID,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
    reminderMinutes: [30],
    repeat: null,
  });

  return {
    ...input,
    id: EVENT_ID,
    creatorId: OFFICER_ID,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees: [],
  };
}

const signupDefaults = { now: NOW, roles: [], reason: undefined, replaceReply: undefined };

function createSpySql(database: DatabaseSync) {
  const base = sqliteEventSql(database);
  const calls: RecordedSqlCall[] = [];

  const sql: SignupOwnerSql = {
    ...base,
    exec: (query, ...bindings) => {
      calls.push({ query: normalizeSql(query), bindings });

      return base.exec(query, ...bindings);
    },
  };

  return {
    sql,
    drain: (): readonly RecordedSqlCall[] => calls.splice(0, calls.length),
  };
}

function createAdapter(sql: SignupOwnerSql, initialEvent: GuildEvent) {
  let saved = initialEvent;

  const adapter: SignupOwnerAdapter = {
    sql,
    isDeleting: () => false,
    readEvent: () => saved,
    withEffectiveOptional: event => event,
    saveEvent: (_original, _effective, updated) => {
      saved = updated;
    },
  };

  return { adapter, current: () => saved };
}

function expectedOutcome(status: SignupObligationStatus | null, outcome: DischargedWithdrawalOutcome | null, hadPlace: boolean | null) {
  if (status === null) return undefined;

  if (status === "discharged") return outcome ?? (hadPlace === true ? "released" : "unchanged");

  return hadPlace === true ? "released" : "pending";
}

describe("signup-obligation pure decisions", () => {
  it("validates obligation status and discharged outcome schemas", () => {
    assert.equal(decodeStatus("pending"), SIGNUP_OBLIGATION_PENDING);
    assert.equal(decodeStatus("discharged"), SIGNUP_OBLIGATION_DISCHARGED);
    assert.throws(() => decodeStatus("open"));
    assert.throws(() => decodeStatus(""));
    assert.throws(() => decodeStatus(null));

    assert.equal(decodeOutcome("released"), "released");
    assert.equal(decodeOutcome("unchanged"), "unchanged");
    assert.throws(() => decodeOutcome("pending"));
    assert.throws(() => decodeOutcome(""));
    assert.throws(() => decodeOutcome(null));
  });

  it("computes withdrawalOutcomeOf across all 27 status, outcome, and hadPlace combinations", () => {
    const statuses: readonly (SignupObligationStatus | null)[] = [null, "pending", "discharged"];
    const outcomes: readonly (DischargedWithdrawalOutcome | null)[] = [null, "released", "unchanged"];
    const places: readonly (boolean | null)[] = [null, false, true];
    let checked = 0;

    for (const status of statuses) {
      for (const outcome of outcomes) {
        for (const hadPlace of places) {
          const actual = withdrawalOutcomeOf(status, outcome, hadPlace);

          const expected = expectedOutcome(status, outcome, hadPlace);

          assert.equal(actual, expected, `status=${String(status)} outcome=${String(outcome)} hadPlace=${String(hadPlace)}`);
          checked += 1;
        }
      }
    }

    assert.equal(checked, 27);
  });

  it("computes dischargeDecision across all 18 absent, pending, and discharged row combinations", () => {
    let checked = 0;

    for (const released of [false, true]) {
      assert.deepEqual(dischargeDecision(null, released), { action: "noop", outcome: null });
      checked += 1;
    }

    const statuses: readonly SignupObligationStatus[] = ["pending", "discharged"];

    for (const status of statuses) {
      for (const hadPlace of [false, true]) {
        for (const keepOutcome of [false, true]) {
          for (const released of [false, true]) {
            const actual = dischargeDecision({ status, hadPlace, keepOutcome }, released);

            if (status !== "pending") {
              assert.deepEqual(actual, { action: "noop", outcome: null });
            } else {
              const expectedOutcome: DischargedWithdrawalOutcome = hadPlace || released ? "released" : "unchanged";

              if (keepOutcome) {
                assert.deepEqual(actual, {
                  action: "keep",
                  nextStatus: "discharged",
                  outcome: expectedOutcome,
                });
              } else {
                assert.deepEqual(actual, {
                  action: "delete",
                  outcome: expectedOutcome,
                });
              }
            }

            checked += 1;
          }
        }
      }
    }

    assert.equal(checked, 18);
  });
});

describe("signup-obligation SQL differential checks", () => {
  it("matches dischargeSignupObligation against dischargeDecision and exact SQL across all row states", () => {
    let checked = 0;

    for (const released of [false, true]) {
      const database = new DatabaseSync(":memory:");
      const spy = createSpySql(database);
      ensureSignupOwnerSchema(spy.sql);
      spy.drain();

      const expected = dischargeDecision(null, released);
      const actual = dischargeSignupObligation(spy.sql, 1, released);
      const calls = spy.drain();

      assert.equal(actual, expected.outcome);
      assert.equal(calls.filter(call => !call.query.startsWith("SELECT")).length, 0);
      database.close();
      checked += 1;
    }

    const existingOutcomesByStatus: readonly (readonly [SignupObligationStatus, readonly (DischargedWithdrawalOutcome | null)[]])[] = [
      ["pending", [null]],
      ["discharged", [null, "released", "unchanged"]],
    ];

    for (const [status, existingOutcomes] of existingOutcomesByStatus) {
      for (const existingOutcome of existingOutcomes) {
        for (const hadPlace of [false, true]) {
          for (const keepOutcome of [false, true]) {
            for (const released of [false, true]) {
              const database = new DatabaseSync(":memory:");
              const spy = createSpySql(database);
              ensureSignupOwnerSchema(spy.sql);

              database.prepare(
                "INSERT INTO event_signup_obligations (decision_seq, kind, event_id, event_version, member_id, decided_at, had_place, joined_at, event_optional, source, status, outcome, keep_outcome) VALUES (1, 'raid_withdrawal', ?, 1, ?, ?, ?, NULL, 1, 'addon', ?, ?, ?)",
              ).run(EVENT_ID, MEMBER_A, NOW, hadPlace ? 1 : 0, status, existingOutcome, keepOutcome ? 1 : 0);
              spy.drain();

              const expected = dischargeDecision({ status, hadPlace, keepOutcome }, released);
              const specAction = status !== "pending" ? "noop" : keepOutcome ? "keep" : "delete";
              const specOutcome = status !== "pending" ? null : hadPlace || released ? "released" : "unchanged";
              const actual = dischargeSignupObligation(spy.sql, 1, released);
              const calls = spy.drain();
              const writes = calls.filter(call => !call.query.startsWith("SELECT"));

              const after = database.prepare(
                "SELECT status, outcome, had_place, keep_outcome FROM event_signup_obligations WHERE decision_seq = 1",
              ).get();

              assert.equal(expected.action, specAction);
              assert.equal(expected.outcome, specOutcome);
              assert.equal(actual, specOutcome);
              assert.equal(actual, expected.outcome);

              if (expected.action === "noop") {
                assert.deepEqual(writes, []);
                assert.notEqual(after, undefined);
                const decoded = decodeStoredObligation(after);
                assert.equal(decoded.status, status);
                assert.equal(decoded.outcome, existingOutcome);
              } else if (expected.action === "keep") {
                assert.equal(writes.length, 1);
                assert.notEqual(after, undefined);
                const decoded = decodeStoredObligation(after);
                assert.equal(decoded.status, expected.nextStatus);
                assert.equal(decoded.outcome, expected.outcome);
              } else {
                assert.equal(writes.length, 1);
                assert.equal(after, undefined);
              }

              const second = dischargeSignupObligation(spy.sql, 1, !released);
              const secondWrites = spy.drain().filter(call => !call.query.startsWith("SELECT"));

              assert.equal(second, null);
              assert.deepEqual(secondWrites, []);

              if (expected.action === "keep") {
                const afterSecond = decodeStoredObligation(
                  database.prepare("SELECT status, outcome, had_place, keep_outcome FROM event_signup_obligations WHERE decision_seq = 1").get(),
                );

                assert.equal(afterSecond.status, expected.nextStatus);
                assert.equal(afterSecond.outcome, expected.outcome);
              }

              database.close();
              checked += 1;
            }
          }
        }
      }
    }

    assert.equal(checked, 34);
  });

  it("matches peekSignupReplay against withdrawalOutcomeOf across all obligation states on SQLite", () => {
    const cases: readonly {
      readonly label: string;
      readonly status: SignupObligationStatus | null;
      readonly outcome: DischargedWithdrawalOutcome | null;
      readonly hadPlace: boolean | null;
    }[] = [
      { label: "absent", status: null, outcome: null, hadPlace: null },
      ...([
        "pending",
        "discharged",
      ] as const).flatMap(status =>
        ([null, "released", "unchanged"] as const).flatMap(outcome =>
          ([false, true] as const).map(hadPlace => ({
            label: `${status}:${String(outcome)}:${String(hadPlace)}`,
            status,
            outcome,
            hadPlace,
          })),
        ),
      ),
    ];

    for (const item of cases) {
      const database = new DatabaseSync(":memory:");
      const sql = sqliteEventSql(database);
      ensureSignupOwnerSchema(sql);
      const { adapter } = createAdapter(sql, makeRaidEvent(true));
      const operation = { id: `op:${item.label}`, digest: "a".repeat(64) };

      database.prepare(
        "INSERT INTO event_signup_receipts (member_id, operation_id, digest, decision_seq, event_version, outcome, changed, payload) VALUES (?, ?, ?, 1, 1, 'applied', 1, ?)",
      ).run(
        MEMBER_A,
        operation.id,
        operation.digest,
        JSON.stringify({ optionLabel: null, unofficial: false, previous: null, after: null }),
      );

      if (item.status !== null && item.hadPlace !== null) {
        database.prepare(
          "INSERT INTO event_signup_obligations (decision_seq, kind, event_id, event_version, member_id, decided_at, had_place, joined_at, event_optional, source, status, outcome, keep_outcome) VALUES (1, 'raid_withdrawal', ?, 1, ?, ?, ?, NULL, 1, 'addon', ?, ?, 1)",
        ).run(EVENT_ID, MEMBER_A, NOW, item.hadPlace ? 1 : 0, item.status, item.outcome);
      }

      const replayed = peekSignupReplay(adapter, MEMBER_A, operation);
      const expected = withdrawalOutcomeOf(item.status, item.outcome, item.hadPlace);

      const specExpected = expectedOutcome(item.status, item.outcome, item.hadPlace);

      assert.equal(expected, specExpected, item.label);
      assert.ok(replayed !== null && "event" in replayed && replayed.receipt?.outcome === "applied", item.label);
      assert.equal(replayed.withdrawalOutcome, specExpected, item.label);
      assert.equal(replayed.withdrawalOutcome, expected, item.label);
      assert.equal(replayed.receipt.withdrawalOutcome, specExpected, item.label);
      assert.equal("withdrawalOutcome" in replayed, specExpected !== undefined, item.label);
      assert.equal("withdrawalOutcome" in replayed.receipt, specExpected !== undefined, item.label);
      database.close();
    }

    assert.equal(cases.length, 13);
  });

  it("stores a withdrawal obligation that hasPendingSignupObligations and listPendingSignupObligations report", () => {
    for (const hadPlace of [false, true]) {
      for (const keyed of [false, true]) {
        const database = new DatabaseSync(":memory:");
        const sql = sqliteEventSql(database);
        ensureSignupOwnerSchema(sql);
        const { adapter } = createAdapter(sql, makeRaidEvent(true));

        if (hadPlace) {
          const joined = applySignupDecision(adapter, {
            memberId: MEMBER_A,
            displayName: "SynthA",
            optionId: "dps",
            ...signupDefaults,
            operation: undefined,
          });

          assert.ok("event" in joined);
        }

        const operation = keyed ? { id: `op:w:${String(hadPlace)}`, digest: "b".repeat(64) } : undefined;

        const withdrew = applySignupDecision(adapter, {
          memberId: MEMBER_A,
          displayName: "SynthA",
          optionId: null,
          ...signupDefaults,
          operation,
          source: "addon",
          recordWithdrawalObligation: true,
        });

        assert.ok("event" in withdrew);
        assert.equal(withdrew.withdrawalOutcome, withdrawalOutcomeOf("pending", null, hadPlace));
        assert.equal(hasPendingSignupObligations(sql), true);

        const pendingRows = listPendingSignupObligations(sql, 10);

        assert.equal(pendingRows.length, 1);
        assert.equal(pendingRows[0]?.hadPlace, hadPlace);

        const stored = decodeStoredObligation(
          database.prepare("SELECT status, outcome, had_place, keep_outcome FROM event_signup_obligations WHERE decision_seq = ?")
            .get(pendingRows[0]?.decisionSeq ?? -1),
        );

        assert.equal(stored.status, "pending");
        assert.equal(stored.outcome, null);
        assert.equal(stored.had_place, hadPlace ? 1 : 0);
        assert.equal(stored.keep_outcome, keyed ? 1 : 0);
        database.close();
      }
    }
  });

  it("drains pending obligations once through events-signup-projection and keeps discharged outcomes stable", async () => {
    const { database: d1Database, d1 } = openMigratedDatabase();
    const doDatabase = new DatabaseSync(":memory:");

    try {
      d1Database.prepare(
        "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'SynthA', 'raider', '[]', ?), (?, 'SynthB', 'raider', '[]', ?), (?, 'SynthC', 'raider', '[]', ?)",
      ).run(MEMBER_A, NOW, MEMBER_B, NOW, MEMBER_C, NOW);
      d1Database.prepare(
        "INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'FirstA', 'LastA', 'warrior', 'arms', 'melee', 1), (2, ?, 'FirstB', 'LastB', 'priest', 'holy', 'healer', 1), (3, ?, 'FirstC', 'LastC', 'mage', 'fire', 'ranged', 1)",
      ).run(MEMBER_A, MEMBER_B, MEMBER_C);

      const sql = sqliteEventSql(doDatabase);
      ensureSignupOwnerSchema(sql);
      const { adapter, current } = createAdapter(sql, makeRaidEvent(true));

      const joinedA = applySignupDecision(adapter, {
        memberId: MEMBER_A,
        displayName: "SynthA",
        optionId: "dps",
        ...signupDefaults,
        operation: { id: "op:join-a", digest: "1".repeat(64) },
      });

      assert.ok("event" in joinedA);
      await run(d1, syncRaidRecord(current(), NOW));

      const opWithdrawA = { id: "op:out-a", digest: "2".repeat(64) };
      const opWithdrawB = { id: "op:out-b", digest: "3".repeat(64) };

      const leftA = applySignupDecision(adapter, {
        memberId: MEMBER_A,
        displayName: "SynthA",
        optionId: null,
        ...signupDefaults,
        operation: opWithdrawA,
        source: "addon",
        recordWithdrawalObligation: true,
      });

      const leftB = applySignupDecision(adapter, {
        memberId: MEMBER_B,
        displayName: "SynthB",
        optionId: null,
        ...signupDefaults,
        operation: opWithdrawB,
        source: "website",
        recordWithdrawalObligation: true,
      });

      const leftC = applySignupDecision(adapter, {
        memberId: MEMBER_C,
        displayName: "SynthC",
        optionId: null,
        ...signupDefaults,
        operation: undefined,
        source: "chat",
        recordWithdrawalObligation: true,
      });

      assert.ok("event" in leftA && leftA.withdrawalOutcome === "released");
      assert.ok("event" in leftB && leftB.withdrawalOutcome === "pending");
      assert.ok("event" in leftC && leftC.withdrawalOutcome === "pending");

      const store = {
        listPendingSignupObligations: (limit?: number) => listPendingSignupObligations(sql, limit),
        memberDecisionSeq: (memberId: string) => memberDecisionSeq(sql, memberId),
        dischargeSignupObligation: (decisionSeq: number, released: boolean) => dischargeSignupObligation(sql, decisionSeq, released),
      };

      const discharged: { readonly seq: number; readonly outcome: DischargedWithdrawalOutcome }[] = [];

      const firstDrain = await run(d1, drainPendingSignupObligations(store, (seq, outcome) => {
        discharged.push({ seq, outcome });
      }));

      assert.equal(firstDrain, 3);
      assert.deepEqual(discharged.map(item => item.outcome), ["released", "unchanged", "unchanged"]);
      assert.equal(hasPendingSignupObligations(sql), false);

      const secondDrain = await run(d1, drainPendingSignupObligations(store));

      assert.equal(secondDrain, 0);

      const replayA = peekSignupReplay(adapter, MEMBER_A, opWithdrawA);
      const replayB = peekSignupReplay(adapter, MEMBER_B, opWithdrawB);

      assert.ok(replayA !== null && "event" in replayA && replayA.withdrawalOutcome === "released");
      assert.ok(replayB !== null && "event" in replayB && replayB.withdrawalOutcome === "unchanged");

      const remainingCount = doDatabase.prepare("SELECT COUNT(*) AS n FROM event_signup_obligations").get()?.["n"];

      assert.equal(remainingCount, 2);
    } finally {
      doDatabase.close();
      d1Database.close();
    }
  });
});
