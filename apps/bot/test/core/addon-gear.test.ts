import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AddonJson } from "../../src/stores/addon-wire.ts";
import { CharacterGearStore } from "../../src/stores/character-gear-store.ts";
import { run } from "../run-effect.ts";
import { interceptDatabase, openFixture, UPLOAD, type DatabaseHooks } from "./addon-fixture.ts";

const NOW = Date.parse(UPLOAD) / 1000;

const HELM = { slot: 1, item_id: 100, item_name: "Helm of Light", quality: 4, enchant_id: 0, enchant_name: null, can_enchant: true, missing_enchant: true };

const NECK = { slot: 2, item_id: 101, item_name: "Amulet", quality: 3, enchant_id: 0, enchant_name: null, can_enchant: false, missing_enchant: false };

const CHEST = { slot: 5, item_id: 102, item_name: "Chestplate", quality: 4, enchant_id: 1891, enchant_name: "Greater Stats +4", can_enchant: true, missing_enchant: false };

const slotRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ slot: Schema.Int })));

function observation(character: string, rows: AddonJson[] = [HELM, NECK, CHEST], scannedAt = NOW) {
  return { character, scanned_at: scannedAt, rows };
}

async function openMemberFixture(hooks: DatabaseHooks = {}) {
  const f = await openFixture({ db: d1 => interceptDatabase(d1, hooks) });
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);

  assert.ok(key);

  const apply = (observations: readonly unknown[], now = NOW) => run(f.d1, Effect.flatMap(CharacterGearStore, store => store.applyMember(key, observations, now, UPLOAD)));
  const read = (id: number) => run(f.d1, Effect.flatMap(CharacterGearStore, store => store.read(id)));

  const revoke = () => { f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(key.keyHash); };

  const stored = (id = 1) => f.database.prepare("SELECT scanned_at, items FROM character_gear WHERE character_id = ?").get(id);
  const slots = (id = 1) => slotRows(JSON.parse(String(stored(id)?.["items"]))).map(row => row.slot);

  const reasons = async (observations: readonly unknown[], now = NOW) => (await apply(observations, now))?.map(result => result.status === "rejected" ? result.reason : result.status);

  return { f, apply, read, revoke, stored, slots, reasons };
}

test("the store keeps the newest complete scan of each character and writes nothing else", async t => {
  const { f, reasons, read, stored, slots } = await openMemberFixture();

  t.after(() => f.database.close());
  const snapshot = () => JSON.stringify(f.database.prepare("SELECT * FROM characters ORDER BY id").all());
  const before = snapshot();
  const keep = (character: string, rows?: AddonJson[], scannedAt = NOW) => reasons([observation(character, rows, scannedAt)], Math.max(NOW, scannedAt));

  assert.deepEqual(await keep("Alder Stone"), ["applied"]);
  assert.deepEqual(await keep("Alder Stone"), ["duplicate"]);
  assert.deepEqual(await keep("Alder", [HELM], NOW - 10), ["superseded"], "an older scan never replaces the newer one");
  assert.deepEqual(await keep("Alder", [HELM]), ["superseded"], "the same time with other content keeps the first");
  assert.deepEqual(slots(), [1, 2, 5]);
  assert.deepEqual(await keep("Alder", [NECK], NOW + 120), ["applied"], "an item that was taken off is gone from the scan");
  assert.deepEqual([stored()?.["scanned_at"], slots()], [NOW + 120, [2]]);
  assert.deepEqual(await keep("Alder", [], NOW + 180), ["applied"], "a character with nothing worn is a complete scan");
  assert.deepEqual(slots(), []);
  assert.deepEqual(await keep("Ash Grove", [CHEST]), ["applied"], "an alt is kept too");
  assert.equal(snapshot(), before, "no character changed");
  assert.equal((await read(9))?.items[0]?.enchant_name, "Greater Stats +4");
  assert.equal(await read(2), null, "no scan");
  f.database.prepare(`UPDATE character_gear SET items = '[{"slot":7}]' WHERE character_id = 9`).run();
  assert.equal(await read(9), null, "a row that cannot be read is no scan");
});

test("a scan that is not whole, or that breaks a rule, is refused and keeps nothing", async t => {
  const { f, apply, stored } = await openMemberFixture();

  t.after(() => f.database.close());
  const { enchant_name: _name, ...noName } = CHEST;
  const { can_enchant: _can, ...noCan } = HELM;

  assert.deepEqual(await apply([observation("Alder")]), [{ index: 0, status: "applied" }]);

  const refused = await apply([
    observation("Alder", [HELM, noName], NOW + 60),
    observation("Alder", [noCan], NOW + 60),
    observation("Alder", [{ ...HELM, extra: 1 }], NOW + 60),
    observation("Alder", [{ ...HELM, slot: 19 }], NOW + 60),
    observation("Alder", [NECK, HELM], NOW + 60),
    observation("Alder", [HELM, HELM], NOW + 60),
    observation("Alder", [{ ...HELM, quality: 8 }], NOW + 60),
    observation("Alder", [{ ...HELM, item_id: 0 }], NOW + 60),
    observation("Alder", [{ ...HELM, item_name: "" }], NOW + 60),
    observation("Alder", [{ ...HELM, item_name: "Bad|cffff0000" }], NOW + 60),
    observation("Alder", [{ ...HELM, item_name: "x".repeat(121) }], NOW + 60),
    observation("Alder", [{ ...HELM, missing_enchant: false }], NOW + 60),
    observation("Alder", [{ ...NECK, missing_enchant: true }], NOW + 60),
    observation("Alder", [{ ...CHEST, missing_enchant: true }], NOW + 60),
    observation("Alder", [{ ...HELM, enchant_name: "A name without an id" }], NOW + 60),
    observation("Alder", Array.from({ length: 19 }, (_, index) => ({ ...NECK, slot: index + 1 })), NOW + 60),
    { character: "Alder", scanned_at: NOW + 60 },
    { character: "Alder", scanned_at: 12, rows: [] },
    { character: "", scanned_at: NOW + 60, rows: [] },
    "not an object",
  ]);

  assert.ok(refused?.every(result => result.status === "rejected" && result.reason === "invalid_content"), JSON.stringify(refused));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM character_gear"), 1);
  assert.equal(stored()?.["scanned_at"], NOW, "the saved scan stays");
});

test("a character of another member, an unknown name and an archived character are refused, and a member who left has no access", async t => {
  const { f, apply, reasons } = await openMemberFixture();

  t.after(() => f.database.close());
  assert.deepEqual(await reasons([observation("Birch Vale"), observation("Nobody Here"), observation("Alder")]), ["not_owned", "unregistered", "applied"]);
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(UPLOAD);
  assert.deepEqual(await reasons([observation("Ash Grove")]), ["unregistered"], "an archived character is not active");
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal(await apply([observation("Alder", [NECK], NOW + 600)], NOW + 700), null);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM character_gear"), 1);
});

test("a scan stamped ahead is stored at the server time, so a change after the clock is fixed still wins", async t => {
  const { f, apply, stored, slots } = await openMemberFixture();

  t.after(() => f.database.close());
  const applied = [{ index: 0, status: "applied" }];

  assert.deepEqual(await apply([observation("Alder", [HELM], NOW + 290)]), applied);
  assert.equal(stored()?.["scanned_at"], NOW, "the stored time is the server time, not the clock of the PC");
  assert.deepEqual(await apply([observation("Alder", [NECK], NOW + 1100)], NOW + 100), applied, "a PC far ahead is not refused");
  assert.equal(stored()?.["scanned_at"], NOW + 100);
  assert.deepEqual(await apply([observation("Alder", [CHEST], NOW + 200)], NOW + 200), applied, "the clock is fixed and the new gear wins");
  assert.deepEqual(slots(), [5]);
  assert.deepEqual(await apply([observation("Alder", [HELM], NOW + 150)], NOW + 210), [{ index: 0, status: "superseded" }], "a stale scan from another PC still loses");
});

test("the equip location of a worn item is kept, and a bad one is refused", async t => {
  const { f, apply, read } = await openMemberFixture();

  t.after(() => f.database.close());
  const shield = { ...HELM, slot: 17, item_id: 200, item_name: "Tower Shield", equip_loc: "INVTYPE_SHIELD" };

  assert.deepEqual(await apply([observation("Alder", [shield])]), [{ index: 0, status: "applied" }]);
  assert.equal((await read(1))?.items[0]?.equip_loc, "INVTYPE_SHIELD");
  assert.deepEqual(await apply([observation("Alder", [HELM], NOW + 1)], NOW + 1), [{ index: 0, status: "applied" }], "an item with no equip location");
  assert.equal((await read(1))?.items[0]?.equip_loc, undefined);

  for (const bad of ["shield", "INVTYPE_", "INVTYPE_shield", `INVTYPE_${"X".repeat(40)}`, "", 5, null]) {
    assert.deepEqual(await apply([observation("Alder", [{ ...shield, equip_loc: bad }], NOW + 9)], NOW + 9), [{ index: 0, status: "rejected", reason: "invalid_content" }], String(bad));
  }
});

test("a scan that another request wrote between the read and the write is a duplicate, and a newer one wins", async t => {
  const hooks: DatabaseHooks = {};
  const { f, apply, stored } = await openMemberFixture(hooks);

  t.after(() => f.database.close());

  const raceWith = (at: number, items: readonly AddonJson[]) => {
    let raced = false;

    hooks.beforeRun = query => {
      if (!raced && query.startsWith("INSERT INTO character_gear")) {
        raced = true;
        f.database.prepare("INSERT INTO character_gear (character_id, scanned_at, items, received_at) VALUES (1, ?, ?, ?)").run(at, JSON.stringify(items), UPLOAD);
      }
    };
  };

  raceWith(NOW, [HELM, NECK, CHEST]);
  assert.deepEqual(await apply([observation("Alder Stone")]), [{ index: 0, status: "duplicate" }]);
  f.database.prepare("DELETE FROM character_gear").run();
  raceWith(NOW + 10, [NECK]);
  assert.deepEqual(await apply([observation("Alder Stone")]), [{ index: 0, status: "superseded" }], "a newer scan that arrived first stays");
  assert.equal(stored()?.["scanned_at"], NOW + 10);
});

test("a key that is revoked between the check and the write writes nothing", async t => {
  const hooks: DatabaseHooks = {};
  const { f, apply, revoke } = await openMemberFixture(hooks);

  t.after(() => f.database.close());
  hooks.beforeRun = query => { if (query.startsWith("INSERT INTO character_gear")) revoke(); };

  assert.equal(await apply([observation("Alder Stone")]), null, "the request is refused as unauthorized");
  assert.equal(await apply([observation("Alder Stone")]), null, "a key that is gone before the request writes nothing either");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM character_gear"), 0);
});
