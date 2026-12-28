import { editedSeats } from "../../src/raid-proposal-edit.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, readRoster, swapRosterProposal, withdrawSignup } from "../../src/domain/raid-commands.ts";
import type { NamedSeatInput, RaidRosterProposal } from "../../src/stores/raid-store.ts";
import { run } from "../run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const EARLIER = "2026-09-17T12:00:00Z";

const BUILT = "2026-09-18T18:00:00Z";

const CHANGED = "2026-09-19T18:00:00Z";

const CONFIRMED = "2026-09-20T18:00:00Z";

const START = "2026-09-23T01:00:00Z";

const END = "2026-09-23T03:00:00Z";

const EXPIRES = "2026-09-22T00:00:00Z";

const RAID_DAY = "2026-09-22";

const lead = { member_id: "lead" };

let nextCharacter = 100;

function seedRaider(database: DatabaseSync, id: string, role: string, rank = "raider", crew: string | null = null): string {
  nextCharacter += 1;
  database.prepare("INSERT INTO members (id, display_name, rank, duties, crew, joined_at) VALUES (?, ?, ?, '[]', ?, ?)").run(id, id, rank, crew, EARLIER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'Warrior', 'Arms', ?, 1)")
    .run(nextCharacter, id, `First${nextCharacter}`, `Last${nextCharacter}`, role);

  return `First${nextCharacter} Last${nextCharacter}`;
}

function characterId(database: DatabaseSync, memberId: string): number {
  return Number(database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(memberId)?.["id"]);
}

function setup(title = "Hyjal Summit", size = 20, optional = false) {
  const fixture = openMigratedDatabase();
  fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'lead', 'officer', '[\"raid_lead\"]', ?)").run(EARLIER);
  fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', ?, ?, ?, 'planned')")
    .run(START, END, title, size, optional ? 1 : 0);

  return fixture;
}

function seedSignup(database: DatabaseSync, memberId: string, state = "in", updatedAt = EARLIER, character: number = characterId(database, memberId)): void {
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, ?, ?)").run(memberId, character, state, updatedAt);
}

async function build(d1: D1Database, seats: readonly NamedSeatInput[] | undefined, proposalId = "p1", now = BUILT) {
  const input = { proposalId, raidId: 1, localDate: RAID_DAY, now, expiresAt: EXPIRES };

  return run(d1, buildRosterProposal(lead, seats === undefined ? input : { ...input, seats }));
}

async function named(d1: D1Database, seats: readonly NamedSeatInput[], proposalId = "p1", now = BUILT): Promise<RaidRosterProposal> {
  const outcome = await build(d1, seats, proposalId, now);

  assert.equal(outcome.kind, "created", outcome.kind === "invalid" ? outcome.reason : undefined);

  assert.equal(outcome.proposal.id, proposalId);

  return outcome.proposal;
}

async function refused(d1: D1Database, seats: readonly NamedSeatInput[], proposalId = "p9"): Promise<string> {
  const outcome = await build(d1, seats, proposalId);

  assert.equal(outcome.kind, "invalid");

  return outcome.kind === "invalid" ? outcome.reason ?? "" : "";
}

async function confirmAction(d1: D1Database, proposalId: string, id = `confirm-${proposalId}`): Promise<string> {
  assert.equal(await run(d1, createProposalAction(lead, { id, proposalId, actorId: "lead", action: "confirm", payload: "", now: BUILT, expiresAt: EXPIRES })), "created");

  return id;
}

function seats(proposal: RaidRosterProposal): string[] {
  return proposal.members.map(member => `${member.member_id}:${member.seat_kind}:${member.source}`).sort();
}

function signups(database: DatabaseSync): string {
  return JSON.stringify(database.prepare("SELECT * FROM signups ORDER BY member_id").all());
}

test("named seats and edits accept an unaccented full name", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "tank", "tank");
  database.exec("UPDATE characters SET first_name = 'Sélène', last_name = 'Star' WHERE member_id = 'tank'");
  const character = "Selene Star";
  const proposal = await named(d1, [{ character }]);
  const edit = editedSeats(proposal, { proposal: proposal.id, change: "role", character, role: "melee" }, false);

  assert.deepEqual(edit, { seats: [{ character: "Sélène Star", seat: "main", role: "melee", group: null }] });
});

test("a named list prefers exact names and refuses an ambiguous spelling", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "healer", "healer");
  seedRaider(database, "ranged", "ranged");
  database.exec("UPDATE characters SET first_name = CASE member_id WHEN 'healer' THEN 'Sélène' ELSE 'Selene' END, last_name = 'Star'");
  assert.match(await refused(d1, [{ character: "Sèlene Star" }]), /more than one/u);
  const proposal = await named(d1, [{ character: "Sélène Star" }, { character: "selene star" }]);

  assert.deepEqual(seats(proposal), ["healer:main:default", "ranged:main:default"]);
});

test("a seat edit prefers the exact name and refuses an ambiguous spelling", async () => {
  const { database, d1 } = setup();
  const first = seedRaider(database, "healer", "healer");
  const second = seedRaider(database, "ranged", "ranged");
  const proposal = await named(d1, [{ character: first, group: 1 }, { character: second, group: 2 }]);
  const members = proposal.members.map(member => ({ ...member, character_name: member.member_id === "healer" ? "Sélène Star" : "Selene Star" }));
  const edit = (character: string) => editedSeats({ ...proposal, members }, { proposal: proposal.id, change: "role", character, role: "melee" }, false);

  assert.deepEqual(edit("Selene Star"), { seats: [
    { character: "Sélène Star", seat: "main", role: "healer", group: 1 },
    { character: "Selene Star", seat: "main", role: "melee", group: 2 },
  ] });
  assert.ok("error" in edit("Sèlene Star"));
});

test("a named list seats exactly the names, across crews, with no fill, no role quota, and no signup until Confirm", async () => {
  const { database, d1 } = setup("Onyx Hyjal");
  const onyx = seedRaider(database, "onyx-tank", "tank", "raider", "onyx");
  const amber = seedRaider(database, "amber-tank", "tank", "raider", "amber");
  const spare = seedRaider(database, "spare-tank", "tank", "trial", "onyx");
  seedRaider(database, "unnamed-healer", "healer", "raider", "onyx");
  seedRaider(database, "wait", "ranged", "reserve");
  const waiting = `first${nextCharacter}   LAST${nextCharacter}`;

  const proposal = await named(d1, [{ character: onyx }, { character: ` ${amber.toUpperCase()} `, role: "tank" }, { character: spare, seat: "reserve" }, { character: waiting }]);

  assert.deepEqual(seats(proposal), ["amber-tank:main:default", "onyx-tank:main:default", "spare-tank:reserve:default", "wait:main:default"]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups").get()?.["n"], 0, "a named draft writes no signup");
});

test("a build with no list keeps a named draft, and a build of the same list returns it", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "healer");
  seedRaider(database, "three", "melee");
  seedSignup(database, "one");

  const proposal = await named(d1, [{ character: one }, { character: two }]);
  const plain = await build(d1, undefined, "p2", CHANGED);
  const again = await build(d1, [{ character: two }, { character: one }], "p3", CHANGED);

  assert.equal(plain.kind, "existing");
  assert.equal(again.kind, "existing");

  if (plain.kind !== "existing" || again.kind !== "existing") return;
  assert.equal(plain.proposal.id, proposal.id, "ordinary retrieval keeps the named draft");
  assert.equal(again.proposal.id, proposal.id);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 1);
});

test("a named draft whose members all have signups also survives a build with no list", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");
  seedSignup(database, "one", "late");
  seedRaider(database, "default-tank", "tank");

  const proposal = await named(d1, [{ character: one }]);
  const plain = await build(d1, undefined, "p2", CHANGED);

  assert.equal(plain.kind, "existing");
  assert.deepEqual(seats(proposal), ["one:main:signup"]);
  assert.equal(plain.kind === "existing" ? plain.proposal.id : "", "p1");
});

test("a named list replaces a default draft and a different named draft, and the old controls stop", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "tank");
  const fallback = await build(d1, undefined);

  assert.equal(fallback.kind, "created");
  const first = await named(d1, [{ character: one }], "p2", CHANGED);
  const actionId = await confirmAction(d1, "p2");
  const second = await named(d1, [{ character: two }], "p3", CHANGED);

  assert.deepEqual(seats(first), ["one:main:default"]);
  assert.deepEqual(seats(second), ["two:main:default"]);
  assert.deepEqual(database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all().map(row => ({ ...row })), [
    { id: "p1", status: "superseded" },
    { id: "p2", status: "superseded" },
    { id: "p3", status: "draft" },
  ]);
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p2", actionId, now: CONFIRMED })), "expired", "the old Confirm button is dead");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups").get()?.["n"], 0);
});

test("a bad list is refused with a plain reason and keeps the old draft and its controls", async () => {
  const { database, d1 } = setup("Hyjal Summit", 1);
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "tank");
  const healer = seedRaider(database, "healer", "healer");
  const off = seedRaider(database, "off", "tank", "member");
  const away = seedRaider(database, "away", "tank");
  const out = seedRaider(database, "out", "tank");
  const other = seedRaider(database, "other", "tank");
  const gone = seedRaider(database, "gone", "tank");
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('away', ?, ?, 'other', ?)").run(RAID_DAY, RAID_DAY, EARLIER);
  seedSignup(database, "out", "out");
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (900, 'other', 'Alt', 'Toon', 'Warrior', 'Arms', 'tank', 0)").run();
  seedSignup(database, "other", "in", EARLIER, 900);
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gone'").run(EARLIER);
  database.prepare("UPDATE characters SET archived_at = ? WHERE member_id = 'two'").run(EARLIER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (901, 'healer', 'Twin', 'Name', 'Priest', 'Holy', 'healer', 0), (902, 'one', 'Twin', 'Name', 'Priest', 'Holy', 'healer', 0)").run();

  const kept = await named(d1, [{ character: one }]);
  const actionId = await confirmAction(d1, kept.id);

  assert.match(await refused(d1, []), /at least one/i);
  assert.match(await refused(d1, [{ character: "Nobody Atall" }, { character: "First Typo" }]), /Nobody Atall.*First Typo/);
  assert.match(await refused(d1, [{ character: "First" }]), /No active character is named "First"/, "a part of a name is never matched");
  assert.match(await refused(d1, [{ character: two }]), /No active character is named/, "an archived character is not active");
  assert.match(await refused(d1, [{ character: gone }]), /No active character is named/, "a member who left is not active");
  assert.match(await refused(d1, [{ character: "Twin Name" }]), /more than one character/);
  // SAFETY: a caller outside TypeScript can send any role text, and the seat must be refused.
  assert.match(await refused(d1, [{ character: healer, role: "bard" as never }]), /unknown role/i);
  assert.match(await refused(d1, [{ character: one }, { character: one }]), /more than one seat/);
  assert.match(await refused(d1, [{ character: off }]), /not on a raid rank/);
  assert.equal(await refused(d1, [{ character: away }]), `${away} is away on the raid day.`);
  assert.match(await refused(d1, [{ character: out }]), /signed out/);
  assert.match(await refused(d1, [{ character: other }]), /another character/);
  assert.match(await refused(d1, [{ character: one }, { character: healer }]), /2 main seats do not fit a raid of 1/);
  assert.match(await refused(d1, Array.from({ length: 101 }, () => ({ character: one }))), /at most 100/);

  const draft = database.prepare("SELECT id, status FROM raid_roster_proposals").all().map(row => ({ ...row }));

  assert.deepEqual(draft, [{ id: kept.id, status: "draft" }], "a refusal replaces nothing");
  assert.equal(database.prepare("SELECT consumed_at FROM raid_command_actions WHERE id = ?").get(actionId)?.["consumed_at"], null);
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: kept.id, actionId, now: CONFIRMED })), "updated", "the old control still works");
});

test("an optional raid seats only a member who signed up", async () => {
  const { database, d1 } = setup("Hyjal Summit", 20, true);
  const keen = seedRaider(database, "keen", "tank");
  const quiet = seedRaider(database, "quiet", "tank");
  seedSignup(database, "keen");

  assert.match(await refused(d1, [{ character: quiet }]), /not signed up for this optional raid/);
  assert.deepEqual(seats(await named(d1, [{ character: keen }])), ["keen:main:signup"]);
});

test("a retry with the same request id returns the draft for the same list and changes nothing for any other list", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "tank");

  const first = await named(d1, [{ character: one }]);
  const same = await build(d1, [{ character: one }]);
  const other = await build(d1, [{ character: two }]);
  const reserve = await build(d1, [{ character: one, seat: "reserve" }]);

  assert.equal(same.kind, "existing");
  assert.equal(same.kind === "existing" ? same.proposal.id : "", first.id);

  for (const outcome of [other, reserve]) {
    assert.equal(outcome.kind, "invalid");
    assert.match(outcome.kind === "invalid" ? outcome.reason ?? "" : "", /new request/);
  }

  assert.deepEqual(database.prepare("SELECT id, status FROM raid_roster_proposals").all().map(row => ({ ...row })), [{ id: "p1", status: "draft" }]);
  assert.deepEqual(seats(first), ["one:main:default"]);

  await confirmAndCheck(d1, "p1");
  const afterConfirm = await build(d1, [{ character: one }]);

  assert.equal(afterConfirm.kind, "invalid", "a used request id is never rebuilt");
});

test("Confirm removes omitted active signups from an exact list", async () => {
  const { database, d1 } = setup("Hyjal Summit");
  const character = seedRaider(database, "chosen", "tank");

  for (const state of ["in", "late", "tentative", "reserve"]) {
    seedRaider(database, state, "healer");
    seedSignup(database, state, state);
  }

  const proposal = await named(d1, [{ character }]);

  await confirmAndCheck(d1, proposal.id);
  assert.deepEqual(database.prepare("SELECT member_id FROM signups WHERE state <> 'out'").all().map(row => row["member_id"]), ["chosen"]);
});

test("Confirm turns named seats into signups, keeps the late mark, and puts a signup on its named seat", async () => {
  const { database, d1 } = setup("Onyx Hyjal");
  const fresh = seedRaider(database, "fresh", "tank", "raider", "amber");
  const late = seedRaider(database, "late", "healer");
  const standby = seedRaider(database, "standby", "healer");
  seedRaider(database, "unnamed", "melee");
  seedSignup(database, "late", "late");
  seedSignup(database, "standby", "in");
  database.prepare("UPDATE signups SET raid_group = 4 WHERE member_id = 'late'").run();

  const proposal = await named(d1, [{ character: fresh }, { character: late }, { character: standby, seat: "reserve" }]);

  await confirmAndCheck(d1, proposal.id);
  assert.deepEqual(database.prepare("SELECT member_id, state, updated_at, raid_group FROM signups ORDER BY member_id").all().map(row => ({ ...row })), [
    { member_id: "fresh", state: "in", updated_at: CONFIRMED, raid_group: null },
    { member_id: "late", state: "late", updated_at: CONFIRMED, raid_group: 4 },
    { member_id: "standby", state: "reserve", updated_at: CONFIRMED, raid_group: null },
  ]);
});

const CHANGES: ReadonlyArray<readonly [string, string]> = [
  ["a named member signs out", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'fresh', (SELECT id FROM characters WHERE member_id = 'fresh'), 'out', '2026-09-19T18:00:00Z')"],
  ["a named member goes away", "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('fresh', '2026-09-22', '2026-09-22', 'other', '2026-09-19T18:00:00Z')"],
  ["a named member leaves the raid ranks", "UPDATE members SET rank = 'member' WHERE id = 'fresh'"],
  ["a named member leaves the guild", "UPDATE members SET left_at = '2026-09-19T18:00:00Z' WHERE id = 'fresh'"],
  ["the character of a named member is archived", "UPDATE characters SET archived_at = '2026-09-19T18:00:00Z' WHERE member_id = 'fresh'"],
  ["the character of a named member changes role", "UPDATE characters SET role = 'melee' WHERE member_id = 'fresh'"],
  ["the raid becomes optional", "UPDATE raids SET is_optional = 1"],
  ["a signed player leaves the raid ranks", "UPDATE members SET rank = 'member' WHERE id = 'signed'"],
  ["a named signup changes", "UPDATE signups SET state = 'out', updated_at = '2026-09-19T18:00:00Z' WHERE member_id = 'signed'"],
  ["a named signup is saved again", "UPDATE signups SET updated_at = '2026-09-19T18:00:00Z' WHERE member_id = 'signed'"],
  ["a named signup moves to another character", "INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (900, 'signed', 'Alt', 'Toon', 'Warrior', 'Arms', 'healer', 0); UPDATE signups SET character_id = 900 WHERE member_id = 'signed'"],
  ["a member that nobody named signs up", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 1, 'unnamed', id, 'in', '2026-09-19T18:00:00Z' FROM characters WHERE member_id = 'unnamed'"],
];

for (const [name, change] of CHANGES) {
  test(`Confirm refuses a named draft that went stale when ${name}`, async () => {
    const { database, d1 } = setup("Onyx Hyjal");
    const fresh = seedRaider(database, "fresh", "tank", "raider", "amber");
    const signed = seedRaider(database, "signed", "healer");
    seedRaider(database, "unnamed", "melee");
    seedSignup(database, "signed");

    const proposal = await named(d1, [{ character: fresh }, { character: signed }]);
    const actionId = await confirmAction(d1, proposal.id);

    database.exec(change);
    const after = signups(database);

    assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
    assert.equal(signups(database), after, "a stale Confirm changes no signup");
    assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(proposal.id)?.["status"], "draft");
    assert.equal(database.prepare("SELECT consumed_at FROM raid_command_actions WHERE id = ?").get(actionId)?.["consumed_at"], null);
  });
}

for (const state of ["reserve", "tentative"]) {
  test(`Confirm refuses a named draft when an omitted member signs up as ${state} after the draft`, async () => {
    const { database, d1 } = setup();
    const chosen = seedRaider(database, "chosen", "tank");

    seedRaider(database, "late-comer", "healer");

    const proposal = await named(d1, [{ character: chosen }]);
    const actionId = await confirmAction(d1, proposal.id);

    seedSignup(database, "late-comer", state, CHANGED);
    const after = signups(database);

    assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
    assert.equal(signups(database), after, "a stale Confirm changes no signup");
    assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(proposal.id)?.["status"], "draft");
  });
}

test("an omitted member who signed up as reserve before the draft is removed, and a fresh reserve signup afterwards makes the retried build replace the draft", async () => {
  const { database, d1 } = setup();
  const chosen = seedRaider(database, "chosen", "tank");

  seedRaider(database, "standby", "healer");
  seedSignup(database, "standby", "reserve");

  await named(d1, [{ character: chosen }]);

  database.prepare("UPDATE signups SET updated_at = ? WHERE member_id = 'standby'").run(CHANGED);
  assert.equal((await build(d1, [{ character: chosen }], "p1")).kind, "invalid", "a stale draft is not handed back");
  const rebuilt = await named(d1, [{ character: chosen }], "p2", CHANGED);

  assert.deepEqual(seats(rebuilt), ["chosen:main:default"]);
});

async function omitMember(d1: D1Database, database: DatabaseSync, id: string, state = "in"): Promise<{ readonly omitted: string; readonly chosen: string }> {
  const chosen = seedRaider(database, `chosen-${id}`, "tank");
  const omitted = seedRaider(database, id, "healer");

  seedSignup(database, id, state);
  seedSignup(database, `chosen-${id}`);
  await confirmAndCheck(d1, (await named(d1, [{ character: chosen }], `omit-${id}`)).id);
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = ?").get(id)?.["state"], "out");

  return { omitted, chosen };
}

test("an officer can draft back a member that an earlier Confirm omitted, and Confirm seats them again", async () => {
  for (const state of ["in", "late", "reserve", "tentative"]) {
    const { database, d1 } = setup();
    const { omitted, chosen } = await omitMember(d1, database, `skipped-${state}`, state);

    const proposal = await named(d1, [{ character: chosen }, { character: omitted }], "back");

    assert.deepEqual(seats(proposal), [`chosen-skipped-${state}:main:signup`, `skipped-${state}:main:signup`], state);
    await confirmAndCheck(d1, proposal.id);
    assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = ?").get(`skipped-${state}`)?.["state"], "in", state);
  }
});

test("a drafted-back reserve seat becomes a reserve signup", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  await confirmAndCheck(d1, (await named(d1, [{ character: chosen }, { character: omitted, seat: "reserve" }], "back")).id);
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'skipped'").get()?.["state"], "reserve");
});

test("a member who opts out after an officer omitted them stays out of every list", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  assert.equal(await run(d1, withdrawSignup({ member_id: "skipped" }, 1, "2026-09-21T00:00:00Z", START)), "withdrawn");
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }]), /signed out/);
});

test("a member who opts out after the draft-back was built makes its Confirm stale", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");
  const proposal = await named(d1, [{ character: chosen }, { character: omitted }], "back");
  const actionId = await confirmAction(d1, proposal.id);

  assert.equal(await run(d1, withdrawSignup({ member_id: "skipped" }, 1, "2026-09-21T00:00:00Z", START)), "withdrawn");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'skipped'").get()?.["state"], "out");
});

test("an opt-out at the very instant of the Confirm still ends the omission", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  assert.equal(await run(d1, withdrawSignup({ member_id: "skipped" }, 1, CONFIRMED, START)), "withdrawn");
  assert.equal(database.prepare("SELECT updated_at FROM signups WHERE member_id = 'skipped'").get()?.["updated_at"], CONFIRMED);
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }]), /signed out/);
});

test("a member who never signed up but opted out is not drafted back, and an old out row stays refused", async () => {
  const { database, d1 } = setup();
  const declined = seedRaider(database, "declined", "tank");

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'declined', NULL, 'out', ?)").run(EARLIER);
  assert.match(await refused(d1, [{ character: declined }]), /signed out/);
});

test("a member who signs up again after an omission is an ordinary signup", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE member_id = 'skipped'").run(CHANGED);
  assert.deepEqual(seats(await named(d1, [{ character: chosen }, { character: omitted }], "again", CHANGED)), ["chosen-skipped:main:signup", "skipped:main:signup"]);
});

test("a draft-back keeps the away, rank and optional-raid checks", async () => {
  const { database, d1 } = setup("Hyjal Summit", 20, true);
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('skipped', ?, ?, 'other', ?)").run(RAID_DAY, RAID_DAY, CHANGED);
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }]), /away/);
  database.prepare("DELETE FROM absences").run();
  database.prepare("UPDATE members SET rank = 'member' WHERE id = 'skipped'").run();
  assert.deepEqual(seats(await named(d1, [{ character: chosen }, { character: omitted }], "back", CHANGED)), ["chosen-skipped:main:signup", "skipped:main:signup"], "an optional raid takes a Member who really signed up");
  database.prepare("UPDATE raids SET is_optional = 0").run();
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }], "official"), /not on a raid rank/);
});

test("an event copy that only updates the event place keeps the omission, and one that writes the signup again ends it", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  database.prepare("UPDATE signups SET event_place = 'x:confirmed' WHERE member_id = 'skipped'").run();
  assert.equal((await build(d1, [{ character: chosen }, { character: omitted }], "back", CHANGED)).kind, "created");
  database.prepare("UPDATE signups SET state = 'out', updated_at = ?, event_place = NULL WHERE member_id = 'skipped'").run(CHANGED);
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }], "later"), /signed out/);
});

test("a draft-back and a corrected list in a row: retries, the old controls and a second omission", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");

  const back = await named(d1, [{ character: chosen }, { character: omitted }], "back");
  const same = await build(d1, [{ character: omitted }, { character: chosen }], "back");

  assert.equal(same.kind, "existing", "a retry of the draft-back returns it");
  const old = await confirmAction(d1, back.id, "old-confirm");
  const fixed = await named(d1, [{ character: chosen }], "fix", CHANGED);

  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: back.id, actionId: old, now: CONFIRMED })), "expired", "the corrected list kills the first controls");
  await confirmAndCheck(d1, fixed.id);
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'skipped'").get()?.["state"], "out");
  assert.equal((await build(d1, [{ character: chosen }, { character: omitted }], "back")).kind, "invalid", "a used request id is never rebuilt");
  await confirmAndCheck(d1, (await named(d1, [{ character: chosen }, { character: omitted }], "again", CHANGED)).id);
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'skipped'").get()?.["state"], "in");
});

test("a second Confirm of a draft-back is already done, and an opt-out after it stays out", async () => {
  const { database, d1 } = setup();
  const { omitted, chosen } = await omitMember(d1, database, "skipped");
  const back = await named(d1, [{ character: chosen }, { character: omitted }], "back");
  const actionId = await confirmAction(d1, back.id);

  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: back.id, actionId, now: CONFIRMED })), "updated");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: back.id, actionId, now: CONFIRMED })), "already_done");
  assert.equal(await run(d1, withdrawSignup({ member_id: "skipped" }, 1, "2026-09-21T00:00:00Z", START)), "withdrawn");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: back.id, actionId, now: "2026-09-21T01:00:00Z" })), "already_done");
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'skipped'").get()?.["state"], "out");
  assert.match(await refused(d1, [{ character: chosen }, { character: omitted }]), /signed out/, "a member who left after the draft-back is a real opt-out");
});

test("a stale named draft is replaced by a build with no list, and by the list again", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");

  await named(d1, [{ character: one }]);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('one', ?, ?, 'other', ?)").run(RAID_DAY, RAID_DAY, CHANGED);

  assert.match(await refused(d1, [{ character: one }], "p2"), /away/);
  const plain = await build(d1, undefined, "p3", CHANGED);

  assert.equal(plain.kind, "created");
  assert.deepEqual(database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all().map(row => ({ ...row })), [
    { id: "p1", status: "superseded" },
    { id: "p3", status: "draft" },
  ]);
});

test("a swap keeps a named draft named, and the named draft still survives a build with no list", async () => {
  const { database, d1 } = setup();
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "tank");

  const proposal = await named(d1, [{ character: one }, { character: two, seat: "reserve" }]);

  assert.equal(await run(d1, createProposalAction(lead, { id: "swap", proposalId: proposal.id, actorId: "lead", action: "swap", payload: "", now: BUILT, expiresAt: EXPIRES })), "created");
  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: proposal.id, actionId: "swap", mainMember: "one", reserveMember: "two", now: BUILT })), "updated");

  const again = await build(d1, undefined, "p2", CHANGED);

  assert.equal(again.kind, "existing");
  assert.deepEqual(again.kind === "existing" ? seats(again.proposal) : [], ["one:reserve:default", "two:main:default"]);
});

test("a build with no list still drafts from signups and defaults", async () => {
  const { database, d1 } = setup();
  seedRaider(database, "default-tank", "tank");
  seedRaider(database, "keen", "healer");

  seedSignup(database, "keen");

  const outcome = await build(d1, undefined);

  assert.equal(outcome.kind, "created");
  assert.deepEqual(outcome.kind === "created" ? seats(outcome.proposal) : [], ["default-tank:main:default", "keen:main:signup"]);
});

async function confirmAndCheck(d1: D1Database, proposalId: string): Promise<void> {
  const actionId = await confirmAction(d1, proposalId);

  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId, actionId, now: CONFIRMED })), "updated");
}

test("a full 20-player draft from two crews cannot confirm after the raid shrinks", async () => {
  const { database, d1 } = setup("Onyx Hyjal");

  const roleAt = (i: number) => {
    if (i < 2) return "tank";

    if (i < 7) return "healer";

    return i < 13 ? "melee" : "ranged";
  };

  const lineup = Array.from({ length: 20 }, (_, i) => ({
    character: seedRaider(database, `player-${i}`, roleAt(i), "raider", i % 2 ? "onyx" : "amber"),
  }));

  const proposal = await named(d1, lineup);
  const actionId = await confirmAction(d1, proposal.id);

  assert.equal(proposal.members.length, 20);
  database.exec("UPDATE raids SET size = 10 WHERE id = 1");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
  assert.equal(signups(database), "[]");
});

function seedTankingHealer() {
  const fixture = setup();
  const druid = seedRaider(fixture.database, "druid", "healer");
  const priest = seedRaider(fixture.database, "priest", "healer");
  const spare = seedRaider(fixture.database, "spare", "tank");

  return { ...fixture, druid, priest, spare };
}

function seatRoles(proposal: RaidRosterProposal): string[] {
  return proposal.members.map(member => `${member.member_id}:${member.role}:${member.seat_kind}`).sort();
}

async function readRoles(d1: D1Database): Promise<string[]> {
  const roster = await run(d1, readRoster(lead, 1, RAID_DAY));

  return (roster?.members ?? []).map(member => `${member.member_id}:${member.role}:${member.state}`).sort();
}

test("an officer seats a healer as a tank for one raid, and a seat with no role keeps the character role", async () => {
  const { database, d1, druid, priest } = seedTankingHealer();
  const before = JSON.stringify(database.prepare("SELECT id, member_id, role, is_main FROM characters ORDER BY id").all());

  const proposal = await named(d1, [{ character: druid, role: "tank" }, { character: priest }]);

  assert.deepEqual(seatRoles(proposal), ["druid:tank:main", "priest:healer:main"]);
  assert.deepEqual(proposal.members.find(member => member.member_id === "druid"), {
    member_id: "druid", display_name: "druid", character_id: characterId(database, "druid"), character_name: druid, role: "tank", seat_kind: "main", seat_order: 0, source: "default",
  });
  assert.equal(JSON.stringify(database.prepare("SELECT id, member_id, role, is_main FROM characters ORDER BY id").all()), before, "the character keeps its own role");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups").get()?.["n"], 0);
});

test("naming the character's own role is an ordinary seat", async () => {
  const { d1, druid, spare } = seedTankingHealer();

  assert.deepEqual(seatRoles(await named(d1, [{ character: druid, role: "healer" }, { character: spare, role: "tank", seat: "reserve" }])), ["druid:healer:main", "spare:tank:reserve"]);
});

test("the same list with another role is a different draft", async () => {
  const { database, d1, druid } = seedTankingHealer();
  const first = await named(d1, [{ character: druid, role: "tank" }]);
  const retry = await build(d1, [{ character: druid, role: "tank" }], first.id, CHANGED);
  const same = await build(d1, [{ character: druid }], first.id, CHANGED);
  const other = await build(d1, [{ character: druid }], "p2", CHANGED);

  assert.equal(retry.kind, "existing", "the same list and role returns the draft");
  assert.equal(same.kind, "invalid", "a used request id with another role changes nothing");
  assert.equal(other.kind, "created", "a new request with another role replaces the draft");
  assert.deepEqual(other.kind === "created" ? seatRoles(other.proposal) : [], ["druid:healer:main"]);
  assert.deepEqual(database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all().map(row => ({ ...row })), [{ id: "p1", status: "superseded" }, { id: "p2", status: "draft" }]);
});

test("a swap pairs seats by the seat role, so a tanking healer swaps with a reserve tank", async () => {
  const { d1, druid, priest, spare } = seedTankingHealer();
  const proposal = await named(d1, [{ character: druid, role: "tank" }, { character: spare, seat: "reserve" }, { character: priest, seat: "reserve" }]);

  assert.equal(await run(d1, createProposalAction(lead, { id: "swap-bad", proposalId: proposal.id, actorId: "lead", action: "swap", payload: "", now: BUILT, expiresAt: EXPIRES })), "created");
  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: proposal.id, actionId: "swap-bad", mainMember: "druid", reserveMember: "priest", now: BUILT })), "invalid_selection", "a healer reserve is not a tank reserve");
  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: proposal.id, actionId: "swap-bad", mainMember: "druid", reserveMember: "spare", now: BUILT })), "updated");

  const after = await build(d1, undefined, "p2", CHANGED);

  assert.deepEqual(after.kind === "existing" ? seatRoles(after.proposal) : [], ["druid:tank:reserve", "priest:healer:reserve", "spare:tank:main"]);
});

test("Confirm seats the player, keeps the character role, and the confirmed seat reads as the named role", async () => {
  const { database, d1, druid, priest } = seedTankingHealer();
  seedSignup(database, "priest", "in");
  const proposal = await named(d1, [{ character: druid, role: "tank" }, { character: priest }]);

  await confirmAndCheck(d1, proposal.id);
  assert.deepEqual(await readRoles(d1), ["druid:tank:in", "priest:healer:in"]);
  assert.equal(database.prepare("SELECT role FROM characters WHERE member_id = 'druid'").get()?.["role"], "healer");

  const roster = await run(d1, readRoster(lead, 1, RAID_DAY));

  assert.equal(roster?.gaps.healer, Math.max(0, (roster?.targets.find(target => target.role === "healer")?.raid_seats ?? 0) - 1), "only the priest fills a healer seat");
  assert.equal(roster?.members.find(member => member.member_id === "druid")?.role, "tank");
});

test("a seat reads as the character role again once the member signs up again", async () => {
  const { database, d1, druid } = seedTankingHealer();
  const proposal = await named(d1, [{ character: druid, role: "tank" }]);

  await confirmAndCheck(d1, proposal.id);
  assert.deepEqual(await readRoles(d1), ["druid:tank:in"]);
  database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE member_id = 'druid'").run("2026-09-21T12:00:00Z");
  assert.deepEqual(await readRoles(d1), ["druid:healer:in"], "a newer choice of the member is not the officer's assignment");
});

test("a build with no list after Confirm keeps the assigned role, and that draft confirms", async () => {
  const { database, d1, druid } = seedTankingHealer();
  const proposal = await named(d1, [{ character: druid, role: "tank" }]);

  await confirmAndCheck(d1, proposal.id);

  const later = await build(d1, undefined, "p2", "2026-09-21T12:00:00Z");

  assert.equal(later.kind, "created");

  if (later.kind !== "created") return;
  assert.deepEqual(seatRoles(later.proposal), ["druid:tank:main", "priest:healer:main", "spare:tank:main"], "defaults keep their own roles");
  assert.equal(later.proposal.named, false, "a default draft stays a default draft");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p2", actionId: await confirmAction(d1, "p2"), now: "2026-09-21T13:00:00Z" })), "updated");
  assert.equal(database.prepare("SELECT role FROM characters WHERE member_id = 'druid'").get()?.["role"], "healer");
});

const ROLE_CHANGES: ReadonlyArray<readonly [string, string]> = [
  ["the member signs out", "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'druid', (SELECT id FROM characters WHERE member_id = 'druid'), 'out', '2026-09-19T18:00:00Z')"],
  ["the member goes away", "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('druid', '2026-09-22', '2026-09-22', 'other', '2026-09-19T18:00:00Z')"],
  ["the member leaves the raid ranks", "UPDATE members SET rank = 'member' WHERE id = 'druid'"],
  ["the member leaves the guild", "UPDATE members SET left_at = '2026-09-19T18:00:00Z' WHERE id = 'druid'"],
  ["the character is archived", "UPDATE characters SET archived_at = '2026-09-19T18:00:00Z' WHERE member_id = 'druid'"],
];

for (const [name, change] of ROLE_CHANGES) {
  test(`Confirm refuses an assigned role when ${name}`, async () => {
    const { database, d1, druid } = seedTankingHealer();
    const proposal = await named(d1, [{ character: druid, role: "tank" }]);
    const actionId = await confirmAction(d1, proposal.id);

    database.exec(change);
    const after = signups(database);

    assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: proposal.id, actionId, now: CONFIRMED })), "stale");
    assert.equal(signups(database), after);
  });
}

test("a role change of the character does not stale an assigned role, but still stales a seat with no role", async () => {
  const { database, d1, druid, priest } = seedTankingHealer();
  await named(d1, [{ character: druid, role: "tank" }]);
  const plain = await named(d1, [{ character: priest }], "p2", CHANGED);

  database.prepare("UPDATE characters SET role = 'melee' WHERE member_id IN ('druid', 'priest')").run();
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: plain.id, actionId: await confirmAction(d1, plain.id), now: CONFIRMED })), "stale");
  assert.equal(await build(d1, [{ character: druid, role: "tank" }], "p3", CHANGED).then(outcome => outcome.kind), "created");
  assert.equal(await run(d1, confirmRosterProposal(lead, { proposalId: "p3", actionId: await confirmAction(d1, "p3"), now: CONFIRMED })), "updated");
});

test("an assigned role keeps the signup, opt-out and away refusals of a named seat", async () => {
  const { database, d1, druid, priest } = seedTankingHealer();
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('priest', ?, ?, 'other', ?)").run(RAID_DAY, RAID_DAY, EARLIER);
  seedSignup(database, "druid", "out");

  assert.match(await refused(d1, [{ character: druid, role: "tank" }]), /signed out/);
  assert.match(await refused(d1, [{ character: priest, role: "tank" }]), /away on the raid day/);
});

test("an edit cannot replace a draft after another officer swaps or replaces its seats", async t => {
  const { database, d1 } = setup();

  t.after(() => database.close());
  const one = seedRaider(database, "one", "tank");
  const two = seedRaider(database, "two", "tank");
  const original = await named(d1, [{ character: one }, { character: two, seat: "reserve" }]);

  const edit = {
    raidId: 1, proposalId: "edit", localDate: RAID_DAY, now: CHANGED, expiresAt: EXPIRES,
    seats: [{ character: one, role: "healer" }, { character: two, seat: "reserve" }],
    editing: original,
  } as const;

  await run(d1, createProposalAction(lead, { id: "swap", proposalId: original.id, actorId: "lead", action: "swap", payload: "", now: BUILT, expiresAt: EXPIRES }));
  assert.equal(await run(d1, swapRosterProposal(lead, { proposalId: original.id, actionId: "swap", mainMember: "one", reserveMember: "two", now: BUILT })), "updated");
  assert.equal((await run(d1, buildRosterProposal(lead, edit))).kind, "invalid");
  await named(d1, [{ character: two }], "other");
  assert.equal((await run(d1, buildRosterProposal(lead, edit))).kind, "invalid");
  assert.equal(database.prepare("SELECT id FROM raid_roster_proposals WHERE status = 'draft'").get()?.["id"], "other");
});

test("partial names, departed members, and archived characters cannot authorize a named roster write", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  const active = seedRaider(database, "active", "tank");
  const departed = seedRaider(database, "departed", "healer");
  const archived = seedRaider(database, "archived", "melee");
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'departed'").run(BUILT);
  database.prepare("UPDATE characters SET archived_at = ? WHERE member_id = 'archived'").run(BUILT);

  const firstOnly = active.split(" ")[0] ?? "";
  assert.match(await refused(d1, [{ character: firstOnly }]), new RegExp(firstOnly, "u"));
  assert.match(await refused(d1, [{ character: departed }]), new RegExp(departed, "u"));
  assert.match(await refused(d1, [{ character: archived }]), new RegExp(archived, "u"));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 0);
  assert.equal(signups(database), "[]");
});
