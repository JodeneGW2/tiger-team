import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { awayConfirm, awayCreate, awayEdit, awayRemove } from "../../src/domain/member-commands.ts";
import { run } from "../run-effect.ts";
import { openMigratedDatabase, requireRow, selectRow } from "../../../../packages/core/test/data-test-adapter.ts";

const NOW = "2026-09-18T16:00:00.000Z";

const LATER = "2026-09-18T16:05:00.000Z";

const REJOIN_AT = "2026-09-18T16:01:00.000Z";

const SEEDED_AT = "2026-09-18T12:00:00.000Z";

const OLD_OUT_AT = "2026-09-17T10:00:00.000Z";

const MEMBER = { member_id: "member-1" } as const;

const OTHER = { member_id: "member-2" } as const;

const countRow = Schema.Struct({ count: Schema.Finite });

const signupRow = Schema.Struct({ state: Schema.String, updated_at: Schema.String });

const draftRow = Schema.Struct({ consumed_at: Schema.NullOr(Schema.String), revision: Schema.Finite });

const absenceRow = Schema.Struct({
  id: Schema.Finite,
  from_date: Schema.String,
  to_date: Schema.String,
  reason_class: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  action_id: Schema.NullOr(Schema.String),
  removal_token: Schema.NullOr(Schema.String),
});

const decodeAbsences = Schema.decodeUnknownSync(Schema.Array(absenceRow));

function createFixture() {
  const { database, d1 } = openMigratedDatabase();

  const data = {
    awayConfirm: (...args: Parameters<typeof awayConfirm>) => run(d1, awayConfirm(...args)),
    awayCreate: (...args: Parameters<typeof awayCreate>) => run(d1, awayCreate(...args)),
    awayEdit: (...args: Parameters<typeof awayEdit>) => run(d1, awayEdit(...args)),
    awayRemove: (...args: Parameters<typeof awayRemove>) => run(d1, awayRemove(...args)),
  };

  const insertMember = database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-09-01T00:00:00.000Z')",
  );

  insertMember.run(MEMBER.member_id, "Raider One", "raider");
  insertMember.run(OTHER.member_id, "Raider Two", "raider");

  const seedRaid = (id: number, startsAt: string, status = "planned"): void => {
    database.prepare(
      "INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Synthetic Raid', 20, ?)",
    ).run(id, startsAt, startsAt, status);
  };

  const seedSignup = (raidId: number, memberId: string, state: string, updatedAt = SEEDED_AT): void => {
    database.prepare(
      "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, NULL, ?, ?)",
    ).run(raidId, memberId, state, updatedAt);
  };

  const readSignup = (raidId: number, memberId: string = MEMBER.member_id) =>
    requireRow(database, "SELECT state, updated_at FROM signups WHERE raid_id = ? AND member_id = ?", [raidId, memberId], signupRow);

  const readDraft = (id: string) =>
    selectRow(database, "SELECT consumed_at, revision FROM member_command_actions WHERE id = ?", [id], draftRow);

  const absenceCount = (memberId: string = MEMBER.member_id): number =>
    requireRow(database, "SELECT COUNT(*) AS count FROM absences WHERE member_id = ?", [memberId], countRow).count;

  const readAbsences = (memberId: string = MEMBER.member_id) =>
    decodeAbsences(
      database.prepare(
        "SELECT id, from_date, to_date, reason_class, created_at, action_id, removal_token FROM absences WHERE member_id = ? ORDER BY id",
      ).all(memberId),
    );

  const createDraft = async (
    fromDate = "2026-09-23",
    toDate = "2026-09-24",
    reasonClass = "work",
    now = NOW,
  ): Promise<string> => {
    const created = await data.awayCreate(MEMBER, { fromDate, toDate, reasonClass, now });

    assert.equal(created.outcome, "created");
    assert.ok(created.draft !== undefined);

    return created.draft.id;
  };

  return {
    database,
    d1,
    data,
    seedRaid,
    seedSignup,
    readSignup,
    readDraft,
    absenceCount,
    readAbsences,
    createDraft,
  };
}

function interceptFirstBatch(d1: D1Database, onBeforeBatch: () => void | Promise<void>) {
  const baseBatch = d1.batch;

  if (baseBatch === undefined) throw new Error("SQLite D1 adapter must provide batch");

  let intercepted = false;

  const db: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      if (!intercepted) {
        intercepted = true;
        await onBeforeBatch();
      }

      return baseBatch.call(d1, statements);
    },
  };

  return { db, intercepted: () => intercepted };
}

test("awayConfirm saves one notice and withdraws all matching future signups", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedRaid(2, "2026-09-25T01:00:00.000Z");
  f.seedRaid(3, "2026-09-24T02:00:00.000Z", "cancelled");
  f.seedRaid(4, "2026-09-26T01:00:00.000Z");
  f.seedRaid(5, "2026-09-18T01:00:00.000Z", "done");
  f.seedRaid(6, "2026-09-24T03:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");
  f.seedSignup(2, MEMBER.member_id, "tentative");
  f.seedSignup(3, MEMBER.member_id, "in");
  f.seedSignup(4, MEMBER.member_id, "in");
  f.seedSignup(5, MEMBER.member_id, "in");
  f.seedSignup(6, MEMBER.member_id, "out", OLD_OUT_AT);
  f.seedSignup(1, OTHER.member_id, "in");

  const draftId = await f.createDraft("2026-09-23", "2026-09-24", "travel");
  const result = await f.data.awayConfirm(MEMBER, { id: draftId, now: NOW });

  assert.equal(result.outcome, "confirmed");
  assert.equal(result.withdrawnSignups, 2);
  assert.ok(result.absence !== undefined);
  assert.equal(result.absence.fromDate, "2026-09-23");
  assert.equal(result.absence.toDate, "2026-09-24");
  assert.equal(result.absence.reasonClass, "travel");
  assert.equal(result.absence.createdAt, NOW);
  assert.equal(f.absenceCount(), 1);
  assert.equal(f.readAbsences()[0]?.action_id, draftId);
  assert.equal(f.readAbsences()[0]?.removal_token, result.absence.removalToken);
  assert.deepEqual(f.readDraft(draftId), { consumed_at: NOW, revision: 0 });
  assert.deepEqual(f.readSignup(1), { state: "out", updated_at: NOW });
  assert.deepEqual(f.readSignup(2), { state: "out", updated_at: NOW });
  assert.deepEqual(f.readSignup(3), { state: "in", updated_at: SEEDED_AT });
  assert.deepEqual(f.readSignup(4), { state: "in", updated_at: SEEDED_AT });
  assert.deepEqual(f.readSignup(5), { state: "in", updated_at: SEEDED_AT });
  assert.deepEqual(f.readSignup(6), { state: "out", updated_at: OLD_OUT_AT });
  assert.deepEqual(f.readSignup(1, OTHER.member_id), { state: "in", updated_at: SEEDED_AT });
});

test("stale duplicate confirm at the same timestamp does not re-create a removed notice or erase a newer signup", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");

  const draftId = await f.createDraft();

  const race = interceptFirstBatch(f.d1, async () => {
    const first = await f.data.awayConfirm(MEMBER, { id: draftId, now: NOW });

    assert.equal(first.outcome, "confirmed");
    assert.ok(first.absence !== undefined);
    f.database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(REJOIN_AT, MEMBER.member_id);
    assert.equal(await f.data.awayRemove(MEMBER, { removalToken: first.absence.removalToken }), "removed");
    assert.equal(f.absenceCount(), 0);
  });

  const stale = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: NOW }));

  assert.equal(race.intercepted(), true);
  assert.equal(f.absenceCount(), 0);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: REJOIN_AT });
  assert.equal(stale.outcome, "already_confirmed");
  assert.equal(stale.withdrawnSignups, 0);
});

for (const secondNow of [NOW, LATER] as const) {
  test(`stale duplicate confirm at ${secondNow} leaves a newer signup intact while the first notice remains`, async t => {
    const f = createFixture();

    t.after(() => f.database.close());
    f.seedRaid(1, "2026-09-24T01:00:00.000Z");
    f.seedSignup(1, MEMBER.member_id, "in");

    const draftId = await f.createDraft();
    let originalToken = "";

    const race = interceptFirstBatch(f.d1, async () => {
      const first = await f.data.awayConfirm(MEMBER, { id: draftId, now: NOW });

      assert.equal(first.outcome, "confirmed");
      assert.ok(first.absence !== undefined);
      originalToken = first.absence.removalToken;
      f.database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(REJOIN_AT, MEMBER.member_id);
    });

    const stale = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: secondNow }));

    assert.equal(race.intercepted(), true);
    assert.deepEqual(f.readSignup(1), { state: "in", updated_at: REJOIN_AT });
    assert.equal(f.absenceCount(), 1);
    assert.equal(f.readAbsences()[0]?.removal_token, originalToken);
    assert.equal(stale.outcome, "already_confirmed");
    assert.equal(stale.withdrawnSignups, 0);
  });
}

test("second draft with matching dates inserts no notice and leaves a newer signup intact", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");

  const firstDraftId = await f.createDraft("2026-09-23", "2026-09-24", "work");
  const secondDraftId = await f.createDraft("2026-09-23", "2026-09-24", "family");
  let firstToken = "";

  const first = await f.data.awayConfirm(MEMBER, { id: firstDraftId, now: NOW });

  assert.equal(first.outcome, "confirmed");
  assert.ok(first.absence !== undefined);
  firstToken = first.absence.removalToken;
  f.database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(REJOIN_AT, MEMBER.member_id);

  const duplicate = await f.data.awayConfirm(MEMBER, { id: secondDraftId, now: NOW });

  assert.equal(duplicate.outcome, "already_confirmed");
  assert.equal(duplicate.withdrawnSignups, 0);
  assert.equal(f.absenceCount(), 1);
  assert.equal(f.readAbsences()[0]?.action_id, firstDraftId);
  assert.equal(f.readAbsences()[0]?.removal_token, firstToken);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: REJOIN_AT });

  assert.equal(await f.data.awayRemove(MEMBER, { removalToken: firstToken }), "removed");
  const replayAfterRemove = await f.data.awayConfirm(MEMBER, { id: secondDraftId, now: NOW });

  assert.equal(replayAfterRemove.outcome, "already_confirmed");
  assert.equal(replayAfterRemove.withdrawnSignups, 0);
  assert.equal(f.absenceCount(), 0);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: REJOIN_AT });
});

test("raced second draft with matching dates leaves a newer signup intact", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");

  const firstDraftId = await f.createDraft("2026-09-23", "2026-09-24", "work");
  const secondDraftId = await f.createDraft("2026-09-23", "2026-09-24", "travel");

  const race = interceptFirstBatch(f.d1, async () => {
    const first = await f.data.awayConfirm(MEMBER, { id: firstDraftId, now: NOW });

    assert.equal(first.outcome, "confirmed");
    f.database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(REJOIN_AT, MEMBER.member_id);
  });

  const duplicate = await run(race.db, awayConfirm(MEMBER, { id: secondDraftId, now: NOW }));

  assert.equal(race.intercepted(), true);
  assert.equal(duplicate.outcome, "already_confirmed");
  assert.equal(duplicate.withdrawnSignups, 0);
  assert.equal(f.absenceCount(), 1);
  assert.equal(f.readAbsences()[0]?.action_id, firstDraftId);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: REJOIN_AT });
});

test("awayConfirm rejects a draft edited before batch and leaves old and new signups intact", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedRaid(2, "2026-09-27T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");
  f.seedSignup(2, MEMBER.member_id, "in");

  const draftId = await f.createDraft("2026-09-23", "2026-09-24", "work");

  const race = interceptFirstBatch(f.d1, async () => {
    const edited = await f.data.awayEdit(MEMBER, {
      id: draftId,
      fromDate: "2026-09-26",
      toDate: "2026-09-27",
      reasonClass: "travel",
      now: NOW,
    });

    assert.equal(edited.outcome, "updated");
  });

  const stale = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: NOW }));

  assert.equal(race.intercepted(), true);
  assert.equal(stale.outcome, "unknown");
  assert.equal(stale.withdrawnSignups, 0);
  assert.deepEqual(f.readDraft(draftId), { consumed_at: null, revision: 1 });
  assert.equal(f.absenceCount(), 0);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: SEEDED_AT });
  assert.deepEqual(f.readSignup(2), { state: "in", updated_at: SEEDED_AT });

  const fresh = await f.data.awayConfirm(MEMBER, { id: draftId, now: LATER });

  assert.equal(fresh.outcome, "confirmed");
  assert.equal(fresh.withdrawnSignups, 1);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: SEEDED_AT });
  assert.deepEqual(f.readSignup(2), { state: "out", updated_at: LATER });
});

test("awayConfirm rejects a revision bump with identical dates before batch", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");

  const draftId = await f.createDraft("2026-09-23", "2026-09-24", "work");

  const race = interceptFirstBatch(f.d1, async () => {
    const edited = await f.data.awayEdit(MEMBER, {
      id: draftId,
      fromDate: "2026-09-23",
      toDate: "2026-09-24",
      reasonClass: "work",
      now: NOW,
    });

    assert.equal(edited.outcome, "updated");
  });

  const stale = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: NOW }));

  assert.equal(race.intercepted(), true);
  assert.equal(stale.outcome, "unknown");
  assert.equal(stale.withdrawnSignups, 0);
  assert.deepEqual(f.readDraft(draftId), { consumed_at: null, revision: 1 });
  assert.equal(f.absenceCount(), 0);
  assert.deepEqual(f.readSignup(1), { state: "in", updated_at: SEEDED_AT });
});

test("awayConfirm rejects payload date or reason drift even when revision is unchanged", async t => {
  for (const mutatedPayload of [
    JSON.stringify({ fromDate: "2026-09-26", toDate: "2026-09-27", reasonClass: "work" }),
    JSON.stringify({ fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "family" }),
    JSON.stringify({ fromDate: "2026-09-30", toDate: "2026-09-20", reasonClass: "work" }),
  ]) {
    const f = createFixture();

    t.after(() => f.database.close());
    f.seedRaid(1, "2026-09-24T01:00:00.000Z");
    f.seedSignup(1, MEMBER.member_id, "in");

    const draftId = await f.createDraft("2026-09-23", "2026-09-24", "work");

    const race = interceptFirstBatch(f.d1, () => {
      f.database.prepare("UPDATE member_command_actions SET payload = ? WHERE id = ?").run(mutatedPayload, draftId);
    });

    const stale = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: NOW }));

    assert.equal(race.intercepted(), true);
    assert.equal(stale.outcome, "unknown");
    assert.equal(stale.withdrawnSignups, 0);
    assert.deepEqual(f.readDraft(draftId), { consumed_at: null, revision: 0 });
    assert.equal(f.absenceCount(), 0);
    assert.deepEqual(f.readSignup(1), { state: "in", updated_at: SEEDED_AT });
  }
});

test("awayConfirm rejects demotion, departure, expiry, and deleted draft at batch time without writes", async t => {
  const cases: readonly {
    readonly label: string;
    readonly mutate: (f: ReturnType<typeof createFixture>, draftId: string) => void;
    readonly expectedOutcome: "forbidden" | "not_member" | "expired" | "unknown";
    readonly expectDraftUnconsumed: boolean;
  }[] = [
    {
      label: "demotion",
      mutate: f => {
        f.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER.member_id);
      },
      expectedOutcome: "forbidden",
      expectDraftUnconsumed: true,
    },
    {
      label: "departure",
      mutate: f => {
        f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER.member_id);
      },
      expectedOutcome: "not_member",
      expectDraftUnconsumed: true,
    },
    {
      label: "expiry",
      mutate: (f, draftId) => {
        f.database.prepare("UPDATE member_command_actions SET expires_at = ? WHERE id = ?").run(NOW, draftId);
      },
      expectedOutcome: "expired",
      expectDraftUnconsumed: true,
    },
    {
      label: "deleted draft",
      mutate: (f, draftId) => {
        f.database.prepare("DELETE FROM member_command_actions WHERE id = ?").run(draftId);
      },
      expectedOutcome: "unknown",
      expectDraftUnconsumed: false,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.label, async st => {
      const f = createFixture();

      st.after(() => f.database.close());
      f.seedRaid(1, "2026-09-24T01:00:00.000Z");
      f.seedSignup(1, MEMBER.member_id, "in");

      const draftId = await f.createDraft();

      const race = interceptFirstBatch(f.d1, () => {
        scenario.mutate(f, draftId);
      });

      const result = await run(race.db, awayConfirm(MEMBER, { id: draftId, now: NOW }));

      assert.equal(race.intercepted(), true, scenario.label);
      assert.equal(f.absenceCount(), 0, scenario.label);
      assert.deepEqual(f.readSignup(1), { state: "in", updated_at: SEEDED_AT }, scenario.label);
      assert.equal(result.outcome, scenario.expectedOutcome, scenario.label);
      assert.equal(result.withdrawnSignups, 0, scenario.label);
      assert.equal(f.readDraft(draftId)?.consumed_at ?? null, null, scenario.label);
      assert.equal(f.readDraft(draftId) !== undefined, scenario.expectDraftUnconsumed, scenario.label);
    });
  }
});

test("parallel awayConfirm calls on one draft at the same timestamp commit once", async t => {
  const f = createFixture();

  t.after(() => f.database.close());
  f.seedRaid(1, "2026-09-24T01:00:00.000Z");
  f.seedSignup(1, MEMBER.member_id, "in");

  const draftId = await f.createDraft();

  const [first, second] = await Promise.all([
    f.data.awayConfirm(MEMBER, { id: draftId, now: NOW }),
    f.data.awayConfirm(MEMBER, { id: draftId, now: NOW }),
  ]);

  const outcomes = [first.outcome, second.outcome].sort();
  const withdrawn = [first.withdrawnSignups, second.withdrawnSignups].sort((a, b) => a - b);

  assert.deepEqual(outcomes, ["already_confirmed", "confirmed"]);
  assert.deepEqual(withdrawn, [0, 1]);
  assert.equal(f.absenceCount(), 1);
  assert.deepEqual(f.readSignup(1), { state: "out", updated_at: NOW });
});
