import assert from "node:assert/strict";
import { test } from "node:test";
import { CREW_TARGETS, crewRaiders, deriveCrews, holdsRaidSeat, isCrewSlug, type CrewCandidate } from "@tiger/core/crews";
import type { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../src/stores/public-store.ts";
import { run } from "../run-effect.ts";
import { setCrew } from "../../src/domain/members.ts";

function member(first: string, role: string, crew: CrewCandidate["crew"], rank = "raider", className = "warrior"): CrewCandidate {
  return { first_name: first, last_name: "Main", class: className, role, rank, crew };
}

test("each crew targets 20 raid seats", () => {
  assert.equal(Object.values(CREW_TARGETS).reduce((total, seats) => total + seats, 0), 20);
});

test("crews count raid ranks by crew and role, and a member with no crew fills no seat", () => {
  const crews = deriveCrews([
    member("t1", "tank", "onyx"), member("t2", "tank", "onyx", "officer"), member("t3", "tank", "onyx"),
    member("h1", "healer", "amber", "trial", "priest"),
    member("h2", "healer", "amber", "reserve", "priest"),
    member("h3", "healer", "amber", "member", "priest"),
    member("x1", "melee", null),
    member("bad", "melee", "onyx", "raider", "not-a-class"),
  ]);

  assert.deepEqual(crews.map(crew => [crew.slug, crew.name]), [["onyx", "Onyx"], ["amber", "Amber"]]);
  assert.deepEqual(crews[0]?.seats[0], { role: "tank", raid_seats: 2, filled: 3, open_raid_seats: 0 }, "open seats stop at zero");
  assert.deepEqual(crews[0]?.seats[2], { role: "melee", raid_seats: 8, filled: 0, open_raid_seats: 8 }, "an unknown class fills nothing");
  assert.deepEqual(crews[1]?.seats[1], { role: "healer", raid_seats: 5, filled: 1, open_raid_seats: 4 }, "Reserve and Member ranks hold no raid seat");
});

test("one rule says who counts as a raider: a raid rank, a known class, and a raid role", () => {
  assert.deepEqual(["gm", "officer", "raider", "founding", "trial", "reserve", "member", "future", ""].map(holdsRaidSeat), [true, true, true, true, true, false, false, false, false]);

  const raiders = crewRaiders([
    member("a", "tank", "onyx", "gm", " Warrior "),
    member("b", "healer", null, "trial", "priest"),
    member("c", "melee", "amber", "reserve"),
    member("d", "social", "amber"),
    member("e", "ranged", "amber", "raider", "bard"),
    { first_name: "f", last_name: "Main", class: "mage", role: "ranged", rank: "raider" },
  ]);

  assert.deepEqual(raiders.map(raider => [raider.first_name, raider.class, raider.role, raider.crew]), [["a", "warrior", "tank", "onyx"], ["b", "priest", "healer", null], ["f", "mage", "ranged", null]], "the class is trimmed and lower-cased; a missing crew is none");
});

test("isCrewSlug accepts only the two crews", () => {
  assert.deepEqual(["onyx", "amber", "Onyx", "", null, undefined].map(isCrewSlug), [true, true, false, false, false, false]);
});

function seed(database: DatabaseSync): void {
  const add = database.prepare("INSERT INTO members (id, display_name, rank, joined_at, left_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z', ?)");
  const main = database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Main', ?, '', ?, 1)");

  add.run("off", "Offi", "officer", null);
  add.run("a", "Ann", "raider", null);
  add.run("b", "Bo", "raider", null);
  add.run("c", "Cy", "member", null);
  add.run("gone", "Gone", "raider", "2026-12-02T00:00:00Z");
  main.run("a", "Ann", "warrior", "tank");
  main.run("b", "Bo", "priest", "healer");
}

test("an officer sets and clears a crew; others and unknown members are refused", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seed(database);
    const crewOf = (id: string) => database.prepare("SELECT crew, crew_set_at FROM members WHERE id = ?").get(id);

    assert.equal(await run(d1, setCrew({ member_id: "a" }, { memberId: "b", crew: "onyx", now: "2026-12-06T10:00:00Z" })), "not_officer");
    assert.equal(await run(d1, setCrew({ member_id: "off" }, { memberId: "gone", crew: "onyx", now: "2026-12-06T10:00:00Z" })), "unknown_member", "a member who left");
    assert.equal(await run(d1, setCrew({ member_id: "off" }, { memberId: "nobody", crew: "onyx", now: "2026-12-06T10:00:00Z" })), "unknown_member");
    assert.equal(await run(d1, setCrew({ member_id: "off" }, { memberId: "a", crew: "onyx", now: "2026-12-06T10:00:00Z" })), "set");
    assert.deepEqual({ ...crewOf("a") }, { crew: "onyx", crew_set_at: "2026-12-06T10:00:00Z" });
    assert.equal(await run(d1, setCrew({ member_id: "off" }, { memberId: "a", crew: "onyx", now: "2026-12-06T11:00:00Z" })), "set");
    assert.equal(crewOf("a")?.["crew_set_at"], "2026-12-06T10:00:00Z", "the same crew keeps the first time");
    assert.equal(await run(d1, setCrew({ member_id: "off" }, { memberId: "a", crew: null, now: "2026-12-06T12:00:00Z" })), "set");
    assert.deepEqual({ ...crewOf("a") }, { crew: null, crew_set_at: "2026-12-06T12:00:00Z" });
    assert.throws(() => database.prepare("UPDATE members SET crew = 'teal' WHERE id = 'a'").run(), "only the two crews are stored");
  } finally {
    database.close();
  }
});

test("the public roster shows each member's crew and the seats each crew still needs", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seed(database);

    await run(d1, setCrew({ member_id: "off" }, { memberId: "a", crew: "onyx", now: "2026-12-06T10:00:00Z" }));
    await run(d1, setCrew({ member_id: "off" }, { memberId: "b", crew: "amber", now: "2026-12-06T10:05:00Z" }));
    await run(d1, setCrew({ member_id: "off" }, { memberId: "c", crew: "amber", now: "2026-12-06T10:06:00Z" }));

    const roster = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.deepEqual(roster.characters.map(character => [character.first_name, character.crew]), [["Ann", "onyx"], ["Bo", "amber"]], "only members with a main are listed");
    assert.deepEqual(roster.crews.map(crew => crew.slug), ["onyx", "amber"]);
    assert.deepEqual(roster.crews[0]?.seats[0], { role: "tank", raid_seats: 2, filled: 1, open_raid_seats: 1 });
    assert.deepEqual(roster.crews[1]?.seats[1], { role: "healer", raid_seats: 5, filled: 1, open_raid_seats: 4 });
    assert.equal(roster.updated_at, "2026-12-06T10:06:00Z", "a crew change moves the roster time");
  } finally {
    database.close();
  }
});
