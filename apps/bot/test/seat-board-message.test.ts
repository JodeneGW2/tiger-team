import assert from "node:assert/strict";
import { test } from "node:test";
import { CREW_TARGETS, CREWS, deriveCrews, type CrewSlug } from "@tiger/core/crews";
import type { PublicRosterSent } from "../src/stores/public-store.ts";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { DEFAULT_SEAT_CLASSES, SEAT_ROLES, type SeatClasses, type SeatPreferences, type SeatRole } from "@tiger/core/seat-board";
import { classEmoji, seatBoardContent, seatBoardFingerprint, type SeatBoardSource } from "../src/seat-board-message.ts";

const APPLY = { apply: "https://tigerteam.gg/apply", team: "https://tigerteam.gg/team" };

const EMOJI = classEmoji(CHARACTER_CLASSES.map((slug, index) => ({ id: `90000000000000000${index}`, name: `tt_${slug}` })));

const PROD_PREFERRED: SeatPreferences = { healer: "Holy Paladin", ranged: "Mage, Warlock or Balance Druid" };

type Character = PublicRosterSent["characters"][number];

function character(first: string, role: string, crew: CrewSlug | null, className = "warrior", rank = "raider"): Character {
  return { display_name: null, first_name: first, last_name: "Main", class: className, spec: "", role, rank, founding: false, duties: [], crew };
}

function source(characters: Character[], classes: SeatClasses = DEFAULT_SEAT_CLASSES, preferred: SeatPreferences = {}): SeatBoardSource {
  return { characters, crews: deriveCrews(characters), classes_by_role: classes, preferred_by_role: preferred };
}

function content(built: ReturnType<typeof seatBoardContent>): string {
  assert.ok("content" in built, JSON.stringify(built));

  return built.content;
}

const warrior = "<:tt_warrior:900000000000000000>";

const paladin = "<:tt_paladin:900000000000000001>";

const priest = "<:tt_priest:900000000000000004>";

const mage = "<:tt_mage:900000000000000006>";

test("before any crew is set: every raider by role, the crews-not-set line, the roster and apply links, and the time", () => {
  assert.equal(content(seatBoardContent(source([], DEFAULT_SEAT_CLASSES, PROD_PREFERRED), EMOJI, 1_765_000_000, APPLY)), [
    "**The team**",
    "Crews are not set yet. 0 raiders so far.",
    "Tanks: 0",
    "Healers: 0",
    "Melee: 0",
    "Ranged: 0",
    "Full roster: <https://tigerteam.gg/team>",
    "Apply: <https://tigerteam.gg/apply>",
    "Updated <t:1765000000:f>",
  ].join("\n"));

  const waiting = content(seatBoardContent(source([character("Hope", "healer", null, "priest"), character("Ivy", "healer", null, "priest")]), EMOJI, 1, APPLY)).split("\n");
  assert.equal(waiting[1], "Crews are not set yet. 2 raiders so far.");
  assert.equal(waiting[3], `Healers: ${priest}${priest} 2`);
  assert.ok(waiting.every(line => !line.includes("/20") && !line.startsWith("Looking for")), "no seat targets before crews are set");
});

test("a partial roster shows each crew's emoji and open cells, who is still being placed, and only the roles with a gap", () => {
  const characters = [
    character("Zara", "tank", "onyx", "paladin", "officer"),
    character("Tom", "tank", "onyx"),
    character("Hope", "healer", "onyx", "priest"),
    character("Ann", "tank", "amber"),
    character("Mia", "ranged", "amber", "mage", "trial"),
    character("Pat", "melee", null, "warrior", "raider"),
    character("Quin", "healer", null, "priest", "gm"),
    character("Res", "melee", "onyx", "warrior", "reserve"),
    character("Soc", "melee", "amber", "warrior", "member"),
    character("Odd", "social", "amber"),
  ];

  const lines = content(seatBoardContent(source(characters, DEFAULT_SEAT_CLASSES, PROD_PREFERRED), EMOJI, 1, APPLY)).split("\n");

  assert.deepEqual(lines.slice(0, 12), [
    "**The team**",
    "**Onyx** · 3/20",
    `Tanks: ${warrior}${paladin} 2/2`,
    `Healers: ${priest} ▢ ▢ ▢ ▢ 1/5`,
    "Melee: ▢ ▢ ▢ ▢ ▢ ▢ ▢ ▢ 0/8",
    "Ranged: ▢ ▢ ▢ ▢ ▢ 0/5",
    "**Amber** · 2/20",
    `Tanks: ${warrior} ▢ 1/2`,
    "Healers: ▢ ▢ ▢ ▢ ▢ 0/5",
    "Melee: ▢ ▢ ▢ ▢ ▢ ▢ ▢ ▢ 0/8",
    `Ranged: ${mage} ▢ ▢ ▢ ▢ 1/5`,
    "Placing soon: 2",
  ]);
  assert.equal(lines[12], "Looking for: Tanks, Healers, Melee, Ranged", "Amber still has a tank seat open");
});

test("the tanks stay out of Looking for once both crews have their tanks", () => {
  const tanks = [character("a", "tank", "onyx"), character("b", "tank", "onyx"), character("c", "tank", "amber"), character("d", "tank", "amber")];
  const text = content(seatBoardContent(source(tanks, DEFAULT_SEAT_CLASSES), EMOJI, 1, APPLY));

  assert.ok(text.includes(`Tanks: ${warrior}${warrior} 2/2`));
  assert.ok(text.includes("Looking for: Healers, Melee, Ranged\n"));
  assert.ok(!text.includes("-# Tanks"));
});

test("members past a crew's target all show, with the real count and no open cell", () => {
  const tanks = ["a", "b", "c"].map(name => character(name, "tank", "onyx"));
  const lines = content(seatBoardContent(source(tanks), EMOJI, 1, APPLY)).split("\n");

  assert.equal(lines[1], "**Onyx** · 3/20");
  assert.equal(lines[2], `Tanks: ${warrior}${warrior}${warrior} 3/2`);
});

test("Placing soon and Looking for are left out when nothing is left to say", () => {
  const every = [...CHARACTER_CLASSES];
  const classes: SeatClasses = { tank: every, healer: every, melee: every, ranged: every };
  const characters = crewMembers("onyx").concat(crewMembers("amber"));
  const lines = content(seatBoardContent(source(characters, classes), EMOJI, 1, APPLY)).split("\n");

  assert.ok(lines.every(line => !line.startsWith("Placing soon") && !line.startsWith("Looking for") && !line.startsWith("-#") && !line.includes("▢")));
  assert.equal(lines.length, 1 + 2 * 5 + 3, "the title, two crews of five lines each, the roster and apply links, and the time");
});

function crewMembers(crew: CrewSlug): Character[] {
  return SEAT_ROLES.flatMap(role => Array.from({ length: CREW_TARGETS[role] }, (_, index) => character(`${crew}-${role}-${index}`, role, crew, CHARACTER_CLASSES[index % CHARACTER_CLASSES.length])));
}

test("the board counts are the crews' seat counts, so the board and the site cannot disagree", () => {
  const characters = [...crewMembers("onyx").slice(0, 13), ...crewMembers("amber").slice(4, 19), character("Loose", "melee", null)];
  const roster = source(characters);
  const lines = content(seatBoardContent(roster, EMOJI, 1, APPLY)).split("\n");

  assert.deepEqual(roster.crews.map(crew => crew.slug), ["onyx", "amber"]);

  for (const crew of roster.crews) {
    const start = lines.indexOf(`**${crew.name}** · ${crew.seats.reduce((total, seats) => total + seats.filled, 0)}/20`);

    assert.ok(start >= 0, `${crew.name} total`);
    assert.deepEqual(crew.seats.map(seats => seats.role), ["tank", "healer", "melee", "ranged"]);
    crew.seats.forEach((seats, offset) => assert.ok(lines[start + 1 + offset]?.endsWith(` ${seats.filled}/${seats.raid_seats}`), `${crew.name} ${seats.role}: ${lines[start + 1 + offset]}`));
  }
});

test("a full board of 40 raiders stays under the 2,000 character limit, and so does one gap per role with the production notes", () => {
  const bigEmoji = classEmoji(CHARACTER_CLASSES.map(slug => ({ id: "1234567890123456789", name: `tt_${slug}` })));
  const full = CREWS.flatMap(crewMembers);
  const fullText = content(seatBoardContent(source(full), bigEmoji, 1_765_000_000, APPLY));

  assert.equal((fullText.match(/<:tt_[a-z]+:\d+>/gu) ?? []).length, 40);
  assert.ok(!fullText.includes("▢") && !fullText.includes("Looking for"));
  assert.ok(fullText.length < 2_000, `${fullText.length} characters`);

  const gaps = full.filter(entry => !["onyx-tank-0", "onyx-healer-0", "onyx-melee-0", "onyx-ranged-0"].includes(entry.first_name));
  const worst = content(seatBoardContent(source(gaps, DEFAULT_SEAT_CLASSES, { ...PROD_PREFERRED, tank: "Protection Warrior", melee: "Rogue" }), bigEmoji, 1_765_000_000, APPLY));

  assert.equal((worst.match(/<:tt_[a-z]+:\d+>/gu) ?? []).length, 36);
  assert.ok(worst.includes("-# Ranged:"));
  assert.ok(worst.length < 2_000, `${worst.length} characters`);
});

test("60 raiders (30 per crew) still fit in one message: each row shows fewer emoji and ends with +N, and the counts stay true", () => {
  const bigEmoji = classEmoji(CHARACTER_CLASSES.map(slug => ({ id: "1234567890123456789", name: `tt_${slug}` })));
  const sizes = { tank: 4, healer: 6, melee: 12, ranged: 8 } satisfies Record<SeatRole, number>;

  const crowd = CREWS.flatMap(crew => Object.entries(sizes).flatMap(([role, count]) => Array.from({ length: count }, (_, index) => character(`${crew}-${role}-${index}`, role, crew, CHARACTER_CLASSES[index % CHARACTER_CLASSES.length]))));
  const text = content(seatBoardContent(source(crowd), bigEmoji, 1_765_000_000, APPLY));
  const lines = text.split("\n");

  assert.equal(crowd.length, 60);
  assert.ok(text.length <= 2_000, `${text.length} characters`);
  assert.equal(lines[1], "**Onyx** · 30/20");
  assert.ok(lines[2]?.endsWith(" 4/2") && lines[4]?.endsWith(" 12/8"), "the counts are the real ones");
  assert.ok(lines.slice(2, 6).some(line => /\+\d+ /u.test(line)), "a crowded row says how many more there are");
  assert.ok(text.includes("Apply: <") && text.includes("Updated <t:"), "the footer is kept");
});

test("a raider whose class has no guild emoji refuses the content and names the class; an unplaced one needs none", () => {
  const partial = classEmoji([{ id: "1", name: "tt_warrior" }]);
  const built = seatBoardContent(source([character("Hope", "healer", "onyx", "priest"), character("Tom", "tank", "amber")]), partial, 1, APPLY);

  assert.deepEqual(built, { missing: ["priest"] });
  assert.ok("content" in seatBoardContent(source([character("Tom", "tank", "onyx"), character("Hope", "healer", null, "priest")]), partial, 1, APPLY), "once crews are set, a member with no crew shows no emoji");
  assert.deepEqual(seatBoardContent(source([character("Hope", "healer", null, "priest")]), partial, 1, APPLY), { missing: ["priest"] }, "before crews are set, every raider shows an emoji");
  assert.equal(classEmoji([{ id: null, name: "tt_warrior" }]).size, 0, "an emoji without an id is not usable");
  assert.equal(classEmoji([{ id: "2", name: "tt_druid", animated: true }]).get("druid"), "<a:tt_druid:2>");
});

test("the fingerprint ignores the time and changes with a name, a class, a role, a crew, a class list, or a preference", async () => {
  const base = source([character("Tom", "tank", "onyx"), character("Una", "healer", null, "priest")]);
  const same = await seatBoardFingerprint(base);

  assert.equal(await seatBoardFingerprint(source([character("Tom", "tank", "onyx"), character("Una", "healer", null, "priest")])), same);
  assert.equal(await seatBoardFingerprint(source([character("Una", "healer", null, "priest"), character("Tom", "tank", "onyx")])), same, "the order of the roster does not matter");
  assert.notEqual(await seatBoardFingerprint(source([character("Tim", "tank", "onyx"), character("Una", "healer", null, "priest")])), same, "a name change");
  assert.notEqual(await seatBoardFingerprint(source([character("Tom", "tank", "onyx", "paladin"), character("Una", "healer", null, "priest")])), same, "a class change");
  assert.notEqual(await seatBoardFingerprint(source([character("Tom", "melee", "onyx"), character("Una", "healer", null, "priest")])), same, "a role change");
  assert.notEqual(await seatBoardFingerprint(source([character("Tom", "tank", "amber"), character("Una", "healer", null, "priest")])), same, "a move to the other crew");
  assert.notEqual(await seatBoardFingerprint(source([character("Tom", "tank", "onyx"), character("Una", "healer", "onyx", "priest")])), same, "a member placed in a crew");
  assert.notEqual(await seatBoardFingerprint(source([character("Tom", "tank", "onyx"), character("Una", "healer", null, "priest", "reserve")])), same, "a member who stops counting as a raider");
  assert.notEqual(await seatBoardFingerprint({ ...base, classes_by_role: { ...DEFAULT_SEAT_CLASSES, tank: ["druid"] } }), same, "a class list change");
  assert.notEqual(await seatBoardFingerprint({ ...base, preferred_by_role: PROD_PREFERRED }), same, "a preference change");
  assert.equal(content(seatBoardContent(base, EMOJI, 5, APPLY)).includes("<t:5:f>"), true);
});
