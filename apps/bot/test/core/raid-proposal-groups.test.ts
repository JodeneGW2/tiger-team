import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { run } from "../run-effect.ts";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, readRosterProposal, setSignupGroups, swapRosterProposal } from "../../src/domain/raid-commands.ts";
import { draftSnapshot, type BuildRosterOutcome, type ExpectedDraftSnapshot, type NamedSeatInput } from "../../src/stores/raid-store.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";

const EARLIER = "2026-09-17T12:00:00Z";

const BUILT = "2026-09-18T18:00:00Z";

const LATER = "2026-09-19T18:00:00Z";

const CONFIRMED = "2026-09-20T18:00:00Z";

const EXPIRES = "2026-09-22T00:00:00Z";

const RAID_DAY = "2026-09-22";

const lead = { member_id: "lead" };

let nextCharacter = 100;

function setup(size = 10) {
  const fixture = openMigratedDatabase();

  fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'lead', 'officer', '[\"raid_lead\"]', ?)").run(EARLIER);
  fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, '2026-09-23T01:00:00Z', '2026-09-23T03:00:00Z', 'Hyjal Summit', 'Hyjal Summit', ?, 0, 'planned')").run(size);

  return fixture;
}

function seedRaider(database: DatabaseSync, id: string): string {
  nextCharacter += 1;
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, id, EARLIER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'Warrior', 'Arms', 'melee', 1)")
    .run(nextCharacter, id, `First${nextCharacter}`, `Last${nextCharacter}`);

  return `First${nextCharacter} Last${nextCharacter}`;
}

function seedSignup(database: DatabaseSync, memberId: string, state = "in", group: number | null = null): void {
  const character = Number(database.prepare("SELECT id FROM characters WHERE member_id = ?").get(memberId)?.["id"]);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, raid_group) VALUES (1, ?, ?, ?, ?, ?)").run(memberId, character, state, EARLIER, group);
}

async function resolveExpected(d1: D1Database, value: ExpectedDraftSnapshot | string | null | undefined): Promise<ExpectedDraftSnapshot | null | undefined> {
  if (!Predicate.isString(value)) return value;
  const proposal = await run(d1, readRosterProposal(value));

  return proposal === null ? { id: value, seats: [] } : draftSnapshot(proposal);
}

async function build(d1: D1Database, seats: readonly NamedSeatInput[], proposalId: string, extra: { readonly expectedDraft?: ExpectedDraftSnapshot | string | null; readonly now?: string } = {}): Promise<BuildRosterOutcome> {
  const { now = BUILT, expectedDraft } = extra;
  const resolved = await resolveExpected(d1, expectedDraft);

  if (resolved === undefined) {
    return run(d1, buildRosterProposal(lead, { proposalId, raidId: 1, localDate: RAID_DAY, now, expiresAt: EXPIRES, seats }));
  }

  return run(d1, buildRosterProposal(lead, { proposalId, raidId: 1, localDate: RAID_DAY, now, expiresAt: EXPIRES, seats, expectedDraft: resolved }));
}

async function reason(d1: D1Database, seats: readonly NamedSeatInput[], proposalId = "refused"): Promise<string> {
  const outcome = await build(d1, seats, proposalId);

  assert.equal(outcome.kind, "invalid");

  return outcome.kind === "invalid" ? outcome.reason ?? "" : "";
}

async function action(d1: D1Database, proposalId: string, kind: "confirm" | "swap"): Promise<string> {
  const id = `${kind}-${proposalId}`;

  assert.equal(await run(d1, createProposalAction(lead, { id, proposalId, actorId: "lead", action: kind, payload: "", now: BUILT, expiresAt: EXPIRES })), "created");

  return id;
}

function groupsOf(database: DatabaseSync, table: "signups" | "raid_roster_proposal_members", where = "1 = 1"): unknown[] {
  const key = table === "signups" ? "state" : "seat_kind";

  return database.prepare(`SELECT member_id, ${key} AS kind, raid_group FROM ${table} WHERE ${where} ORDER BY member_id`).all().map(row => [row["member_id"], row["kind"], row["raid_group"]]);
}

test("migration 157 gives a proposal seat an optional group of 1 to 8", () => {
  const { database } = setup();

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('p', 1, 'lead', 'draft', ?, ?)").run(EXPIRES, BUILT);
  seedRaider(database, "one");
  const insert = (group: string) => database.prepare(`INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, raid_group, expected_state, expected_updated_at) VALUES ('p', 1, 'one', ${nextCharacter}, 'melee', 'main', 0, ${group}, 'none', '')`);

  assert.throws(() => insert("0").run(), /CHECK/);
  assert.throws(() => insert("9").run(), /CHECK/);
  assert.throws(() => insert("1.5").run(), /CHECK/);
  insert("NULL").run();
  assert.equal(database.prepare("SELECT raid_group FROM raid_roster_proposal_members").get()?.["raid_group"], null);
  database.close();
});

test("a grouped list needs a group on every main, within the raid groups and five to a group, and none on a reserve", async t => {
  const { database, d1 } = setup(10);

  t.after(() => database.close());
  const names = Array.from({ length: 7 }, (_, i) => seedRaider(database, `p${i}`));

  const main = (i: number, group: number | null | undefined): NamedSeatInput => {
    const character = names[i] ?? "";

    return group === undefined ? { character } : { character, group };
  };

  assert.match(await reason(d1, [main(0, 1), main(1, undefined)]), /Every main needs a group/);
  assert.match(await reason(d1, [main(0, 1), main(1, null)]), /Every main needs a group/);
  assert.match(await reason(d1, [main(0, 3)]), /groups 1 to 2/, "a raid of 10 has two groups");
  assert.match(await reason(d1, [main(0, 0)]), /groups 1 to 2/);
  assert.match(await reason(d1, [main(0, 1.5)]), /groups 1 to 2/);
  assert.match(await reason(d1, [0, 1, 2, 3, 4, 5].map(i => main(i, 1))), /Group 1 has 6 mains/);
  assert.match(await reason(d1, [main(0, 1), { character: names[1] ?? "", seat: "reserve", group: 2 }]), /reserve has no group/);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 0, "a refused list saves nothing");

  const ok = await build(d1, [0, 1, 2, 3, 4].map(i => main(i, 1)).concat(main(5, 2), { character: names[6] ?? "", seat: "reserve" }), "ok");

  assert.equal(ok.kind, "created");
  assert.deepEqual(groupsOf(database, "raid_roster_proposal_members"), [["p0", "main", 1], ["p1", "main", 1], ["p2", "main", 1], ["p3", "main", 1], ["p4", "main", 1], ["p5", "main", 2], ["p6", "reserve", null]]);
});

test("a raid of 25 has five groups and a raid of 40 has eight", async t => {
  for (const [size, last] of [[25, 5], [40, 8]] as const) {
    const { database, d1 } = setup(size);

    t.after(() => database.close());
    const name = seedRaider(database, "one");

    assert.equal((await build(d1, [{ character: name, group: last }], "last")).kind, "created");
    assert.match(await reason(d1, [{ character: name, group: last + 1 }]), new RegExp(`groups 1 to ${last}`, "u"));
  }
});

test("a list with no groups builds as before and confirm leaves the groups of the signups", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const one = seedRaider(database, "one");
  const two = seedRaider(database, "two");

  seedSignup(database, "one", "in", 3);
  seedSignup(database, "two", "in", 4);
  const outcome = await build(d1, [{ character: one }, { character: two, group: null }], "p1");

  assert.equal(outcome.kind, "created");
  assert.deepEqual(groupsOf(database, "raid_roster_proposal_members"), [["one", "main", null], ["two", "main", null]]);
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p1", actionId: await action(d1, "p1", "confirm"), now: CONFIRMED })), "updated");
  assert.deepEqual(groupsOf(database, "signups"), [["one", "in", 3], ["two", "in", 4]]);
});

test("a group change is a different list, and the same groups return the saved draft", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two] = [seedRaider(database, "one"), seedRaider(database, "two")];
  const list = (a: number, b: number) => [{ character: one, group: a }, { character: two, group: b }];

  assert.equal((await build(d1, list(1, 1), "p1")).kind, "created");
  const same = await build(d1, list(1, 1), "p2", { now: LATER });

  assert.equal(same.kind, "existing");
  assert.equal(same.kind === "existing" ? same.proposal.id : "", "p1");
  const retry = await build(d1, list(1, 1), "p1", { now: LATER });

  assert.equal(retry.kind, "existing");
  const moved = await build(d1, list(1, 2), "p3", { now: LATER });

  assert.equal(moved.kind, "created");
  assert.deepEqual(database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all().map(row => ({ ...row })), [{ id: "p1", status: "superseded" }, { id: "p3", status: "draft" }]);
  assert.equal((await build(d1, [{ character: one }, { character: two }], "p4", { now: LATER })).kind, "created", "dropping the groups is a change too");
});

test("a draft changes no signup, a swap hands the group to the replacement, and Confirm sets groups and clears the rest", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two, three] = [seedRaider(database, "one"), seedRaider(database, "two"), seedRaider(database, "three")];

  seedRaider(database, "four");

  seedSignup(database, "one", "in", 7);
  seedSignup(database, "two", "reserve", 7);
  seedSignup(database, "three", "in", 2);
  seedSignup(database, "four", "tentative", 5);
  const before = JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all());
  const built = await build(d1, [{ character: one, group: 1 }, { character: two, seat: "reserve" }, { character: three, group: 2 }], "p1");

  assert.equal(built.kind, "created");
  assert.equal(JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all()), before, "a draft changes no signup");

  const swapId = await action(d1, "p1", "swap");

  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: "p1", actionId: swapId, mainMember: "one", reserveMember: "two", now: BUILT })), "updated");
  assert.deepEqual(groupsOf(database, "raid_roster_proposal_members"), [["one", "reserve", null], ["three", "main", 2], ["two", "main", 1]]);
  assert.equal(JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all()), before, "a swap changes no signup");

  const confirmId = await action(d1, "p1", "confirm");

  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p1", actionId: confirmId, now: CONFIRMED })), "updated");
  assert.deepEqual(groupsOf(database, "signups"), [["four", "out", null], ["one", "reserve", null], ["three", "in", 2], ["two", "in", 1]]);
  database.prepare("UPDATE signups SET raid_group = 4 WHERE member_id = 'one'").run();
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p1", actionId: confirmId, now: CONFIRMED })), "already_done");
  assert.equal(database.prepare("SELECT raid_group FROM signups WHERE member_id = 'one'").get()?.["raid_group"], 4, "a second Confirm changes nothing");
});

test("Confirm gives a seat with no signup its group", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const one = seedRaider(database, "one");

  assert.equal((await build(d1, [{ character: one, group: 2 }], "p1")).kind, "created");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p1", actionId: await action(d1, "p1", "confirm"), now: CONFIRMED })), "updated");
  assert.deepEqual(groupsOf(database, "signups"), [["one", "in", 2]]);
});

test("a swap that finds the main group changed makes no change", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two] = [seedRaider(database, "one"), seedRaider(database, "two")];

  assert.equal((await build(d1, [{ character: one, group: 1 }, { character: two, seat: "reserve" }], "p1")).kind, "created");
  const id = await action(d1, "p1", "swap");

  const racing: D1Database = {
    prepare: query => d1.prepare(query),
    batch: statements => {
      database.prepare("UPDATE raid_roster_proposal_members SET raid_group = 2 WHERE member_id = 'one'").run();

      return d1.batch(statements);
    },
  };

  assert.notEqual(await run(racing, swapRosterProposal(lead, { proposalId: "p1", actionId: id, mainMember: "one", reserveMember: "two", now: BUILT })), "updated");
  assert.deepEqual(groupsOf(database, "raid_roster_proposal_members"), [["one", "main", 2], ["two", "reserve", null]]);
});

test("an expected draft must be the live draft, or null for none, and a retry still gets its draft", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two] = [seedRaider(database, "one"), seedRaider(database, "two")];

  const first = await build(d1, [{ character: one }], "a", { expectedDraft: "ghost" });

  assert.equal(first.kind, "invalid", "a draft that is not there");
  const created = await build(d1, [{ character: one }], "p1", { expectedDraft: null });

  assert.equal(created.kind, "created", "no draft, and none expected");
  assert.equal((await build(d1, [{ character: one }, { character: two }], "p2", { expectedDraft: null })).kind, "invalid", "there is a draft, and none was expected");
  assert.equal((await build(d1, [{ character: one }, { character: two }], "p2", { expectedDraft: "other" })).kind, "invalid");
  assert.deepEqual(draftStates(database), ["p1:draft"]);
  assert.equal((await build(d1, [{ character: one }], "p1", { expectedDraft: null })).kind, "existing", "a retry of the saved list");
  const next = await build(d1, [{ character: one }, { character: two }], "p3", { expectedDraft: "p1" });

  assert.equal(next.kind, "created");
  assert.equal((await build(d1, [{ character: one }, { character: two }], "p3", { expectedDraft: "p1" })).kind, "existing", "a retry after the draft was replaced");
  assert.deepEqual(draftStates(database), ["p1:superseded", "p3:draft"]);
});

test("an expected draft is checked again in the batch: a draft that is confirmed, replaced or new in the meantime is not replaced", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two] = [seedRaider(database, "one"), seedRaider(database, "two")];

  const racing = (change: () => void): D1Database => ({
    prepare: query => d1.prepare(query),
    batch: statements => {
      change();

      return d1.batch(statements);
    },
  });

  const insert = (id: string) => database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES (?, 1, 'lead', 'draft', ?, ?)").run(id, EXPIRES, BUILT);

  assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");
  const confirmed = await build(racing(() => database.prepare("UPDATE raid_roster_proposals SET status = 'confirmed' WHERE id = 'p1'").run()), [{ character: two }], "p2", { expectedDraft: "p1" });

  assert.equal(confirmed.kind, "invalid");
  assert.deepEqual(draftStates(database), ["p1:confirmed"]);

  database.prepare("DELETE FROM raid_roster_proposals").run();
  assert.equal((await build(d1, [{ character: one }], "p3")).kind, "created");
  const replaced = await build(racing(() => { database.prepare("UPDATE raid_roster_proposals SET status = 'superseded' WHERE id = 'p3'").run(); insert("p4"); }), [{ character: two }], "p5", { expectedDraft: "p3" });

  assert.equal(replaced.kind, "invalid");
  assert.deepEqual(draftStates(database), ["p3:superseded", "p4:draft"]);

  database.prepare("DELETE FROM raid_roster_proposals").run();
  const appeared = await build(racing(() => insert("p6")), [{ character: two }], "p7", { expectedDraft: null });

  assert.equal(appeared.kind, "invalid");
  assert.deepEqual(draftStates(database), ["p6:draft"]);

  database.prepare("UPDATE raid_roster_proposals SET expires_at = ? WHERE id = 'p6'").run(EARLIER);
  assert.equal((await build(d1, [{ character: two }], "p8", { expectedDraft: null })).kind, "created", "a draft that ran out does not count");
  assert.deepEqual(draftStates(database), ["p6:superseded", "p8:draft"]);
});

interface GuardScenario {
  readonly expectedDrafts: readonly string[];
  readonly expected: string | null | undefined;
  readonly proposalId: string;
  readonly seats: readonly NamedSeatInput[] | undefined;
}

function draftStates(database: DatabaseSync): string[] {
  return database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all().map(row => `${row["id"]}:${row["status"]}`);
}

function proposalMembers(database: DatabaseSync, proposalId: string): string[] {
  return database.prepare("SELECT member_id, role, seat_kind FROM raid_roster_proposal_members WHERE proposal_id = ? ORDER BY member_id")
    .all(proposalId)
    .map(row => `${row["member_id"]}:${row["role"]}:${row["seat_kind"]}`);
}

function beforeBatch(d1: D1Database, change: () => void): D1Database {
  let fired = false;

  return {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      if (!fired) {
        fired = true;
        change();
      }

      if (d1.batch === undefined) throw new Error("expected batch-capable D1Database");

      return d1.batch(statements);
    },
  };
}

function seedGuardFixture() {
  const { database, d1 } = setup(10);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('other-lead', 'other-lead', 'officer', '[]', ?)").run(EARLIER);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('boss', 'boss', 'gm', '[]', ?)").run(EARLIER);
  const one = seedRaider(database, "one");
  const two = seedRaider(database, "two");
  seedSignup(database, "one");

  return { database, d1, one, two };
}

test("buildRosterProposal refuses loss of authority between read and batch and preserves the prior draft", async () => {
  const revocations: readonly (readonly [string, (database: DatabaseSync) => void])[] = [
    ["demoted-raider", database => { database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'lead'").run(); }],
    ["demoted-member", database => { database.prepare("UPDATE members SET rank = 'member' WHERE id = 'lead'").run(); }],
    ["departed", database => { database.prepare("UPDATE members SET left_at = ? WHERE id = 'lead'").run(BUILT); }],
  ];

  for (const mode of ["named-unguarded", "named-expected", "named-editing", "default"] as const) {
    for (const [label, revoke] of revocations) {
      const { database, d1, one, two } = seedGuardFixture();

      try {
        const initial = await run(d1, buildRosterProposal({ member_id: "other-lead" }, mode === "default"
            ? { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }
            : { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: one }] }));

        assert.equal(initial.kind, "created", `${mode}/${label}: initial draft created`);

        if (initial.kind !== "created") continue;

        if (mode === "default") seedRaider(database, "three");
        const beforeMembers = proposalMembers(database, "p1");
        const racing = beforeBatch(d1, () => revoke(database));

        const outcome = await Match.value(mode).pipe(
          Match.when("default", () => run(racing, buildRosterProposal(lead, { proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }))),
          Match.when("named-expected", () => build(racing, [{ character: two }], "p2", { expectedDraft: "p1" })),
          Match.when("named-editing", () => run(racing, buildRosterProposal(lead, { proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: one, role: "tank" }], editing: initial.proposal }))),
          Match.orElse(() => build(racing, [{ character: two }], "p2")),
        );

        assert.deepEqual(outcome, { kind: "not_authorized" }, `${mode}/${label}: must report not_authorized`);
        assert.deepEqual(draftStates(database), ["p1:draft"], `${mode}/${label}: prior draft must survive`);
        assert.deepEqual(proposalMembers(database, "p1"), beforeMembers, `${mode}/${label}: prior draft members must survive`);
        assert.deepEqual(proposalMembers(database, "p2"), [], `${mode}/${label}: no member rows inserted for p2`);
      } finally {
        database.close();
      }
    }
  }

  const edgeCases: readonly (readonly [string, (database: DatabaseSync, d1: D1Database, one: string) => Promise<GuardScenario>])[] = [
    ["expired-draft", async (database, d1, one) => {
      assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");
      database.prepare("UPDATE raid_roster_proposals SET expires_at = ? WHERE id = 'p1'").run(EARLIER);

      return { expectedDrafts: ["p1:draft"], expected: null, proposalId: "p2", seats: [{ character: one }] };
    }],
    ["no-prior-draft", async (_database, _d1, one) => ({
      expectedDrafts: [], expected: null, proposalId: "p1", seats: [{ character: one }],
    })],
    ["reused-empty-default-draft", async (database, d1) => {
      database.prepare("DELETE FROM signups").run();
      database.prepare("UPDATE members SET left_at = ? WHERE id IN ('one', 'two')").run(EARLIER);
      assert.equal((await run(d1, buildRosterProposal(lead, { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }))).kind, "created");
      seedRaider(database, "late");

      return { expectedDrafts: ["p1:draft"], expected: undefined, proposalId: "p1", seats: undefined };
    }],
  ];

  for (const [label, setupCase] of edgeCases) {
    const { database, d1, one } = seedGuardFixture();

    try {
      const scenario = await setupCase(database, d1, one);
      const racing = beforeBatch(d1, () => { database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'lead'").run(); });

      const outcome = scenario.seats === undefined
        ? await run(racing, buildRosterProposal(lead, { proposalId: scenario.proposalId, raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }))
        : await build(racing, scenario.seats, scenario.proposalId, scenario.expected === undefined ? {} : { expectedDraft: scenario.expected });

      assert.deepEqual(outcome, { kind: "not_authorized" }, `${label}: must report not_authorized`);
      assert.deepEqual(draftStates(database), scenario.expectedDrafts, `${label}: drafts unchanged`);

      if (label === "reused-empty-default-draft") {
        assert.deepEqual(proposalMembers(database, "p1"), [], "reused empty draft must not gain member rows");
      }
    } finally {
      database.close();
    }
  }

  for (const actorId of ["lead", "other-lead", "boss"] as const) {
    const { database, d1, one, two } = seedGuardFixture();

    try {
      assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");

      const existing = await run(d1, readRosterProposal("p1"));

      const outcome = await run(d1, buildRosterProposal({ member_id: actorId }, {
        proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: two }], expectedDraft: existing === null ? null : draftSnapshot(existing),
      }));

      assert.equal(outcome.kind, "created", `${actorId}: authorized control succeeds`);
      assert.deepEqual(draftStates(database), ["p1:superseded", "p2:draft"]);
    } finally {
      database.close();
    }
  }
});

test("buildRosterProposal refuses lost raid eligibility and changed raid snapshots and preserves the prior draft", async () => {
  const eligibilityCases: readonly (readonly [string, string, "cancelled" | "past"])[] = [
    ["cancelled", "UPDATE raids SET status = 'cancelled' WHERE id = 1", "cancelled"],
    ["live", "UPDATE raids SET status = 'live' WHERE id = 1", "past"],
    ["done", "UPDATE raids SET status = 'done' WHERE id = 1", "past"],
    ["started-equal-ms", "UPDATE raids SET starts_at = '2026-09-18T18:00:00.000Z' WHERE id = 1", "past"],
    ["started-past", "UPDATE raids SET starts_at = '2026-09-18T17:59:59Z' WHERE id = 1", "past"],
  ];

  for (const mode of ["named-expected", "named-editing", "default"] as const) {
    for (const [label, sql, expectedKind] of eligibilityCases) {
      const { database, d1, one, two } = seedGuardFixture();

      try {
        const initial = await run(d1, buildRosterProposal(lead, mode === "default"
            ? { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }
            : { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: one }] }));

        assert.equal(initial.kind, "created", `${mode}/${label}: initial draft created`);

        if (initial.kind !== "created") continue;

        if (mode === "default") seedRaider(database, "three");
        const beforeMembers = proposalMembers(database, "p1");
        const racing = beforeBatch(d1, () => { database.exec(sql); });

        const outcome = await Match.value(mode).pipe(
          Match.when("default", () => run(racing, buildRosterProposal(lead, { proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }))),
          Match.when("named-editing", () => run(racing, buildRosterProposal(lead, { proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: one, role: "tank" }], editing: initial.proposal }))),
          Match.orElse(() => build(racing, [{ character: two }], "p2", { expectedDraft: "p1" })),
        );

        assert.deepEqual(outcome, { kind: expectedKind }, `${mode}/${label}: must report ${expectedKind}`);
        assert.deepEqual(draftStates(database), ["p1:draft"], `${mode}/${label}: prior draft must survive`);
        assert.deepEqual(proposalMembers(database, "p1"), beforeMembers, `${mode}/${label}: prior draft members must survive`);
        assert.deepEqual(proposalMembers(database, "p2"), [], `${mode}/${label}: no member rows inserted for p2`);
      } finally {
        database.close();
      }
    }
  }

  const snapshotCases: readonly (readonly [string, string])[] = [
    ["starts_at", "UPDATE raids SET starts_at = '2026-09-24T01:00:00Z' WHERE id = 1"],
    ["ends_at", "UPDATE raids SET ends_at = '2026-09-23T04:00:00Z' WHERE id = 1"],
    ["instance", "UPDATE raids SET instance = 'Black Temple' WHERE id = 1"],
    ["title", "UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1"],
    ["size", "UPDATE raids SET size = 20 WHERE id = 1"],
    ["is_optional", "UPDATE raids SET is_optional = 1 WHERE id = 1"],
  ];

  for (const mode of ["named-expected", "default"] as const) {
    for (const [label, sql] of snapshotCases) {
      const { database, d1, one, two } = seedGuardFixture();

      try {
        const initial = await run(d1, buildRosterProposal(lead, mode === "default"
            ? { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }
            : { proposalId: "p1", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES, seats: [{ character: one }] }));

        assert.equal(initial.kind, "created", `${mode}/${label}: initial draft created`);

        if (mode === "default") seedRaider(database, "three");
        const beforeMembers = proposalMembers(database, "p1");
        const racing = beforeBatch(d1, () => { database.exec(sql); });

        const outcome = mode === "default"
          ? await run(racing, buildRosterProposal(lead, { proposalId: "p2", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES }))
          : await build(racing, [{ character: two }], "p2", { expectedDraft: "p1" });

        assert.equal(outcome.kind, "invalid", `${mode}/${label}: changed raid snapshot must be refused`);
        assert.deepEqual(draftStates(database), ["p1:draft"], `${mode}/${label}: prior draft must survive`);
        assert.deepEqual(proposalMembers(database, "p1"), beforeMembers, `${mode}/${label}: prior draft members must survive`);
        assert.deepEqual(proposalMembers(database, "p2"), [], `${mode}/${label}: no member rows inserted for p2`);
      } finally {
        database.close();
      }
    }
  }

  {
    const { database, d1, two } = seedGuardFixture();

    try {
      database.prepare("DELETE FROM signups").run();
      const deleted = await build(beforeBatch(d1, () => { database.exec("DELETE FROM raids WHERE id = 1"); }), [{ character: two }], "p1");

      assert.deepEqual(deleted, { kind: "missing" }, "deleted raid returns missing without throwing");
      assert.deepEqual(draftStates(database), []);
      assert.deepEqual(proposalMembers(database, "p1"), []);
    } finally {
      database.close();
    }
  }

  {
    const { database, d1, two } = seedGuardFixture();

    try {
      const becameOptional = await build(beforeBatch(d1, () => { database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1"); }), [{ character: two }], "p1");

      assert.equal(becameOptional.kind, "invalid", "unsigned named build refuses when raid becomes optional before batch");
      assert.deepEqual(draftStates(database), []);
      assert.deepEqual(proposalMembers(database, "p1"), []);
    } finally {
      database.close();
    }
  }

  {
    const { database, d1, one, two } = seedGuardFixture();

    try {
      assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");
      database.prepare("UPDATE raids SET status = 'live' WHERE id = 1").run();
      assert.deepEqual(await build(d1, [{ character: two }], "p2"), { kind: "past" }, "live raid is rejected before batch");
      assert.deepEqual(draftStates(database), ["p1:draft"], "live raid check preserves prior draft");
      assert.deepEqual(await build(d1, [{ character: two }], "p2", { now: "not-a-date" }), { kind: "invalid" }, "invalid now is rejected");
    } finally {
      database.close();
    }
  }

  {
    const { database, d1, one, two } = seedGuardFixture();

    try {
      assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");

      const allowed = await build(
        beforeBatch(d1, () => {
          database.prepare("UPDATE raids SET discord_msg = 'msg-1', held_until = NULL WHERE id = 1").run();
        }),
        [{ character: two }],
        "p2",
        { expectedDraft: "p1" },
      );

      assert.equal(allowed.kind, "created", "unrelated raid metadata update still allows the save");
      assert.deepEqual(draftStates(database), ["p1:superseded", "p2:draft"]);
    } finally {
      database.close();
    }
  }
});

test("a database without batch support cannot retire an existing draft", async t => {
  const { database, d1, one, two } = seedGuardFixture();

  t.after(() => database.close());
  assert.equal((await build(d1, [{ character: one }], "p1")).kind, "created");
  const priorSeats = proposalMembers(database, "p1");

  const sequential: D1Database = { prepare: query => d1.prepare(query) };
  const retry = await build(sequential, [{ character: one }], "p1");

  assert.equal(retry.kind, "existing");
  await assert.rejects(build(sequential, [{ character: two }], "p2", { expectedDraft: "p1" }), /D1 batch support/u);
  assert.deepEqual(draftStates(database), ["p1:draft"]);
  assert.deepEqual(proposalMembers(database, "p1"), priorSeats);
});

test("concurrent named saves with the same proposal ID reuse one complete draft", async t => {
  const { database, d1, one, two } = seedGuardFixture();

  t.after(() => database.close());

  for (const expected of [undefined, null]) {
    database.exec("DELETE FROM raid_roster_proposals");
    const save = () => build(d1, [{ character: one }, { character: two }], "same", expected === null ? { expectedDraft: null } : {});
    const results = await Promise.all([save(), save()]);

    assert.deepEqual(results.map(result => result.kind).sort(), ["created", "existing"]);
    assert.deepEqual(draftStates(database), ["same:draft"]);
    assert.equal(proposalMembers(database, "same").length, 2);
  }
});

test("concurrent saves without a batch cannot create a draft with missing seats", async t => {
  const { database, d1, one, two } = seedGuardFixture();

  t.after(() => database.close());
  const sequential: D1Database = { prepare: query => d1.prepare(query) };
  const save = () => build(sequential, [{ character: one }, { character: two }], "same");
  const results = await Promise.allSettled([save(), save()]);

  assert.deepEqual(proposalMembers(database, "same"), []);
  assert.deepEqual(draftStates(database), []);
  assert.deepEqual(results.map(result => result.status), ["rejected", "rejected"]);
});

test("concurrent saves with different seats cannot reuse a proposal ID", async t => {
  const { database, d1, one, two } = seedGuardFixture();

  t.after(() => database.close());
  const results = await Promise.all([one, two].map(character => build(d1, [{ character }], "same")));

  assert.deepEqual(results.map(result => result.kind).sort(), ["created", "invalid"]);
  const winner = results.findIndex(result => result.kind === "created");

  assert.deepEqual(proposalMembers(database, "same"), [winner === 0 ? "one:melee:main" : "two:melee:main"]);
});

test("saving changed groups supersedes an active grouped draft and skips its pending card intent", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const [one, two] = [seedRaider(database, "one"), seedRaider(database, "two")];

  seedRaider(database, "three");

  seedSignup(database, "one", "in", 1);
  seedSignup(database, "two", "in", 2);
  seedSignup(database, "three", "in", 1);

  const built = await run(d1, buildRosterProposal(lead, {
    proposalId: "g1",
    raidId: 1,
    localDate: RAID_DAY,
    now: BUILT,
    expiresAt: EXPIRES,
    seats: [{ character: one, group: 1 }, { character: two, group: 2 }],
    cardChannelId: "chan-1",
  }));

  assert.equal(built.kind, "created");
  const confirmId = await action(d1, "g1", "confirm");

  assert.deepEqual(await run(d1, setSignupGroups(1, [{ memberId: "one", group: 1 }, { memberId: "two", group: 2 }])), { outcome: "unchanged", updated: 0 });
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'g1'").get()?.["status"], "draft");
  assert.equal(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'g1'").get()?.["card_intent_state"], "pending");

  assert.deepEqual(await run(d1, setSignupGroups(1, [{ memberId: "three", group: 2 }])), { outcome: "saved", updated: 1 });
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'g1'").get()?.["status"], "superseded");
  assert.equal(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'g1'").get()?.["card_intent_state"], "skipped");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "g1", actionId: confirmId, now: CONFIRMED })), "expired");
  assert.equal(database.prepare("SELECT raid_group FROM signups WHERE member_id = 'three'").get()?.["raid_group"], 2);

  const clearedDraft = await run(d1, buildRosterProposal(lead, {
    proposalId: "g2",
    raidId: 1,
    localDate: RAID_DAY,
    now: LATER,
    expiresAt: EXPIRES,
    seats: [{ character: one, group: 1 }, { character: two, group: 2 }],
    cardChannelId: "chan-1",
  }));

  assert.equal(clearedDraft.kind, "created");
  const sequential: D1Database = { prepare: query => d1.prepare(query) };

  await assert.rejects(run(sequential, setSignupGroups(1, [{ memberId: "one", group: null }])), /D1 batch support/u);
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'g2'").get()?.["status"], "draft");
  assert.equal(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'g2'").get()?.["card_intent_state"], "pending");
  assert.equal(database.prepare("SELECT raid_group FROM signups WHERE member_id = 'one'").get()?.["raid_group"], 1);

  assert.deepEqual(await run(d1, setSignupGroups(1, [{ memberId: "one", group: null }])), { outcome: "saved", updated: 1 });
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'g2'").get()?.["status"], "superseded");

  const ungrouped = await run(d1, buildRosterProposal(lead, {
    proposalId: "u1",
    raidId: 1,
    localDate: RAID_DAY,
    now: LATER,
    expiresAt: EXPIRES,
    seats: [{ character: one }, { character: two }],
    cardChannelId: "chan-1",
  }));

  assert.equal(ungrouped.kind, "created");
  assert.deepEqual(await run(d1, setSignupGroups(1, [{ memberId: "two", group: 1 }])), { outcome: "saved", updated: 1 });
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'u1'").get()?.["status"], "draft");
  assert.equal(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'u1'").get()?.["card_intent_state"], "pending");
});
