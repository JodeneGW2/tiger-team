import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { crewCopy, crewSeam, say } from "./crew-seam.ts";
import { loadCopy } from "./copy.ts";
import { publicRosterSchema } from "@tiger/core/public-roster";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

const member = { first_name: "Test", last_name: "Player", class: "shaman", spec: "restoration", role: "healer", rank: "raider" };

const base = { characters: [member] };

const words = crewCopy(await loadCopy());

test("older rosters show members without a crew and two forming crews", () => {
  const view = crewSeam(decodePublicRoster(base), words);

  assert.equal(view.unassigned.length, 0);
  assert.deepEqual(view.rows.map(row => row.onyx.open), [2, 5, 8, 5]);
  assert.deepEqual(view.rows.map(row => row.amber.open), [2, 5, 8, 5]);
  assert.ok(view.crews.every(crew => crew.needs.startsWith("Forming.")));
});

test("assigned members and the published seat counts belong to one crew", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, crew: "amber", display_name: "Friend" }], crews: [{ slug: "amber", name: "Amber", seats: [{ role: "healer", raid_seats: 5, filled: 1, open_raid_seats: 4 }] }] });
  const view = crewSeam(roster, words);

  assert.equal(view.rows[1]?.amber.members[0]?.name, "Friend");
  assert.equal(view.rows[1]?.amber.open, 4);
  assert.equal(view.rows[1]?.onyx.members.length, 0);
  assert.equal(view.unassigned.length, 0);
});

test("keeps assigned non-raid roles visible outside the crew rows", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, role: "social", crew: "onyx" }] });
  const view = crewSeam(roster, words);

  assert.equal(view.placed, true);
  assert.equal(view.unassigned[0]?.name, "Test Player");
  assert.equal(view.crews[0]?.count, 1);
});

test("orders non-seat members after seat holders without counting them as filled", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, rank: "reserve", crew: "onyx" }, { ...member, first_name: "Raid", crew: "onyx" }] });
  const side = crewSeam(roster, words).rows[1]?.onyx;

  assert.equal(side?.filled, 1);
  assert.equal(side?.open, 4);
  assert.deepEqual(side?.members.map(entry => entry.seat), [true, false]);
});

test("launch view places only members without a raid role in unassigned", () => {
  const roster = decodePublicRoster({ characters: [member, { ...member, first_name: "Social", role: "social" }] });
  const view = crewSeam(roster, words);

  assert.deepEqual(view.unassigned.map(entry => entry.name), ["Social Player"]);
  assert.deepEqual(view.rows[1]?.onyx.members.map(entry => entry.name), ["Test Player"]);
});

test("crew text comes from the copy deck, with one and many forms", () => {
  const roster = decodePublicRoster({ ...base, characters: [{ ...member, crew: "onyx" }, { ...member, first_name: "Bench", rank: "reserve", crew: "amber" }] });
  const view = crewSeam(roster, words);

  assert.equal(say(words, "team.crews.count", { count: 1 }), "1 member");
  assert.equal(say(words, "team.crews.count", { count: 3 }), "3 members");
  assert.equal(view.crews[0]?.needs, "Needs 2 tanks, 4 healers, 8 melee, 5 ranged.");
  assert.equal(view.rows[1]?.onyx.members[0]?.label, "Test Player, Shaman, Onyx");
  assert.equal(view.rows[1]?.amber.members[0]?.label, "Bench Player, Shaman, Amber, reserve");
  assert.equal(view.rows[0]?.label, "Tanks");
});
