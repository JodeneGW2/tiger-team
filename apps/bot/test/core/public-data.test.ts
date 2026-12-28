import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../src/stores/public-store.ts";
import { run } from "../run-effect.ts";
import { type DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { DEFAULT_SEAT_CLASSES } from "@tiger/core/seat-board";

function seedMember(
  database: DatabaseSync,
  id: string,
  rank: string,
  leftAt: string | null = null,
  duties = `["private-duty-${id}"]`,
): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at, left_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, `Nick ${id.toUpperCase()}`, rank, duties, "2026-01-01T00:00:00Z", leftAt);
}

function seedCharacter(
  database: DatabaseSync,
  id: number,
  memberId: string,
  firstName: string,
  lastName: string,
  characterClass: string,
  spec: string,
  role: string,
  isMain: number,
): void {
  database.prepare(`
    INSERT INTO characters
      (id, member_id, first_name, last_name, class, spec, role, is_main, level)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, memberId, firstName, lastName, characterClass, spec, role, isMain, 60);
}

function seedRaid(
  database: DatabaseSync,
  id: number,
  startsAt: string,
  status: string,
  instance: string,
): void {
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, startsAt, `${startsAt.slice(0, 11)}22:30:00Z`, instance, 20, status);
}

test("public roster lists the main of each active raid-rank member with their server name, GM and officers included, and leaves Members off", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "raider-1", "raider");
    seedMember(database, "trial-1", "trial");
    seedMember(database, "reserve-1", "reserve");
    seedMember(database, "left-1", "raider", "2026-08-01T00:00:00Z", '["loot"]');
    seedMember(database, "member-1", "member");
    seedMember(database, "gm-1", "gm");
    seedMember(database, "officer-1", "officer");
    seedMember(database, "officer-2", "officer");

    seedCharacter(database, 1, "raider-1", "Alice", "Alpha", "Warrior", "Protection", "tank", 1);
    seedCharacter(database, 2, "raider-1", "AliceAlt", "Alpha", "Paladin", "Protection", "tank", 0);
    seedCharacter(database, 3, "trial-1", "Bob", "Beta", "Mage", "Fire", "ranged", 1);
    seedCharacter(database, 4, "trial-1", "BobAlt", "Beta", "Hunter", "Marksmanship", "ranged", 0);
    seedCharacter(database, 5, "reserve-1", "Cara", "Gamma", "Priest", "Holy", "healer", 1);
    seedCharacter(database, 6, "left-1", "Gone", "Member", "Warrior", "Protection", "tank", 1);
    seedCharacter(database, 7, "member-1", "Frank", "Member", "Rogue", "Combat", "melee", 1);
    seedCharacter(database, 8, "gm-1", "Dana", "Delta", "Druid", "Restoration", "healer", 1);
    seedCharacter(database, 9, "officer-1", "Eli", "Epsilon", "Rogue", "Combat", "melee", 1);
    seedCharacter(database, 10, "officer-2", "NoMain", "Alt", "Hunter", "Beast Mastery", "ranged", 0);

    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));
    const { classes_by_role: classes, preferred_by_role: preferred, updated_at: updatedAt, crews, ...rest } = result;

    assert.match(String(updatedAt), /^\d{4}-\d{2}-\d{2}/u, "the roster carries the time it last changed");
    assert.deepEqual(crews.map(crew => [crew.slug, crew.seats.map(seat => [seat.role, seat.raid_seats, seat.filled])]), [
      ["onyx", [["tank", 2, 0], ["healer", 5, 0], ["melee", 8, 0], ["ranged", 5, 0]]],
      ["amber", [["tank", 2, 0], ["healer", 5, 0], ["melee", 8, 0], ["ranged", 5, 0]]],
    ], "both crews are listed, empty until officers pick members");
    assert.deepEqual(preferred, {}, "no preference without the prod var");
    assert.deepEqual((await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" }, { seatPreferencesJson: '{"healer":"Holy Paladin"}' })))).preferred_by_role, { healer: "Holy Paladin" });

    assert.deepEqual(rest, {
      characters: [
        { display_name: "Nick GM-1", first_name: "Dana", last_name: "Delta", class: "Druid", spec: "Restoration", role: "healer", rank: "gm", founding: false, duties: [], crew: null },
        { display_name: "Nick OFFICER-1", first_name: "Eli", last_name: "Epsilon", class: "Rogue", spec: "Combat", role: "melee", rank: "officer", founding: false, duties: [], crew: null },
        { display_name: "Nick RAIDER-1", first_name: "Alice", last_name: "Alpha", class: "Warrior", spec: "Protection", role: "tank", rank: "raider", founding: false, duties: [], crew: null },
        { display_name: "Nick TRIAL-1", first_name: "Bob", last_name: "Beta", class: "Mage", spec: "Fire", role: "ranged", rank: "trial", founding: false, duties: [], crew: null },
        { display_name: "Nick RESERVE-1", first_name: "Cara", last_name: "Gamma", class: "Priest", spec: "Holy", role: "healer", rank: "reserve", founding: false, duties: [], crew: null },
      ],
    });

    assert.deepEqual(classes, DEFAULT_SEAT_CLASSES, "no configuration gives the default classes");
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("private-duty-raider-1"), false);
    assert.equal(serialized.includes("Nick MEMBER-1"), false, "a Member is not on the public roster");
    assert.equal(serialized.includes("Frank"), false, "a Member is not on the public roster");
    assert.equal(serialized.includes("Nick LEFT-1"), false, "a member who left keeps their server name private");
    assert.equal(serialized.includes("Nick OFFICER-2"), false, "a member with no main keeps their server name private");
    assert.equal(serialized.includes("Gone"), false);
    assert.equal(serialized.includes("Alt\""), false, "alts and members with no main are not listed");
    assert.equal(serialized.includes("gm-1"), false);
  } finally {
    database.close();
  }
});

test("the public roster carries duty titles for known duties only, in stored order", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "lead", "officer", null, '["recruitment", "raid_lead", "private-duty"]');
    seedCharacter(database, 1, "lead", "Lead", "Main", "Warrior", "Protection", "tank", 1);
    seedMember(database, "plain", "officer", null, "[]");
    seedCharacter(database, 2, "plain", "Plain", "Main", "Mage", "Fire", "ranged", 1);
    const roster = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.deepEqual(roster.characters.map(character => [character.first_name, character.duties]), [["Lead", ["Recruitment Officer", "Raid Lead"]], ["Plain", []]]);
    assert.equal(JSON.stringify(roster).includes("private-duty"), false);
  } finally {
    database.close();
  }
});

test("the public roster never serializes member ids or raw duty codes", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "gm-1", "gm", null, '["raid_lead"]');
    seedMember(database, "loot-1", "officer", null, '["loot"]');
    seedMember(database, "invalid-duties-1", "raider", null, "[");

    seedCharacter(database, 1, "gm-1", "Gamma", "Mike", "Rogue", "Combat", "melee", 1);
    seedCharacter(database, 2, "loot-1", "Loot", "Officer", "Rogue", "Combat", "melee", 1);
    seedCharacter(database, 3, "invalid-duties-1", "Odd", "Duties", "Hunter", "Marksmanship", "ranged", 1);

    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.deepEqual(result.characters.map(character => [character.first_name, character.duties]), [["Gamma", ["Raid Lead"]], ["Loot", ["Loot & Gear Officer"]], ["Odd", []]]);

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("gm-1"), false);
    assert.equal(serialized.includes("loot-1"), false);
    assert.equal(serialized.includes("raid_lead"), false);
    assert.equal(serialized.includes("invalid-duties-1"), false);
  } finally {
    database.close();
  }
});

test("public progress includes completed raids and killed bosses only", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "officer-1", "officer");
    seedCharacter(database, 1, "officer-1", "Lead", "Officer", "Warrior", "Protection", "tank", 1);
    seedRaid(database, 1, "2026-09-10T20:30:00Z", "done", "Molten Core");
    seedRaid(database, 2, "2026-09-12T20:30:00Z", "done", "Onyxia's Lair");
    seedRaid(database, 3, "2026-09-14T20:30:00Z", "live", "Blackwing Lair");

    const insertBoss = database.prepare(`
      INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    insertBoss.run(1, "Lucifron", 1, "killed", 5, "2026-09-10T21:15:00Z");
    insertBoss.run(1, "Magmadar", 2, "progress", 10, null);
    insertBoss.run(2, "Onyxia", 1, "killed", 12, "2026-09-12T21:45:00Z");
    insertBoss.run(3, "Razorgore", 1, "killed", 1, "2026-09-14T21:00:00Z");

    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicProgress({ member_id: "public" })));

    assert.deepEqual(result, {
      raids: [
        {
          id: 2,
          starts_at: "2026-09-12T20:30:00Z",
          ends_at: "2026-09-12T22:30:00Z",
          instance: "Onyxia's Lair",
          status: "done",
          bosses: [
            { boss: "Onyxia", position: 1, status: "killed", pulls: 12, killed_at: "2026-09-12T21:45:00Z" },
          ],
        },
        {
          id: 1,
          starts_at: "2026-09-10T20:30:00Z",
          ends_at: "2026-09-10T22:30:00Z",
          instance: "Molten Core",
          status: "done",
          bosses: [
            { boss: "Lucifron", position: 1, status: "killed", pulls: 5, killed_at: "2026-09-10T21:15:00Z" },
          ],
        },
      ],
    });

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("Magmadar"), false);
    assert.equal(serialized.includes("Razorgore"), false);
  } finally {
    database.close();
  }
});

test("public loot returns only item, boss, recipient, raid date, and reason", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "raider-1", "raider");
    seedMember(database, "officer-1", "officer");
    seedCharacter(database, 1, "raider-1", "Alice", "Alpha", "Warrior", "Protection", "tank", 1);
    seedRaid(database, 1, "2026-09-10T20:30:00Z", "done", "Molten Core");

    database.prepare(`
      INSERT INTO loot
        (id, raid_id, character_id, item_id, item_name, awarded_by, reason, awarded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      1,
      1,
      1,
      18803,
      "Finkle's Lava Dredger",
      "officer-1",
      "Upgrade for the main tank.",
      "2026-09-10T21:30:00Z",
    );

    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })));

    assert.deepEqual(result, {
      loot: [
        {
          item_id: 18803,
          item_name: "Finkle's Lava Dredger",
          boss: null,
          character_first_name: "Alice",
          character_last_name: "Alpha",
          raid_date: "2026-09-10T20:30:00Z",
          reason: "Upgrade for the main tank.",
          kind: null,
        },
      ],
    });

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("officer-1"), false);
    assert.equal(serialized.includes("2026-09-10T21:30:00Z"), false);
  } finally {
    database.close();
  }
});

test("public prized returns revision and prized items without private ids", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "raider-1", "raider");
    seedMember(database, "social-1", "member");
    seedMember(database, "officer-1", "officer");
    database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("Alder Stone", "raider-1");
    database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("Private Social", "social-1");

    database.prepare("INSERT INTO qm_prized_revision (id, revision, changed_at) VALUES (1, 3, '2026-09-10T12:00:00Z') ON CONFLICT (id) DO UPDATE SET revision = 3, changed_at = excluded.changed_at").run();
    database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7002, 'Zebra Blade', 4, 'prized'), (NULL, 'Alpha Ring', NULL, 'prized'), (7003, 'Ordinary Cloak', 4, 'ordinary'), (7004, 'Unseen Drop', 4, 'unreviewed')").run();

    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicPrized({ member_id: "public" })));

    assert.deepEqual(result, {
      revision: 3,
      prized: [
        { item_id: null, name: "Alpha Ring" },
        { item_id: 7002, name: "Zebra Blade" },
      ],
    });

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("raider-1"), false);
    assert.equal(serialized.includes("officer-1"), false);
    assert.equal(serialized.includes("Private Social"), false);
  } finally {
    database.close();
  }
});


test("rule 36: the public prized list shows each item's season only when more than one loot season exists", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "officer-1", "officer");
    database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'open', 'seed', 'officer-1', '2026-09-01T00:00:00Z')").run();
    database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7002, 'Zebra Blade', 4, 'prized', 1), (7005, 'Beta Crown', 4, 'prized', NULL)").run();
    assert.deepEqual((await run(d1, Effect.flatMap(PublicStore, store => store.publicPrized({ member_id: "public" })))).prized, [{ item_id: 7005, name: "Beta Crown" }, { item_id: 7002, name: "Zebra Blade" }], "one season: no season in the data");

    database.prepare("UPDATE qm_seasons SET status = 'closed'").run();
    database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season 2', 'open', 'seed', 'officer-1', '2026-10-01T00:00:00Z')").run();
    assert.deepEqual((await run(d1, Effect.flatMap(PublicStore, store => store.publicPrized({ member_id: "public" })))).prized, [{ item_id: 7005, name: "Beta Crown", season: null }, { item_id: 7002, name: "Zebra Blade", season: "Season 1" }]);
  } finally {
    database.close();
  }
});

test("Member and unknown ranks stay off the public roster, and Founding Member fills a raid seat", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    for (const [index, rank] of ["member", "founding", "future"].entries()) {
      seedMember(database, rank, rank, null, "[]");
      seedCharacter(database, index + 1, rank, rank, "Main", "Warrior", "Protection", "tank", 1);
    }

    database.prepare("UPDATE members SET crew = 'onyx'").run();
    const result = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));
    assert.deepEqual(result.characters.map(character => character.rank), ["founding"]);
    assert.equal(result.crews[0]?.seats[0]?.open_raid_seats, 1);
  } finally {
    database.close();
  }
});


test("the public roster follows rank order and then character name", async () => {
  const { database, d1 } = openMigratedDatabase();
  const ranks = ["reserve", "trial", "member", "raider", "founding", "officer", "gm", "future"];

  try {
    for (const [index, rank] of ranks.entries()) {
      seedMember(database, rank, rank, null, "[]");
      seedCharacter(database, index + 1, rank, "Zulu", rank, "Warrior", "Protection", "tank", 1);
    }

    seedMember(database, "officer-two", "officer", null, "[]");
    seedCharacter(database, 9, "officer-two", "Alpha", "Officer", "Mage", "Fire", "ranged", 1);
    const roster = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.deepEqual(roster.characters.map(character => `${character.rank}:${character.first_name}`),
      ["gm:Zulu", "officer:Alpha", "officer:Zulu", "founding:Zulu", "raider:Zulu", "trial:Zulu", "reserve:Zulu"]);
  } finally {
    database.close();
  }
});

test("a founding-marked Member fills no raid seat", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedMember(database, "rowan", "member", null, "[]");
    seedCharacter(database, 1, "rowan", "Rowan", "Vale", "Druid", "Restoration", "healer", 1);
    seedMember(database, "social", "member", null, "[]");
    seedCharacter(database, 2, "social", "Soc", "Member", "Priest", "Holy", "healer", 1);
    database.prepare("UPDATE members SET founding = 1, crew = 'onyx'").run();
    const roster = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.equal(roster.crews[0]?.seats[1]?.filled, 0);
    assert.equal(roster.crews[0]?.seats[1]?.open_raid_seats, 5);
  } finally {
    database.close();
  }
});

test("the flag keeps rank order and rank controls raid seats", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    for (const [index, rank] of ["gm", "officer", "trial", "member", "raider"].entries()) {
      seedMember(database, rank, rank, null, "[]");
      seedCharacter(database, index + 1, rank, rank, "Main", "Warrior", "Protection", "tank", 1);
    }

    database.prepare("UPDATE members SET founding = 1, crew = 'onyx'").run();
    const roster = await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));

    assert.deepEqual(roster.characters.map(character => character.rank), ["gm", "officer", "raider", "trial"]);
    assert.ok(roster.characters.every(character => character.founding));
    assert.deepEqual(roster.crews[0]?.seats[0], { role: "tank", raid_seats: 2, filled: 4, open_raid_seats: 0 }, "rank decides the raid seats");
  } finally {
    database.close();
  }
});
