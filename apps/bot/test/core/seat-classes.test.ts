import assert from "node:assert/strict";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { DEFAULT_SEAT_CLASSES } from "@tiger/core/seat-board";
import * as Effect from "effect/Effect";
import { isServingOfficer } from "../../src/domain/members.ts";
import { resolveSeatClasses, resolveSeatPreferences, SeatsStore } from "../../src/stores/seats-store.ts";
import { parseClassOption } from "../../src/stores/seat-class-text.ts";
import { run } from "../run-effect.ts";

const PROD = JSON.stringify({ tank: ["warrior", "paladin"], healer: ["priest"], melee: ["rogue"], ranged: ["mage"] });

test("defaults apply when nothing is configured", () => {
  assert.deepEqual(resolveSeatClasses(null, undefined), { classes: DEFAULT_SEAT_CLASSES, invalid: [] });
});

test("each role resolves on its own: D1 over the prod var over the default", () => {
  const result = resolveSeatClasses(JSON.stringify({ healer: ["druid", "shaman"] }), JSON.stringify({ tank: ["paladin"] }));

  assert.deepEqual(result.classes, { tank: ["paladin"], healer: ["druid", "shaman"], melee: DEFAULT_SEAT_CLASSES.melee, ranged: DEFAULT_SEAT_CLASSES.ranged });
  assert.deepEqual(result.invalid, []);
});

test("a malformed entry falls through for that role and is reported without its payload", () => {
  const result = resolveSeatClasses(JSON.stringify({ tank: "warrior", healer: ["bard"], melee: [] }), PROD);

  assert.deepEqual(result.classes, { tank: ["warrior", "paladin"], healer: ["priest"], melee: ["rogue"], ranged: ["mage"] });
  assert.deepEqual(result.invalid, [{ source: "settings", role: "tank" }, { source: "settings", role: "healer" }, { source: "settings", role: "melee" }]);
  assert.ok(!JSON.stringify(result.invalid).includes("bard"));

  const broken = resolveSeatClasses("not json", "[1]");

  assert.deepEqual(broken.classes, DEFAULT_SEAT_CLASSES);
  assert.deepEqual(broken.invalid, [{ source: "settings", role: null }, { source: "prod_var", role: null }]);
});

test("entries are normalized: trimmed, lower-cased, deduplicated, in list order", () => {
  assert.deepEqual(resolveSeatClasses(JSON.stringify({ ranged: [" Mage", "warlock", "MAGE ", "hunter"] }), undefined).classes.ranged, ["mage", "warlock", "hunter"]);
  assert.deepEqual(parseClassOption("Warrior, paladin ,DRUID,warrior"), ["warrior", "paladin", "druid"]);
  assert.equal(parseClassOption(""), null);
  assert.equal(parseClassOption("warrior,,druid"), null, "an empty item is refused");
  assert.equal(parseClassOption("warrior, monk"), null, "an unknown class is refused");
  assert.deepEqual(parseClassOption("warrior,paladin,hunter,rogue,priest,shaman,mage,warlock,druid")?.length, 9, "all nine classes are accepted");
});

test("saving replaces one role at a time, keeps the other roles, survives a bad row, and persists across a deploy's migrations", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'GM', 'gm', '[]', '2026-01-01T00:00:00Z'), ('off', 'Officer', 'officer', '[]', '2026-01-01T00:00:00Z'), ('ex', 'Gone', 'officer', '[]', '2026-01-01T00:00:00Z'), ('r', 'Raider', 'raider', '[]', '2026-01-01T00:00:00Z')").run();
    database.prepare("UPDATE members SET left_at = '2026-02-01T00:00:00Z' WHERE id = 'ex'").run();

    assert.equal(await run(d1, isServingOfficer("gm")), true);
    assert.equal(await run(d1, isServingOfficer("off")), true);
    assert.equal(await run(d1, isServingOfficer("ex")), false, "a departed officer may not change the classes");
    assert.equal(await run(d1, isServingOfficer("r")), false);

    await Promise.all([
      run(d1, Effect.flatMap(SeatsStore, store => store.saveSeatClasses({ role: "tank", classes: ["paladin"], actorId: "gm", now: "2026-10-04T10:00:00Z" }))),
      run(d1, Effect.flatMap(SeatsStore, store => store.saveSeatClasses({ role: "healer", classes: ["druid", "priest"], actorId: "off", now: "2026-10-04T10:00:01Z" }))),
    ]);
    assert.deepEqual((await run(d1, Effect.flatMap(SeatsStore, store => store.readSeatClasses(PROD)))).classes, { tank: ["paladin"], healer: ["druid", "priest"], melee: ["rogue"], ranged: ["mage"] });

    await run(d1, Effect.flatMap(SeatsStore, store => store.saveSeatClasses({ role: "tank", classes: ["warrior", "druid"], actorId: "gm", now: "2026-10-04T10:01:00Z" })));
    const row = database.prepare("SELECT value, updated_by, updated_at FROM settings WHERE key = 'seat_classes'").get();

    assert.deepEqual(JSON.parse(String(row?.["value"])), { tank: ["warrior", "druid"], healer: ["druid", "priest"] });
    assert.equal(row?.["updated_by"], "gm");
    assert.equal(row?.["updated_at"], "2026-10-04T10:01:00Z");

    database.prepare("UPDATE settings SET value = '{broken' WHERE key = 'seat_classes'").run();
    await run(d1, Effect.flatMap(SeatsStore, store => store.saveSeatClasses({ role: "melee", classes: ["shaman"], actorId: "gm", now: "2026-10-04T10:02:00Z" })));
    assert.deepEqual(JSON.parse(String(database.prepare("SELECT value FROM settings WHERE key = 'seat_classes'").get()?.["value"])), { melee: ["shaman"] });

    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM settings").get()?.["count"], 1);
  } finally {
    database.close();
  }
});

test("preferences come from the prod var per role: trimmed notes are kept, blank, overlong and unknown entries are dropped, and anything but a JSON object gives none", () => {
  assert.deepEqual(resolveSeatPreferences(undefined), {});
  assert.deepEqual(resolveSeatPreferences(""), {});
  assert.deepEqual(resolveSeatPreferences('{"healer":" Holy Paladin ","melee":"Ret Paladin or Rogue"}'), { healer: "Holy Paladin", melee: "Ret Paladin or Rogue" });
  assert.deepEqual(resolveSeatPreferences(JSON.stringify({ healer: "", tank: "x".repeat(61), ranged: 3, support: "Bard", melee: "Rogue" })), { melee: "Rogue" });
  assert.deepEqual(resolveSeatPreferences('{"ranged":"Mage or Warlock","reserve":" Holy Paladin, Ret Paladin, Rogue, Mage or Warlock "}'), { ranged: "Mage or Warlock" }, "a note for a row that no longer exists is dropped");
  assert.deepEqual(resolveSeatPreferences("not json"), {});
  assert.deepEqual(resolveSeatPreferences("[1]"), {});
});
