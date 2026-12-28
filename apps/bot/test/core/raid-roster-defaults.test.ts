import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, createRaid, readDefaultRosterCandidates, readRoster, swapRosterProposal } from "../../src/domain/raid-commands.ts";
import type { RaidRosterProposal } from "../../src/stores/raid-store.ts";
import { run } from "../run-effect.ts";
import { holdsRaidSeat } from "@tiger/core/crews";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const EARLIER = "2026-09-17T12:00:00Z";

const BUILT = "2026-09-18T18:00:00Z";

const CHANGED = "2026-09-19T18:00:00Z";

const CONFIRMED = "2026-09-20T18:00:00Z";

const LATER = "2026-09-21T18:00:00Z";

const START = "2026-09-23T01:00:00Z";

const END = "2026-09-23T03:00:00Z";

const EXPIRES = "2026-09-22T00:00:00Z";

const RAID_DAY = "2026-09-22";

const lead = { member_id: "lead" };

interface MemberOptions {
  readonly crew?: "onyx" | "amber";
  readonly left?: boolean;
}

function seedMember(database: DatabaseSync, id: string, rank: string, options: MemberOptions = {}): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, crew, left_at, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, id, rank, rank === "officer" ? '["raid_lead"]' : "[]", options.crew ?? null, options.left === true ? EARLIER : null, EARLIER);
}

function seedCharacter(database: DatabaseSync, id: number, memberId: string, role: string, options: { readonly main?: boolean; readonly archived?: boolean } = {}): void {
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'Warrior', 'Arms', ?, ?, ?)")
    .run(id, memberId, `First${id}`, `Last${id}`, role, options.main === false ? 0 : 1, options.archived === true ? EARLIER : null);
}

let nextCharacter = 100;

function seedRaider(database: DatabaseSync, id: string, role: string, rank = "raider", options: MemberOptions = {}): number {
  nextCharacter += 1;
  seedMember(database, id, rank, options);
  seedCharacter(database, nextCharacter, id, role);

  return nextCharacter;
}

function seedRaid(database: DatabaseSync, title = "Hyjal Summit", optional = false): void {
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', ?, 20, ?, 'planned')")
    .run(START, END, title, optional ? 1 : 0);
}

function seedSignup(database: DatabaseSync, memberId: string, characterId: number, state = "in", updatedAt = EARLIER): void {
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, ?, ?)").run(memberId, characterId, state, updatedAt);
}

function seedAbsence(database: DatabaseSync, memberId: string): void {
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, ?, 'other', ?)").run(memberId, RAID_DAY, RAID_DAY, EARLIER);
}

function count(database: DatabaseSync, sql: string): number {
  return Number(database.prepare(sql).get()?.["n"]);
}

function setup() {
  const fixture = openMigratedDatabase();
  seedMember(fixture.database, "lead", "officer");
  seedRaid(fixture.database);

  return fixture;
}

async function build(d1: D1Database, proposalId = "p1", now = BUILT) {
  return run(d1, buildRosterProposal(lead, { proposalId, raidId: 1, localDate: RAID_DAY, now, expiresAt: EXPIRES }));
}

async function built(d1: D1Database, proposalId = "p1", now = BUILT): Promise<RaidRosterProposal> {
  const outcome = await build(d1, proposalId, now);

  assert.equal(outcome.kind, "created");

  if (outcome.kind !== "created") throw new Error("The roster was not built.");

  return outcome.proposal;
}

async function confirmAction(d1: D1Database, proposalId: string, id = `confirm-${proposalId}`): Promise<string> {
  assert.equal(await run(d1, createProposalAction(lead, { id, proposalId, actorId: "lead", action: "confirm", payload: "", now: BUILT, expiresAt: EXPIRES })), "created");

  return id;
}

function seats(proposal: RaidRosterProposal): string[] {
  return proposal.members.map(member => `${member.member_id}:${member.seat_kind}:${member.source}`).sort();
}

test("a roster proposal seats the raiders who have no signup, and no signup exists until Confirm", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "tank-a", "tank");
  seedRaider(database, "tank-b", "tank", "founding");
  seedRaider(database, "healer-a", "healer", "gm");
  seedRaider(database, "melee-trial", "melee", "trial");
  seedRaider(database, "ranged-standby", "ranged", "reserve");
  seedRaider(database, "guest", "melee", "member");

  const proposal = await built(d1);

  assert.deepEqual(seats(proposal), [
    "healer-a:main:default",
    "melee-trial:main:default",
    "ranged-standby:reserve:default",
    "tank-a:main:default",
    "tank-b:main:default",
  ]);

  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups"), 0, "a draft writes no signup");

  const roster = await run(d1, readRoster(lead, 1, RAID_DAY));

  assert.deepEqual(roster?.members, [], "the roster lists real signups only");
  assert.equal(roster?.gaps.tank, 2, "a default is not a confirmed seat");

  const defaults = await run(d1, readDefaultRosterCandidates(lead, 1, RAID_DAY));

  assert.deepEqual(defaults?.map(candidate => `${candidate.member_id}:${candidate.seat_kind}`).sort(), proposal.members.map(member => `${member.member_id}:${member.seat_kind}`).sort());
  assert.equal(await run(d1, readDefaultRosterCandidates({ member_id: "tank-a" }, 1, RAID_DAY)), null, "a member cannot read the officer list");
});

test("a member with a signup row, an absence, no active main, or a rank off the raid is no default", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "ready", "tank");
  seedRaider(database, "away", "tank");
  const out = seedRaider(database, "chose-out", "tank");
  seedRaider(database, "declined", "tank");
  seedRaider(database, "gone", "tank", "raider", { left: true });
  seedMember(database, "no-main", "raider");
  seedCharacter(database, 90, "no-main", "tank", { main: false });
  seedMember(database, "archived-main", "raider");
  seedCharacter(database, 91, "archived-main", "tank", { archived: true });
  seedRaider(database, "off-rank", "tank", "member");

  seedAbsence(database, "away");
  seedSignup(database, "chose-out", out, "out");
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'declined', NULL, 'out', ?)").run(EARLIER);

  assert.deepEqual(seats(await built(d1)), ["ready:main:default"]);
});

test("a raid that names a crew defaults only that crew; a raid that names none defaults every raider", async () => {
  for (const [title, expected] of [
    ["Onyx Hyjal", ["onyx-tank:main:default"]],
    ["Amber Hyjal", ["amber-healer:main:default"]],
    ["Hyjal Summit", ["amber-healer:main:default", "onyx-tank:main:default", "unplaced-melee:main:default"]],
    ["Onyx and Amber Hyjal", ["amber-healer:main:default", "onyx-tank:main:default", "unplaced-melee:main:default"]],
  ] as const) {
    const { database, d1 } = openMigratedDatabase();
    seedMember(database, "lead", "officer");
    seedRaid(database, title);
    seedRaider(database, "onyx-tank", "tank", "raider", { crew: "onyx" });
    seedRaider(database, "amber-healer", "healer", "raider", { crew: "amber" });
    seedRaider(database, "unplaced-melee", "melee");

    assert.deepEqual(seats(await built(d1)), expected, title);
  }
});

test("a crew raid keeps a signup from the other crew", async () => {
  const { database, d1 } = setup();
  database.prepare("UPDATE raids SET title = 'Onyx Hyjal'").run();
  seedRaider(database, "onyx-tank", "tank", "raider", { crew: "onyx" });
  const guest = seedRaider(database, "amber-tank", "tank", "raider", { crew: "amber" });
  seedSignup(database, "amber-tank", guest);

  assert.deepEqual(seats(await built(d1)), ["amber-tank:main:signup", "onyx-tank:main:default"]);
});

test("an optional raid stays opt-in: signups are seated and nobody defaults", async () => {
  const { database, d1 } = setup();
  database.prepare("UPDATE raids SET is_optional = 1").run();
  seedRaider(database, "quiet", "tank");
  const signed = seedRaider(database, "keen", "tank");
  seedSignup(database, "keen", signed);

  assert.deepEqual(seats(await built(d1)), ["keen:main:signup"]);
  assert.deepEqual(await run(d1, readDefaultRosterCandidates(lead, 1, RAID_DAY)), []);
});

test("the reserve rank waits on standby, within the reserve seats; an explicit signup is respected", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "reserve-a", "tank", "reserve");
  seedRaider(database, "reserve-b", "tank", "reserve");
  const keen = seedRaider(database, "reserve-keen", "healer", "reserve");
  seedSignup(database, "reserve-keen", keen);

  assert.deepEqual(seats(await built(d1)), ["reserve-a:reserve:default", "reserve-keen:main:signup"]);
});

test("an explicit signup takes a seat before any default, and keeps its alternate character", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "aaa", "tank");
  seedRaider(database, "bbb", "tank");
  seedRaider(database, "ccc", "tank");
  seedMember(database, "zed", "raider");
  seedCharacter(database, 50, "zed", "tank");
  seedCharacter(database, 51, "zed", "tank", { main: false });
  seedSignup(database, "zed", 51);

  const proposal = await built(d1);

  assert.deepEqual(seats(proposal), ["aaa:main:default", "zed:main:signup"], "the two tank seats go to the signup first, then the first default");
  assert.equal(proposal.members.find(member => member.member_id === "zed")?.character_id, 51, "the alternate stays");

  await confirmAndCheck(d1, proposal.id);
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups WHERE member_id = 'zed' AND character_id = 51 AND state = 'in'"), 1);
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups WHERE member_id = 'aaa' AND character_id = (SELECT id FROM characters WHERE member_id = 'aaa' AND is_main = 1)"), 1, "a default signs up with its main");
});

async function confirmAndCheck(d1: D1Database, proposalId: string, now = CONFIRMED): Promise<void> {
  const actionId = await confirmAction(d1, proposalId);

  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId, actionId, now })), "updated");
}

test("Confirm creates the default signups in one step and keeps late, reserve, groups and records", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "default-main", "tank");
  seedRaider(database, "default-standby", "tank", "reserve");
  const late = seedRaider(database, "late-healer", "healer");
  const reserve = seedRaider(database, "reserve-healer", "healer");
  const grouped = seedRaider(database, "grouped-melee", "melee");
  seedSignup(database, "late-healer", late, "late");
  seedSignup(database, "reserve-healer", reserve, "reserve");
  seedSignup(database, "grouped-melee", grouped);
  database.prepare("UPDATE signups SET raid_group = 3 WHERE member_id = 'grouped-melee'").run();

  const proposal = await built(d1);

  assert.deepEqual(seats(proposal), [
    "default-main:main:default",
    "default-standby:reserve:default",
    "grouped-melee:main:signup",
    "late-healer:main:signup",
    "reserve-healer:reserve:signup",
  ]);

  await confirmAndCheck(d1, proposal.id);

  const rows = database.prepare("SELECT member_id, state, updated_at, raid_group FROM signups ORDER BY member_id").all();

  assert.deepEqual(rows.map(row => ({ ...row })), [
    { member_id: "default-main", state: "in", updated_at: CONFIRMED, raid_group: null },
    { member_id: "default-standby", state: "reserve", updated_at: CONFIRMED, raid_group: null },
    { member_id: "grouped-melee", state: "in", updated_at: CONFIRMED, raid_group: 3 },
    { member_id: "late-healer", state: "late", updated_at: CONFIRMED, raid_group: null },
    { member_id: "reserve-healer", state: "reserve", updated_at: CONFIRMED, raid_group: null },
  ]);

  assert.equal(count(database, "SELECT COUNT(*) AS n FROM attendance"), 0, "Confirm records no attendance");
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM loot"), 0);
  assert.equal(database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "planned");

  const roster = await run(d1, readRoster(lead, 1, RAID_DAY));

  assert.equal(roster?.members.length, 5, "after Confirm the default seats are real signups");
  assert.equal(roster?.gaps.tank, 1, "one default tank holds a confirmed seat");
});

test("a default that cannot be seated is not confirmed as a signup", async () => {
  const { database, d1 } = setup();

  for (const name of ["a", "b", "c"]) seedRaider(database, `tank-${name}`, "tank");
  const proposal = await built(d1);

  await confirmAndCheck(d1, proposal.id);
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups"), 2, "the two tank seats hold signups, the third tank has none");
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups WHERE member_id = 'tank-c'"), 0);
});

const CHANGES: ReadonlyArray<readonly [string, string]> = [
  ["a default signs out", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'default-tank', (SELECT id FROM characters WHERE member_id = 'default-tank'), 'out', '2026-09-19T18:00:00Z')"],
  ["a default signs in", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'default-tank', (SELECT id FROM characters WHERE member_id = 'default-tank'), 'in', '2026-09-19T18:00:00Z')"],
  ["a default goes away", "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('default-tank', '2026-09-22', '2026-09-22', 'other', '2026-09-19T18:00:00Z')"],
  ["a seated member goes away", "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('signed-healer', '2026-09-22', '2026-09-22', 'other', '2026-09-19T18:00:00Z')"],
  ["the main of a default is archived", "UPDATE characters SET archived_at = '2026-09-19T18:00:00Z' WHERE member_id = 'default-tank'"],
  ["the main of a default changes role", "UPDATE characters SET role = 'melee' WHERE member_id = 'default-tank'"],
  ["a default has no main any more", "UPDATE characters SET is_main = 0 WHERE member_id = 'default-tank'"],
  ["a default leaves the raid ranks", "UPDATE members SET rank = 'member' WHERE id = 'default-tank'"],
  ["a default leaves the guild", "UPDATE members SET left_at = '2026-09-19T18:00:00Z' WHERE id = 'default-tank'"],
  ["the raid becomes optional", "UPDATE raids SET is_optional = 1"],
  ["a signup changes", "UPDATE signups SET state = 'out', updated_at = '2026-09-19T18:00:00Z' WHERE member_id = 'signed-healer'"],
  ["a signup is saved again", "UPDATE signups SET updated_at = '2026-09-19T18:00:00Z' WHERE member_id = 'signed-healer'"],
  ["a member with no seat signs up", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 1, 'off-rank', id, 'in', '2026-09-19T18:00:00Z' FROM characters WHERE member_id = 'off-rank'"],
];

for (const [name, change] of CHANGES) {
  test(`Confirm refuses a draft that went stale when ${name}, and a new build replaces it`, async () => {
    const { database, d1 } = setup();
    seedRaider(database, "default-tank", "tank");
    const healer = seedRaider(database, "signed-healer", "healer");
    seedSignup(database, "signed-healer", healer);
    seedRaider(database, "off-rank", "ranged", "member");

    const proposal = await built(d1);
    const actionId = await confirmAction(d1, proposal.id);

    database.exec(change);
    const after = JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all());

    assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
    assert.equal(JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all()), after, "a stale Confirm changes no signup");
    assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(proposal.id)?.["status"], "draft");
    assert.equal(database.prepare("SELECT consumed_at FROM raid_command_actions WHERE id = ?").get(actionId)?.["consumed_at"], null);

    const rebuilt = await build(d1, "p2", CONFIRMED);

    assert.equal(rebuilt.kind, "created", "a build replaces the stale draft");
    assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(proposal.id)?.["status"], "superseded");
    assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "expired", "the old button stays dead");
  });
}

test("a build returns the draft while it matches the guild, and keeps an officer swap", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "tank-a", "tank");
  seedRaider(database, "tank-b", "tank");
  seedRaider(database, "tank-standby", "tank", "reserve");

  const proposal = await built(d1);

  assert.equal(await run(d1, createProposalAction(lead, { id: "swap", proposalId: proposal.id, actorId: "lead", action: "swap", payload: "", now: BUILT, expiresAt: EXPIRES })), "created");
  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: proposal.id, actionId: "swap", mainMember: "tank-a", reserveMember: "tank-standby", now: BUILT })), "updated");

  const again = await build(d1, "p2", CHANGED);

  assert.equal(again.kind, "existing");

  if (again.kind !== "existing") return;
  assert.equal(again.proposal.id, proposal.id);
  assert.deepEqual(seats(again.proposal), ["tank-a:reserve:default", "tank-b:main:default", "tank-standby:main:default"]);

  seedRaider(database, "tank-new", "healer");
  const fresh = await build(d1, "p3", CHANGED);

  assert.equal(fresh.kind, "created");
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(proposal.id)?.["status"], "superseded");
});

for (const secondNow of [LATER, CONFIRMED]) {
  test(`a second Confirm at ${secondNow} that runs after a newer choice changes no signup`, async () => {
    const { database, d1 } = setup();
    seedRaider(database, "tank-a", "tank");
    seedRaider(database, "tank-b", "tank");
    const healer = seedRaider(database, "signed-healer", "healer");
    seedSignup(database, "signed-healer", healer);

    const proposal = await built(d1);
    const first = await confirmAction(d1, proposal.id, "confirm-first");
    const second = await confirmAction(d1, proposal.id, "confirm-second");

    const racing: D1Database = {
      prepare: sql => d1.prepare(sql),
      batch: async statements => {
        assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId: first, now: CONFIRMED })), "updated");
        database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE member_id = 'tank-a'").run(CHANGED);
        database.prepare("UPDATE signups SET state = 'reserve', updated_at = ? WHERE member_id = 'signed-healer'").run(CHANGED);

        return d1.batch?.(statements) ?? [];
      },
    };

    assert.equal(await run(racing, confirmRosterProposal(lead, { proposalId: proposal.id, actionId: second, now: secondNow })), "already_done");

    const rows = database.prepare("SELECT member_id, state, updated_at FROM signups ORDER BY member_id").all().map(row => ({ ...row }));

    assert.deepEqual(rows, [
      { member_id: "signed-healer", state: "reserve", updated_at: CHANGED },
      { member_id: "tank-a", state: "out", updated_at: CHANGED },
      { member_id: "tank-b", state: "in", updated_at: CONFIRMED },
    ]);
  });
}

test("the same ranks default as may sign up, and the officer rule is unchanged", async () => {
  for (const rank of ["gm", "officer", "raider", "founding", "trial", "reserve", "member", "applicant", "guest"]) {
    const { database, d1 } = setup();
    seedRaider(database, "subject", "tank", rank);

    const defaults = await run(d1, readDefaultRosterCandidates(lead, 1, RAID_DAY));

    assert.equal(defaults?.some(candidate => candidate.member_id === "subject"), holdsRaidSeat(rank) || rank === "reserve", rank);
  }

  const { database, d1 } = setup();
  seedRaider(database, "plain", "tank");

  assert.deepEqual(await run(d1, buildRosterProposal({ member_id: "plain" }, { proposalId: "px", raidId: 1, localDate: RAID_DAY, now: BUILT, expiresAt: EXPIRES })), { kind: "not_authorized" });
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM raid_roster_proposals"), 0);
});

test("a new official raid signs up its crew before an officer drafts seats", async () => {
  for (const isOptional of [false, true]) {
    const { database, d1 } = openMigratedDatabase();
    seedMember(database, "lead", "officer");
    seedRaider(database, "main", "tank", "raider", { crew: "onyx" });
    seedRaider(database, "backup", "healer", "reserve", { crew: "onyx" });
    seedRaider(database, "trial", "melee", "trial", { crew: "onyx" });
    seedRaider(database, "other", "tank", "raider", { crew: "amber" });
    seedRaider(database, "away", "tank", "raider", { crew: "onyx" });
    seedAbsence(database, "away");
    const result = await run(d1, createRaid(lead, { title: "Onyx Hyjal", instance: "Hyjal", startsAt: START, endsAt: END, size: 20, isOptional, now: BUILT }));

    assert.equal(result.kind, "created");
    const roster = await run(d1, readRoster(lead, 1, RAID_DAY));

    assert.deepEqual(roster?.members.map(row => `${row.member_id}:${row.state}`).sort(), isOptional ? [] : ["backup:reserve", "main:in", "trial:in"]);
    assert.equal(count(database, "SELECT COUNT(*) AS n FROM raid_roster_proposals"), 0);
  }
});

test("a signed raider without a main seat stays on standby after confirmation", async () => {
  const { database, d1 } = setup();

  for (const id of ["a", "b", "c"]) seedSignup(database, id, seedRaider(database, id, "tank"));
  const proposal = await built(d1);

  await confirmAndCheck(d1, proposal.id);
  assert.equal(count(database, "SELECT COUNT(*) AS n FROM signups WHERE state = 'reserve'"), 1);
  assert.ok(proposal.members.some(member => member.member_id === "c" && member.seat_kind === "reserve"));
});

test("an optional raid keeps a draft of explicit signups, and any current officer may confirm it", async () => {
  const { database, d1 } = setup();
  seedMember(database, "second", "officer");
  database.prepare("UPDATE members SET duties = '[]' WHERE id = 'second'").run();
  const keen = seedRaider(database, "keen", "tank");
  seedSignup(database, "keen", keen);
  database.prepare("UPDATE raids SET is_optional = 1").run();

  const proposal = await built(d1);
  const actionId = await confirmAction(d1, proposal.id);
  const plain = { member_id: "keen" };

  assert.equal(await run(d1, confirmRosterProposal(plain, { proposalId: proposal.id, actionId, now: CONFIRMED })), "not_authorized");
  assert.equal(await run(d1, confirmRosterProposal({ member_id: "second" }, { proposalId: proposal.id, actionId, now: CONFIRMED })), "updated");
});

test("roster confirmation records pending responses, preserves newer member answers on reconfirmation, and keeps omission distinct from away", async () => {
  const { database, d1 } = setup();
  const autoChar = seedRaider(database, "auto-main", "tank");
  const reconfirmChar = seedRaider(database, "reconfirm-main", "tank");
  const omittedChar = seedRaider(database, "omitted-tank", "tank");

  seedSignup(database, "omitted-tank", omittedChar, "in", EARLIER);
  database.prepare("INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, 'reconfirm-main', 'confirmed', 2, 'signup', ?)").run(BUILT);

  const builtNamed = await run(d1, buildRosterProposal(lead, {
    proposalId: "p-optin",
    raidId: 1,
    localDate: RAID_DAY,
    now: BUILT,
    expiresAt: EXPIRES,
    seats: [
      { character: `First${autoChar} Last${autoChar}`, seat: "main", role: "tank" },
      { character: `First${reconfirmChar} Last${reconfirmChar}`, seat: "main", role: "tank" },
    ],
  }));

  assert.equal(builtNamed.kind, "created");

  if (builtNamed.kind !== "created") return;
  await confirmAndCheck(d1, builtNamed.proposal.id, CONFIRMED);

  const responses = database.prepare("SELECT member_id, state, source FROM raid_member_responses WHERE raid_id = 1 ORDER BY member_id").all().map(row => ({ ...row }));

  assert.equal(responses.find(row => row["member_id"] === "auto-main")?.["state"], "pending");
  assert.equal(responses.find(row => row["member_id"] === "reconfirm-main")?.["state"], "confirmed");
  assert.equal(responses.find(row => row["member_id"] === "omitted-tank"), undefined, "omitted member has no voluntary away response");
  assert.equal(database.prepare("SELECT roster_omitted_at FROM signups WHERE raid_id = 1 AND member_id = 'omitted-tank'").get()?.["roster_omitted_at"], CONFIRMED);
});
