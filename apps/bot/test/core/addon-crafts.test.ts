import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { applyMemberCrafts, craftState, readRecipeReagents, searchGuildCrafts } from "../../src/domain/addon-crafts.ts";
import { MAX_GUILD_CRAFT_LIMIT } from "../../src/stores/craft-store.ts";
import {
  canonicalCraftContent,
  type CraftContent,
  craftHash,
  craftProfessionCode,
  craftProfessionCodes,
  craftRecipeKey,
  MAX_CRAFT_EVENT_BYTES,
  MAX_CRAFT_JSON_BYTES,
  parseCraftEvent,
  parseCraftOperation,
} from "../../src/stores/craft-format.ts";
import { run } from "../run-effect.ts";
import { syncAddonCrafts } from "../../src/domain/addon-sync.ts";
import { craftEvent, INSTALL_ONE, interceptDatabase, memberCraftOperation, NAMES, openFixture, RAID_START, seedCraftBooks, UPLOAD, type DatabaseHooks } from "./addon-fixture.ts";

const SCANNED = RAID_START + 1200;

const NOW = Date.parse(UPLOAD) / 1000;

const DAY = 86_400;

const enchant: CraftContent = { op: "book", profession: "enchanting", recipes: [
  { recipe_name: "Enchant Bracer", recipe_id: 200 },
  { recipe_name: "Éclair", item_name: "Étoffe", item_id: 42, category: "Étoffes" },
  { recipe_name: "Old Bag", recipe_id: 19, item_name: "Bag", item_id: 42 },
] };

const rank: CraftContent = { op: "rank", profession: "enchanting", skill: 225, max_skill: 300 };

const empty: CraftContent = { op: "book", profession: "enchanting", recipes: [] };

const remove: CraftContent = { op: "remove", profession: "enchanting" };

const vectors: readonly (readonly [CraftContent, string, string])[] = [
  [{ op: "rank", profession: "mining", skill: 225, max_skill: 300 }, "4:rank6:mining3:2253:300", "1cb4ec8b"],
  [{ op: "remove", profession: "mining" }, "6:remove6:mining", "5962bba1"],
  [empty, "4:book10:enchanting", "09c40014"],
  [enchant, "4:book10:enchanting7:Old Bag3:Bag2:422:190:14:Enchant Bracer0:1:03:2000:7:Éclair7:Étoffe2:421:08:Étoffes", "5a185211"],
  [{ op: "book", profession: "tailoring", recipes: [{ recipe_name: "😀" }, { recipe_name: "\uE000x" }] },
    "4:book9:tailoring4:\uE000x0:1:01:00:4:😀0:1:01:00:", "4a558e01"],
];

test("craft hashes use UTF-8 lengths, bytewise keys, and no upload details", () => {
  for (const [content, canonical, hash] of vectors) {
    assert.equal(canonicalCraftContent(content), canonical);
    assert.equal(craftHash(content), hash);
  }

  assert.equal(craftHash({ ...enchant, recipes: [...enchant.recipes].reverse() }), "5a185211");
  assert.equal(craftRecipeKey({ recipe_name: "Éclair", item_id: 42, category: "Étoffes" }), "7:Éclair2:428:Étoffes");
  assert.equal(craftRecipeKey({ recipe_name: "Enchant Bracer", recipe_id: 200 }), "200");
  assert.equal(craftProfessionCodes.length, 12);
  assert.equal(craftProfessionCode("First Aid"), "first_aid");
  assert.equal(craftProfessionCode("Smelting"), "mining");
  assert.equal(craftProfessionCode("Kräuterkunde"), "herbalism");
  assert.equal(craftProfessionCode(393), "skinning");
  assert.equal(craftProfessionCode("Beast Training"), null);
});

test("craft validation enforces the UTF-8 fields, keys, times and hash", () => {
  const text = "é".repeat(60);
  const category = "é".repeat(32);
  const character = "é".repeat(24);
  const recipe = { recipe_name: text, item_name: text, category, item_id: 2_147_483_647, recipe_id: 2_147_483_647 };
  const book = { op: "book", profession: "enchanting", recipes: [recipe] } satisfies CraftContent;
  const event = craftEvent(1, character, NOW + 300, book);

  assert.equal(parseCraftEvent({ ...event, character: " " + character + " " }, NOW).ok, true);
  assert.equal(parseCraftEvent(craftEvent(1, character, NOW - 30 * DAY, book), NOW).ok, true);
  assert.deepEqual(parseCraftEvent({ ...event, scanned_at: NOW + 301 }, NOW), { ok: false, reason: "future_scan" });
  assert.deepEqual(parseCraftEvent({ ...event, scanned_at: NOW - 30 * DAY - 1 }, NOW), { ok: false, reason: "expired_scan" });
  assert.deepEqual(parseCraftEvent({ ...event, hash: "deadbeef" }, NOW), { ok: false, reason: "hash_mismatch" });
  assert.deepEqual(parseCraftEvent(craftEvent(1, character, NOW, { ...book, recipes: [recipe, { ...recipe, recipe_name: "Other" }] }), NOW),
    { ok: false, reason: "duplicate_recipe" });

  for (const raw of [
    { ...event, character: character + "a" }, { ...event, seq: 0 }, { ...event, at: 999_999_999 },
    { ...event, profession: "alchemy".repeat(5) }, { ...event, profession: "unknown" }, { ...event, extra: true },
    { ...craftEvent(2, character, NOW, rank), recipes: [] },
    { ...craftEvent(3, character, NOW, { ...rank, skill: 301 }) },
    { ...event, recipes: [{ ...recipe, recipe_name: text + "a" }] },
    { ...event, recipes: [{ ...recipe, item_name: text + "a" }] },
    { ...event, recipes: [{ ...recipe, category: category + "a" }] },
    { ...event, recipes: [{ ...recipe, note: "extra" }] },
    { ...event, recipes: [{ ...recipe, item_id: 0 }] },
    { ...event, recipes: [{ ...recipe, recipe_id: 2_147_483_648 }] },
    { ...event, recipes: [{ ...recipe, category: "|Hitem:12|hExample|h" }] },
    { ...event, recipes: [{ ...recipe, recipe_name: "|cfffff000Name|r" }] },
    { ...event, recipes: [{ ...recipe, item_name: "|TPath:0|t" }] },
    { ...event, recipes: [{ ...recipe, category: "\nExample" }] },
    craftEvent(1, character, NOW, { ...book, recipes: Array.from({ length: 1025 }, (_, i) => ({ recipe_name: String(i) })) }),
  ]) assert.deepEqual(parseCraftEvent(raw, NOW), { ok: false, reason: "invalid_content" });
});

test("the 96 KiB limit counts the actual serialized envelope and escaped fields", () => {
  const recipes = Array.from({ length: 500 }, (_, i) => ({
    recipe_name: "é".repeat(56) + String(i).padStart(8, "0"), recipe_id: i + 1, item_name: '"<',
  }));

  const makeBook = () => craftEvent(1, NAMES.m1, SCANNED, { op: "book", profession: "tailoring", recipes });
  const wireBytes = () => Buffer.byteLength(JSON.stringify(makeBook()).replaceAll("<", "\\u003c"));
  let remaining = MAX_CRAFT_EVENT_BYTES - wireBytes();

  assert.ok(remaining > 0);

  for (const recipe of recipes) {
    const fill = Math.min(remaining, 118);

    recipe.item_name += "x".repeat(fill);
    remaining -= fill;
  }

  assert.equal(remaining, 0);
  assert.equal(wireBytes(), MAX_CRAFT_EVENT_BYTES);
  assert.equal(parseCraftEvent(makeBook(), NOW).ok, true);
  const last = recipes.at(-1);

  assert.ok(last !== undefined);
  last.item_name += "x";
  assert.deepEqual(parseCraftEvent(makeBook(), NOW), { ok: false, reason: "too_large" });

  const memberBook = () => memberCraftOperation(NAMES.m1, SCANNED, { op: "book", profession: "tailoring", recipes });
  const room = MAX_CRAFT_EVENT_BYTES - Buffer.byteLength(JSON.stringify(memberBook()).replaceAll("<", "\\u003c"));

  assert.ok(room > 0);
  last.item_name += "x".repeat(room);
  assert.equal(parseCraftOperation(memberBook(), NOW).ok, true);
  last.item_name += "x";
  assert.deepEqual(parseCraftOperation(memberBook(), NOW), { ok: false, reason: "too_large" });
});

test("member operations share validation and reject officer fields", () => {
  const make = (content: CraftContent, at = NOW, name: string = NAMES.m1) => memberCraftOperation(name, at, content);
  const scan = make(enchant);

  for (const operation of [make(rank, NOW + 300), make(enchant, NOW - 30 * DAY), make(empty), make(remove)]) {
    assert.equal(parseCraftOperation(operation, NOW).ok, true);
  }

  for (const extra of [{ seq: 1 }, { kind: "crafts" }, { at: NOW }, { more: true }, { ["__proto__"]: "unknown" }]) {
    assert.deepEqual(parseCraftOperation({ ...scan, ...extra }, NOW), { ok: false, reason: "invalid_content" });
  }

  assert.deepEqual(parseCraftOperation(make(rank, NOW + 301), NOW), { ok: false, reason: "future_scan" });
  assert.deepEqual(parseCraftOperation(make(remove, NOW - 30 * DAY - 1), NOW), { ok: false, reason: "expired_scan" });
  assert.deepEqual(parseCraftOperation({ ...scan, hash: "00000000" }, NOW), { ok: false, reason: "hash_mismatch" });
  assert.deepEqual(parseCraftOperation(make(rank, NOW, "é".repeat(25)), NOW), { ok: false, reason: "invalid_content" });
  assert.deepEqual(parseCraftOperation(make({ ...rank, skill: 301 }), NOW), { ok: false, reason: "invalid_content" });
  assert.deepEqual(parseCraftOperation(make({ ...enchant, recipes: [{ recipe_name: "|Hitem:12|hLink|h" }] }), NOW),
    { ok: false, reason: "invalid_content" });

  const recipes = Array.from({ length: 1024 }, (_, index) => ({ recipe_name: "Recipe " + index, recipe_id: index + 1 }));

  assert.equal(parseCraftOperation(make({ ...enchant, recipes }), NOW).ok, true);
  assert.deepEqual(parseCraftOperation(make({ ...enchant, recipes: [...recipes, { recipe_name: "Extra" }] }), NOW),
    { ok: false, reason: "invalid_content" });
  assert.deepEqual(parseCraftOperation(make({ ...enchant, recipes: [{ recipe_name: "First", recipe_id: 1 }, { recipe_name: "Second", recipe_id: 1 }] }), NOW),
    { ok: false, reason: "duplicate_recipe" });
});

test("member and officer writes use the same book, conflicts and removal cutoff", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);
  const officer = await f.device("officer");
  const oldBook = { ...enchant, recipes: [{ recipe_name: "Old Book" }] };
  const newBook = { ...enchant, recipes: [{ recipe_name: "New Book" }] };

  assert.ok(key);
  const write = (...operations: ReturnType<typeof memberCraftOperation>[]) => run(f.d1, syncAddonCrafts(undefined, key, { operations }, UPLOAD));
  const readBook = () => f.rows("SELECT recipe_name FROM addon_learned_recipes");

  assert.deepEqual((await write(memberCraftOperation(NAMES.m1, SCANNED, oldBook)))?.results, [{ index: 0, status: "applied" }]);
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 0);
  await f.data.storeEvents(officer, INSTALL_ONE, [
    craftEvent(1, NAMES.m1, SCANNED - 1, newBook), craftEvent(2, NAMES.m1, SCANNED, newBook),
  ], UPLOAD);
  assert.deepEqual(readBook(), [{ recipe_name: "Old Book" }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%observation_conflict%'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE json_type(payload, '$.recipes') IS NOT NULL"), 0);
  await f.data.storeEvents(officer, INSTALL_ONE, [craftEvent(3, NAMES.m1, SCANNED + 1, newBook)], UPLOAD);
  assert.deepEqual(readBook(), [{ recipe_name: "New Book" }]);

  const withdrawn = await write(
    memberCraftOperation(NAMES.m1, SCANNED, oldBook),
    memberCraftOperation(NAMES.m1, SCANNED + 1, newBook),
    memberCraftOperation(NAMES.m1, SCANNED + 1, oldBook),
    memberCraftOperation(NAMES.m1, SCANNED + 2, rank),
    memberCraftOperation(NAMES.m1, SCANNED + 1, remove),
    memberCraftOperation(NAMES.m1, SCANNED + 1, remove),
    memberCraftOperation(NAMES.m1, SCANNED + 1, newBook),
  );

  assert.deepEqual(withdrawn?.results, [
    { index: 0, status: "superseded" }, { index: 1, status: "duplicate" },
    { index: 2, status: "rejected", reason: "observation_conflict" }, { index: 3, status: "applied" },
    { index: 4, status: "applied" }, { index: 5, status: "duplicate" }, { index: 6, status: "superseded" },
  ]);
  assert.ok(withdrawn?.changed);
  assert.deepEqual(withdrawn.crafts.rows.map(row => [row[2], row[4], row[8], row[9]]), [[225, SCANNED + 2, SCANNED + 1, "-"]]);
  assert.deepEqual(readBook(), []);

  const replacement = await write(memberCraftOperation(NAMES.m1, SCANNED + 2, newBook), memberCraftOperation(NAMES.m1, SCANNED + 3, empty));

  assert.ok(replacement?.changed);
  assert.deepEqual(replacement.results, [{ index: 0, status: "applied" }, { index: 1, status: "applied" }]);
  assert.deepEqual(replacement.crafts.rows.map(row => [row[6], row[9]]), [[SCANNED + 3, ""]]);
  assert.deepEqual(readBook(), []);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 3);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements"), 0);
});

test("only unique active names project, including members outside the raid ranks", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const add = f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'mage', 'frost', 'ranged', 0)");

  add.run(100, "plain", "aLDER", "STONE");
  add.run(101, "plain", "Birch", "Grove");
  add.run(102, "plain", "Plain", "Crafter");
  const device = await f.device("officer");
  const store = (...events: Parameters<typeof f.data.storeEvents>[2]) => f.data.storeEvents(device, INSTALL_ONE, events, UPLOAD);

  assert.equal((await store(craftEvent(1, NAMES.m1, SCANNED, enchant), craftEvent(2, "Birch", SCANNED, enchant),
    craftEvent(3, "Unregistered Scout", SCANNED, enchant), craftEvent(4, " Plain ", SCANNED, enchant))).stored, 4);
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 4);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), [{ character_id: 102 }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%unresolved_character%'"), 3);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%Enchant Bracer%'"), 0);
  add.run(103, "m3", "Unregistered", "Scout");
  assert.equal((await store(craftEvent(3, "Unregistered Scout", SCANNED, enchant))).stored, 0);
  assert.deepEqual((await f.data.state(device.id, UPLOAD)).crafts?.rows.map(row => row[0]), ["Plain Crafter"]);

  const search = (searchQuery: { readonly requester: string; readonly query: string; readonly limit: number; readonly now: number }) => run(f.d1, searchGuildCrafts(searchQuery));
  const query = { requester: "m2", query: "Enchant Bracer", limit: 25, now: NOW };
  const initial = await search(query);

  assert.equal(initial.status, "ok");
  assert.equal(initial.matches.length, 1);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);
  const afterLeave = await search(query);

  assert.equal(afterLeave.status, "ok");
  assert.equal(afterLeave.matches.length, 0);
  assert.equal((await f.data.state(device.id, UPLOAD)).crafts, undefined);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'plain'").run();
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 102").run(UPLOAD);
  const afterArchive = await search(query);

  assert.equal(afterArchive.status, "ok");
  assert.equal(afterArchive.matches.length, 0);
  assert.equal((await f.data.state(device.id, UPLOAD)).crafts, undefined);
  assert.equal((await store(craftEvent(5, "Plain Crafter", SCANNED + 1, enchant))).stored, 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_character_crafts WHERE recipes_scanned_at > " + SCANNED), 0);
});

test("rank and book ages are independent, and an empty book replaces everything", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const device = await f.device("officer");
  const store = (...events: Parameters<typeof f.data.storeEvents>[2]) => f.data.storeEvents(device, INSTALL_ONE, events, UPLOAD);

  const searchOk = async (query: string) => {
    const result = await run(f.d1, searchGuildCrafts({ requester: "plain", query, limit: 10, now: NOW }));

    assert.equal(result.status, "ok");

    return result;
  };

  await store(craftEvent(1, NAMES.m1, SCANNED, enchant), craftEvent(2, NAMES.m1, NOW - 8 * DAY, rank));
  const itemless = (await searchOk("recipe:200")).matches[0];

  assert.equal(itemless?.recipe_name, "Enchant Bracer");
  assert.equal(itemless?.item_id, null);
  assert.equal(itemless?.stale, false);
  assert.equal(itemless?.skill, 225);
  assert.equal((await searchOk("item:42")).matches.length, 2);
  assert.equal((await searchOk("Enchanting")).matches[0]?.stale, true);
  await store(craftEvent(3, NAMES.m1, SCANNED + 1, empty));
  assert.deepEqual(await run(f.d1, searchGuildCrafts({ requester: "plain", query: "Bracer", limit: 10, now: NOW })), { status: "ok", matches: [], hasMore: false });
  const state = (await f.data.state(device.id, UPLOAD)).crafts;

  assert.deepEqual(state?.dictionary, []);
  assert.equal(state?.rows[0]?.[6], SCANNED + 1);
  assert.equal(state?.rows[0]?.[9], "");
  const later = new Date((NOW + 23 * DAY) * 1000).toISOString();

  assert.deepEqual((await f.data.state(device.id, later)).crafts?.rows[0]?.slice(2, 7), [0, 0, 0, "", SCANNED + 1]);
  const expired = new Date((NOW + 30 * DAY + 1) * 1000).toISOString();

  assert.equal((await f.data.state(device.id, expired)).crafts, undefined);
});

test("book-only summaries use the book time when a rank is absent or expired", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const device = await f.device("officer");
  const olderBook = NOW - 8 * DAY;
  const agingRank = NOW - 29 * DAY;

  await f.data.storeEvents(device, INSTALL_ONE, [
    craftEvent(1, NAMES.m1, SCANNED, enchant),
    craftEvent(2, NAMES.m2, olderBook, enchant),
    craftEvent(3, NAMES.m2, agingRank, rank),
  ], UPLOAD);

  const beforeExpiry = await run(f.d1, searchGuildCrafts({ requester: "plain", query: NAMES.m2, limit: 10, now: NOW }));

  assert.equal(beforeExpiry.status, "ok");
  assert.equal(beforeExpiry.matches[0]?.scanned_at, agingRank);
  assert.equal(beforeExpiry.matches[0]?.skill, 225);

  const summaries = async (query: string) => {
    const result = await run(f.d1, searchGuildCrafts({ requester: "plain", query, limit: 10, now: NOW + 2 * DAY }));

    assert.equal(result.status, "ok");

    return result.matches.map(row => [row.character, row.skill, row.max_skill, row.recipe_name, row.scanned_at, row.stale]);
  };

  const current = [NAMES.m1, null, null, null, SCANNED, false];
  const stale = [NAMES.m2, null, null, null, olderBook, true];

  assert.deepEqual(await summaries(NAMES.m1), [current]);
  assert.deepEqual(await summaries(NAMES.m2), [stale]);
  assert.deepEqual(await summaries("Enchanting"), [current, stale]);
});

test("removal clears only observations at or before its cutoff and rejects expired replays", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const device = await f.device("officer");
  const store = (...events: Parameters<typeof f.data.storeEvents>[2]) => f.data.storeEvents(device, INSTALL_ONE, events, UPLOAD);
  const row = async () => (await f.data.state(device.id, UPLOAD)).crafts?.rows[0];

  await store(craftEvent(1, NAMES.m1, SCANNED - 10, rank), craftEvent(2, NAMES.m1, SCANNED + 10, enchant));
  await store(craftEvent(3, NAMES.m1, SCANNED, remove), craftEvent(4, NAMES.m1, SCANNED, rank), craftEvent(5, NAMES.m1, SCANNED + 1, empty));
  assert.deepEqual((await row())?.slice(2, 9), [0, 0, 0, "", SCANNED + 10, "5a185211", SCANNED]);
  await store(craftEvent(6, NAMES.m1, SCANNED + 10, remove), craftEvent(7, NAMES.m1, SCANNED - 1, remove));
  assert.deepEqual((await row())?.slice(2), [0, 0, 0, "", 0, "", SCANNED + 10, "-"]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 0);
  await store(craftEvent(8, NAMES.m1, NOW - 30 * DAY - 1, enchant));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE valid = 0 AND payload LIKE '%expired_scan%'"), 1);
  assert.equal((await row())?.[8], SCANNED + 10);
  const after30 = new Date((SCANNED + 10 + 30 * DAY + 1) * 1000).toISOString();

  assert.equal((await f.data.state(device.id, after30)).crafts?.rows[0]?.[8], SCANNED + 10);
});

test("sequence conflicts preserve the first receipt and a failed replacement rolls back", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const device = await f.device("officer");
  const store = (...events: Parameters<typeof f.data.storeEvents>[2]) => f.data.storeEvents(device, INSTALL_ONE, events, UPLOAD);
  const first = craftEvent(1, NAMES.m1, SCANNED, enchant);

  assert.equal((await store(first)).stored, 1);
  assert.equal((await store(first, craftEvent(1, NAMES.m1, SCANNED + 100, empty))).stored, 0);
  assert.equal((await store(craftEvent(2, NAMES.m1, SCANNED, empty))).stored, 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%observation_conflict%'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 3);

  f.database.exec(`CREATE TRIGGER reject_replacement BEFORE INSERT ON addon_learned_recipes
    WHEN NEW.recipe_name = 'Blocked' BEGIN SELECT RAISE(ABORT, 'test replacement failed'); END`);
  const replacement = craftEvent(3, NAMES.m1, SCANNED + 1, { ...empty, recipes: [{ recipe_name: "Blocked" }] });

  await assert.rejects(store(replacement), /test replacement failed/u);
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 2);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 3);
  assert.equal((await f.data.state(device.id, UPLOAD)).crafts?.rows[0]?.[6], SCANNED);
  f.database.exec("DROP TRIGGER reject_replacement");
  assert.equal((await store(replacement)).stored, 1);
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 3);
  assert.deepEqual(f.rows("SELECT recipe_name FROM addon_learned_recipes"), [{ recipe_name: "Blocked" }]);
});

test("migration 108 enforces paired ranks and cascades through both craft tables", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  assert.throws(() => f.database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, updated_at) VALUES (9, 'tailoring', 1, ?)").run(UPLOAD), /CHECK constraint failed/u);
  assert.throws(() => f.database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name) VALUES (9, 'tailoring', '1', 'Bag')").run(), /FOREIGN KEY constraint failed/u);
  const device = await f.device("officer");

  await f.data.storeEvents(device, INSTALL_ONE, [craftEvent(1, "Ash", SCANNED, enchant)], UPLOAD);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 3);
  assert.throws(() => f.database.prepare("UPDATE addon_learned_recipes SET recipe_id = 0").run(), /CHECK constraint failed/u);
  f.database.prepare("DELETE FROM characters WHERE id = 9").run();
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_character_crafts"), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 0);
});

test("25,000 recipe memberships share a dictionary and use one-based base-36 references", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  seedCraftBooks(f, 50, 500, true);
  const crafts = await run(f.d1, craftState(NOW, MAX_CRAFT_JSON_BYTES + 10));

  assert.ok(crafts !== undefined);
  assert.equal(crafts.complete, true);
  assert.equal(crafts.rows.length, 50);
  assert.equal(crafts.dictionary.length, 500);
  assert.equal(Buffer.byteLength(JSON.stringify(crafts)) <= MAX_CRAFT_JSON_BYTES, true);
  const refs = crafts.rows[0]?.[9].split(",");

  assert.equal(refs?.[0], "1");
  assert.equal(refs?.[34], "z");
  assert.equal(refs?.[35], "10");
  assert.ok(crafts.rows.every(row => row[9].split(",").length === 500));
  assert.ok(crafts.rows.every(row => row[9] === crafts.rows[0]?.[9]));
  assert.equal(crafts.dictionary[35]?.[3], 100_035);
});

test("short dictionary entries reach the rendered Lua cap before the JSON cap", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  seedCraftBooks(f, 64, 200, false);
  f.database.exec("UPDATE addon_learned_recipes SET recipe_name = recipe_key, item_name = NULL, item_id = NULL, recipe_id = NULL, category = NULL");
  const crafts = await run(f.d1, craftState(NOW, MAX_CRAFT_JSON_BYTES + 10));

  assert.ok(crafts !== undefined);
  assert.equal(crafts.complete, false);
  assert.equal(crafts.dictionary.length, 6000);
  assert.ok(Buffer.byteLength(JSON.stringify(crafts)) < MAX_CRAFT_JSON_BYTES);
  assert.ok(crafts.rows.slice(0, 30).every(row => row[9].split(",").length === 200));
  assert.ok(crafts.rows.slice(30).every(row => row[9] === "-"));
});

const flaskReagents = [{ item_id: 8846, name: "Gromsblood", count: 30 }, { item_id: 13423, name: "Stonescale Oil", count: 10 }, { name: "Black Lotus", count: 1 }, { name: "Crystal Vial", count: 1 }];

const flaskBook: CraftContent = { op: "book", profession: "alchemy", recipes: [{ recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635, reagents: flaskReagents }] };

test("recipe reagents are optional, checked, and not part of the hash", () => {
  const plain: CraftContent = { op: "book", profession: "alchemy", recipes: [{ recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635 }] };

  assert.equal(craftHash(flaskBook), craftHash(plain), "old scans without reagents keep their hash");
  assert.equal(parseCraftOperation(memberCraftOperation(NAMES.m1, NOW, flaskBook), NOW).ok, true);
  assert.equal(parseCraftOperation(memberCraftOperation(NAMES.m1, NOW, plain), NOW).ok, true, "an old uploader without the field still works");

  type WireReagent = { readonly name: string; readonly count: number; readonly icon?: number };

  const bad = (reagents: readonly WireReagent[]) => parseCraftOperation({ ...memberCraftOperation(NAMES.m1, NOW, plain), recipes: [{ recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635, reagents: [...reagents] }] }, NOW);

  for (const reagents of [[], [{ name: "Gromsblood", count: 101 }], [{ name: "Gromsblood", count: 0 }], [{ name: "|Hitem:1|hX|h", count: 1 }], [{ name: "Gromsblood", count: 1, icon: 1 }], Array.from({ length: 13 }, (_, index) => ({ name: `R${index}`, count: 1 }))]) {
    assert.deepEqual(bad(reagents), { ok: false, reason: "invalid_content" }, JSON.stringify(reagents).slice(0, 60));
  }
});

test("a verified member book keeps its reagents once per recipe ID, newest scan first", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);

  assert.ok(key);
  assert.deepEqual((await run(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation(NAMES.m1, SCANNED, flaskBook)] }, UPLOAD)))?.results, [{ index: 0, status: "applied" }]);
  const saved = await run(f.d1, readRecipeReagents("flask of the titans"));

  assert.deepEqual(saved?.reagents, flaskReagents);
  assert.equal(saved?.recipeId, 17635);
  assert.equal(saved?.observedAt, SCANNED);

  const older: CraftContent = { op: "book", profession: "alchemy", recipes: [{ recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635, reagents: [{ name: "Gromsblood", count: 1 }] }] };
  await run(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation(NAMES.m1, SCANNED - 10, older)] }, UPLOAD));
  assert.equal((await run(f.d1, readRecipeReagents("Flask of the Titans")))?.reagents[0]?.count, 30);
  const notOwned = await run(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation(NAMES.m2, SCANNED + 5, older)] }, UPLOAD));
  assert.equal(notOwned?.results[0]?.status, "rejected");
  assert.equal((await run(f.d1, readRecipeReagents("Flask of the Titans")))?.reagents[0]?.count, 30);
  assert.equal(await run(f.d1, readRecipeReagents("Major Healing Potion")), null);
});

for (const reason of ["revoked", "left"] as const) {
  test(`member craft sync blocks reagent insert and overwrite when access ends (${reason}) before save`, async t => {
    const hooks: DatabaseHooks = {};
    const f = await openFixture({ db: d1 => interceptDatabase(d1, hooks) });

    t.after(() => f.database.close());
    const firstKey = await f.authenticateUpdateKey((await f.memberInstall("m1", "First PC")).update_key, UPLOAD);
    const otherKey = await f.authenticateUpdateKey((await f.memberInstall("m1", "Second PC")).update_key, UPLOAD);
    const peerKey = await f.authenticateUpdateKey((await f.memberInstall("m2", "Peer PC")).update_key, UPLOAD);

    assert.ok(firstKey && otherKey && peerKey);
    const priorReagents = [{ item_id: 8846, name: "Gromsblood", count: 30 }];
    const priorBook: CraftContent = { op: "book", profession: "alchemy", recipes: [{ recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635, reagents: priorReagents }] };

    assert.deepEqual((await run(f.d1, syncAddonCrafts(undefined, peerKey, { operations: [memberCraftOperation(NAMES.m2, SCANNED - 10, priorBook)] }, UPLOAD)))?.results, [{ index: 0, status: "applied" }]);

    const updatedReagents = [{ item_id: 8846, name: "Gromsblood", count: 1 }];
    const newReagents = [{ item_id: 13463, name: "Dreamfoil", count: 30 }];

    const book: CraftContent = {
      op: "book",
      profession: "alchemy",
      recipes: [
        { recipe_name: "Flask of the Titans", item_name: "Flask of the Titans", recipe_id: 17635, reagents: updatedReagents },
        { recipe_name: "Flask of Supreme Power", item_name: "Flask of Supreme Power", recipe_id: 17636, reagents: newReagents },
      ],
    };

    const operation = memberCraftOperation(NAMES.m1, SCANNED, book);
    let intercepted = false;
    let restoredOnSeen = false;

    hooks.beforeBatch = queries => {
      if (!intercepted && queries.some(query => query.includes("INSERT INTO addon_recipe_reagents"))) {
        intercepted = true;

        if (reason === "revoked") {
          f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(firstKey.keyHash);
        } else {
          f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
        }
      }
    };

    hooks.onPrepare = query => {
      if (reason === "left" && intercepted && !restoredOnSeen && query.includes("addon_seen_characters")) {
        restoredOnSeen = true;
        f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
      }
    };

    assert.equal(await run(f.d1, syncAddonCrafts(undefined, firstKey, { operations: [operation] }, UPLOAD)), null, "request returns null after access loss");
    assert.equal(intercepted, true, "reagent batch ran after book commit");
    assert.equal(restoredOnSeen, false, "sync stops before roster name writes");
    assert.deepEqual(f.rows("SELECT recipes_scanned_at, updated_at FROM addon_character_crafts WHERE character_id = 1"), [{ recipes_scanned_at: SCANNED, updated_at: UPLOAD }], "earlier authorized book stays committed");
    assert.deepEqual(f.rows("SELECT recipe_name FROM addon_learned_recipes WHERE character_id = 1 ORDER BY recipe_id"), [{ recipe_name: "Flask of the Titans" }, { recipe_name: "Flask of Supreme Power" }]);
    assert.deepEqual(f.rows("SELECT recipe_id, reagents, observed_at, member_id FROM addon_recipe_reagents ORDER BY recipe_id"), [
      { recipe_id: 17635, reagents: JSON.stringify(priorReagents), observed_at: SCANNED - 10, member_id: "m2" },
    ], "prior reagent row stays intact and no new row is written");
    assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters WHERE member_id = 'm1'"), []);

    hooks.beforeBatch = undefined;
    hooks.onPrepare = undefined;

    if (reason === "left") {
      f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
    }

    const activeKey = reason === "revoked" ? otherKey : firstKey;
    const later = "2026-09-18T19:11:00.000Z";
    const control = await run(f.d1, applyMemberCrafts(activeKey, [operation], later, NOW + 60));

    assert.deepEqual(control, [{ index: 0, status: "duplicate" }]);
    assert.deepEqual(f.rows("SELECT recipes_scanned_at, updated_at FROM addon_character_crafts WHERE character_id = 1"), [{ recipes_scanned_at: SCANNED, updated_at: UPLOAD }]);
    assert.deepEqual(f.rows("SELECT recipe_id, reagents, observed_at, member_id FROM addon_recipe_reagents ORDER BY recipe_id"), [
      { recipe_id: 17635, reagents: JSON.stringify(updatedReagents), observed_at: SCANNED, member_id: "m1" },
      { recipe_id: 17636, reagents: JSON.stringify(newReagents), observed_at: SCANNED, member_id: "m1" },
    ], "active control saves both reagent rows");
  });
}

test("applyMemberCrafts stops remaining reagent writes when revoked mid-batch and skips roster names", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const key = await f.authenticateUpdateKey((await f.memberInstall("m1", "First PC")).update_key, UPLOAD);
  const otherKey = await f.authenticateUpdateKey((await f.memberInstall("m1", "Second PC")).update_key, UPLOAD);

  assert.ok(key && otherKey);

  const book: CraftContent = {
    op: "book",
    profession: "alchemy",
    recipes: [
      { recipe_name: "Flask of the Titans", recipe_id: 17635, reagents: [{ name: "Gromsblood", count: 30 }] },
      { recipe_name: "Flask of Supreme Power", recipe_id: 17636, reagents: [{ name: "Dreamfoil", count: 30 }] },
    ],
  };

  f.database.exec(`CREATE TRIGGER revoke_after_first_reagent AFTER INSERT ON addon_recipe_reagents
    WHEN NEW.recipe_id = 17635
    BEGIN DELETE FROM addon_update_keys WHERE key_hash = '${key.keyHash}'; END;`);

  assert.equal(await run(f.d1, applyMemberCrafts(key, [memberCraftOperation(NAMES.m1, SCANNED, book)], UPLOAD, NOW)), null);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents ORDER BY recipe_id"), [{ recipe_id: 17635 }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters WHERE member_id = 'm1'"), []);

  f.database.exec("DROP TRIGGER revoke_after_first_reagent");
  assert.deepEqual(await run(f.d1, applyMemberCrafts(otherKey, [memberCraftOperation(NAMES.m1, SCANNED, book)], UPLOAD, NOW)), [{ index: 0, status: "duplicate" }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents ORDER BY recipe_id"), [{ recipe_id: 17635 }, { recipe_id: 17636 }]);
});

test("reagent storage preserves retry after batch failure and guards duplicate and superseded repairs", async t => {
  const hooks: DatabaseHooks = {};
  const f = await openFixture({ db: d1 => interceptDatabase(d1, hooks) });

  t.after(() => f.database.close());
  const firstKey = await f.authenticateUpdateKey((await f.memberInstall("m1", "First PC")).update_key, UPLOAD);
  const otherKey = await f.authenticateUpdateKey((await f.memberInstall("m1", "Second PC")).update_key, UPLOAD);

  assert.ok(firstKey && otherKey);

  const bareBook: CraftContent = {
    op: "book",
    profession: "alchemy",
    recipes: [{ recipe_name: "Flask of the Titans", recipe_id: 17635 }],
  };

  assert.deepEqual(await run(f.d1, applyMemberCrafts(firstKey, [memberCraftOperation(NAMES.m1, SCANNED, bareBook)], UPLOAD, NOW)), [{ index: 0, status: "applied" }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents"), []);

  const duplicateRepair = memberCraftOperation(NAMES.m1, SCANNED, {
    op: "book",
    profession: "alchemy",
    recipes: [{ recipe_name: "Flask of the Titans", recipe_id: 17635, reagents: [{ name: "Gromsblood", count: 30 }] }],
  });

  const supersededRepair = memberCraftOperation(NAMES.m1, SCANNED - 5, {
    op: "book",
    profession: "alchemy",
    recipes: [
      { recipe_name: "Flask of the Titans", recipe_id: 17635, reagents: [{ name: "Gromsblood", count: 99 }] },
      { recipe_name: "Flask of Supreme Power", recipe_id: 17636, reagents: [{ name: "Dreamfoil", count: 30 }] },
    ],
  });

  let revoked = false;

  hooks.beforeBatch = queries => {
    if (!revoked && queries.some(query => query.includes("INSERT INTO addon_recipe_reagents"))) {
      revoked = true;
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(firstKey.keyHash);
    }
  };

  assert.equal(await run(f.d1, applyMemberCrafts(firstKey, [duplicateRepair, supersededRepair], UPLOAD, NOW)), null);
  assert.equal(revoked, true);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents"), [], "revoked duplicate and superseded repairs write nothing");

  hooks.beforeBatch = undefined;
  f.database.exec(`CREATE TRIGGER fail_reagent_write BEFORE INSERT ON addon_recipe_reagents
    BEGIN SELECT RAISE(ABORT, 'test reagent abort'); END;`);
  await assert.rejects(run(f.d1, applyMemberCrafts(otherKey, [duplicateRepair, supersededRepair], "2026-09-18T19:11:00.000Z", NOW + 60)), /test reagent abort/u);
  assert.deepEqual(f.rows("SELECT recipes_scanned_at, updated_at FROM addon_character_crafts WHERE character_id = 1"), [{ recipes_scanned_at: SCANNED, updated_at: UPLOAD }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents"), []);

  f.database.exec("DROP TRIGGER fail_reagent_write");
  assert.deepEqual(await run(f.d1, applyMemberCrafts(otherKey, [duplicateRepair, supersededRepair], "2026-09-18T19:12:00.000Z", NOW + 120)), [
    { index: 0, status: "duplicate" },
    { index: 1, status: "superseded" },
  ]);
  assert.deepEqual(f.rows("SELECT recipes_scanned_at, updated_at FROM addon_character_crafts WHERE character_id = 1"), [{ recipes_scanned_at: SCANNED, updated_at: UPLOAD }]);
  assert.deepEqual(f.rows("SELECT recipe_id, reagents, observed_at FROM addon_recipe_reagents ORDER BY recipe_id"), [
    { recipe_id: 17635, reagents: JSON.stringify([{ name: "Gromsblood", count: 30 }]), observed_at: SCANNED },
    { recipe_id: 17636, reagents: JSON.stringify([{ name: "Dreamfoil", count: 30 }]), observed_at: SCANNED - 5 },
  ]);
});

function fakeCraftDb(rows: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    run: async (): Promise<D1Result> => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    first: async () => null,
    // SAFETY: synthetic D1 adapter returns test-supplied malformed rows for boundary validation.
    all: async <T extends object>() => ({ results: [...rows] as T[] }),
  };

  return { prepare: () => statement };
}

test("searchGuildCrafts separates denied callers from valid empty searches in one guarded query", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const device = await f.device("officer");
  await f.data.storeEvents(device, INSTALL_ONE, [craftEvent(1, NAMES.m1, SCANNED, enchant)], UPLOAD);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);

  const recorded: { readonly query: string; readonly values: readonly D1Value[] }[] = [];

  const wrap = (query: string, stmt: D1PreparedStatement, values: readonly D1Value[] = []): D1PreparedStatement => ({
    bind: (...next) => wrap(query, stmt.bind(...next), next),
    run: () => stmt.run(),
    first: <T extends object>() => {
      recorded.push({ query, values });

      return stmt.first<T>();
    },
    all: <T extends object>() => {
      recorded.push({ query, values });

      return stmt.all<T>();
    },
  });

  const wrapped: D1Database = { prepare: query => wrap(query, f.d1.prepare(query)) };

  for (const requester of ["plain", "stranger"]) {
    recorded.length = 0;
    assert.deepEqual(await run(wrapped, searchGuildCrafts({ requester, query: "Enchant Bracer", limit: 10, now: NOW })), { status: "denied" }, requester);
    assert.equal(recorded.length, 1, requester);
  }

  recorded.length = 0;
  assert.deepEqual(await run(wrapped, searchGuildCrafts({ requester: "m2", query: "No Such Recipe", limit: 10, now: NOW })), { status: "ok", matches: [], hasMore: false });
  assert.equal(recorded.length, 1);

  const textQuery = recorded[0];

  assert.ok(textQuery !== undefined);
  const textPlan = f.database.prepare(`EXPLAIN QUERY PLAN ${textQuery.query}`).all(...textQuery.values).map(row => String(row["detail"]));

  assert.match(textPlan[textPlan.indexOf("LEFT-MOST SUBQUERY") + 1] ?? "", /SEARCH members USING INDEX sqlite_autoindex_members_1 \(id=\?\)/u);
  assert.match(textPlan[textPlan.indexOf("UNION ALL") + 1] ?? "", /SEARCH members USING INDEX sqlite_autoindex_members_1 \(id=\?\)/u);

  recorded.length = 0;
  const byId = await run(wrapped, searchGuildCrafts({ requester: "m2", query: "item:42", limit: 10, now: NOW }));

  assert.equal(byId.status, "ok");
  assert.equal(byId.matches.length, 2);
  assert.equal(recorded.length, 1);
  const idQuery = recorded[0];

  assert.ok(idQuery !== undefined);
  const idPlan = f.database.prepare(`EXPLAIN QUERY PLAN ${idQuery.query}`).all(...idQuery.values).map(row => String(row["detail"]));

  assert.match(idPlan[1] ?? "", /SEARCH members USING INDEX sqlite_autoindex_members_1 \(id=\?\)/u);
  assert.ok(idPlan.some(step => /idx_addon_recipes_item_id/u.test(step)));

  for (const bad of [
    { requester: "", query: "a", limit: 10, now: NOW },
    { requester: "   ", query: "a", limit: 10, now: NOW },
    { requester: "m2", query: "   ", limit: 10, now: NOW },
    { requester: "m2", query: "x".repeat(121), limit: 10, now: NOW },
    { requester: "m2", query: "a", profession: "unknown", limit: 10, now: NOW },
    { requester: "m2", query: "a", character: "   ", limit: 10, now: NOW },
    { requester: "m2", query: "a", character: "x".repeat(49), limit: 10, now: NOW },
    { requester: "m2", query: "a", limit: 0, now: NOW },
    { requester: "m2", query: "a", limit: 1.5, now: NOW },
    { requester: "m2", query: "a", limit: MAX_GUILD_CRAFT_LIMIT + 1, now: NOW },
    { requester: "m2", query: "a", limit: 10, now: Number.NaN },
  ]) {
    await assert.rejects(run(f.d1, searchGuildCrafts(bad)), /requester|query|profession|character|limit|now/u);
  }

  const sentinel = {
    authorized: 1, character: null, main: null, profession: null, skill: null, max_skill: null,
    recipe_name: null, item_name: null, item_id: null, recipe_id: null, category: null, scanned_at: null, stale: null,
  };

  const validRow = {
    authorized: 1, character: "Ash Grove", main: null, profession: "tailoring", skill: 300, max_skill: 300,
    recipe_name: "Bag", item_name: null, item_id: null, recipe_id: null, category: null, scanned_at: NOW, stale: 0,
  };

  assert.deepEqual(
    await run(fakeCraftDb([sentinel]), searchGuildCrafts({ requester: "m2", query: "Bag", limit: 1, now: NOW })),
    { status: "ok", matches: [], hasMore: false },
  );

  const malformed: readonly (readonly object[])[] = [
    [{ ...sentinel, authorized: 0 }],
    [{ ...sentinel, extra: true }],
    [sentinel, validRow],
    [{ ...sentinel, profession: "tailoring" }],
    [{ ...validRow, profession: null }],
    [{ ...validRow, scanned_at: null }],
    [{ ...validRow, stale: null }],
    [{ ...validRow, skill: 300, max_skill: null }],
    [{ ...validRow, skill: 301, max_skill: 300 }],
    [{ ...validRow, recipe_name: null, item_name: "Bag" }],
    [validRow, validRow, validRow],
  ];

  for (const rows of malformed) {
    await assert.rejects(
      run(fakeCraftDb(rows), searchGuildCrafts({ requester: "m2", query: "Bag", limit: 1, now: NOW })),
      /unverified|incomplete|more rows/u,
    );
  }
});

test("settles invalid guards as Exit", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const counted = countD1(d1);
  const at = "2026-12-13T16:00:00.000Z";
  const atSec = Math.floor(Date.parse(at) / 1000);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'M1', 'trial', ?)").run(at);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'm1', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();
  database.prepare("INSERT INTO addon_update_keys (member_id, key_hash, install_name, created_at) VALUES ('m1', 'kh1', 'pc', ?)").run(at);
  assert.equal(Exit.isExit(applyMemberCrafts({ memberId: "m1", keyHash: "k" }, [{ bad: true }], at, atSec)), true);
  assert.equal(Exit.isExit(searchGuildCrafts({ requester: "", query: "Flask", limit: 5, now: atSec })), true);
  assert.equal(await run(counted, readRecipeReagents("Flask")), null);
  assert.deepEqual((await counted.measure(() => run(counted, applyMemberCrafts({ memberId: "m1", keyHash: "k" }, [{ bad: true }], at, atSec)))).counts, { statements: 0, batches: 0 });
  assert.deepEqual(await run(counted, searchGuildCrafts({ requester: "m1", query: "Flask", limit: 5, now: atSec })), { status: "ok", matches: [], hasMore: false });
  const rankOp = { op: "rank" as const, character: "Alden Stone", profession: "alchemy", skill: 225, max_skill: 300, scanned_at: atSec, hash: craftHash({ op: "rank", profession: "alchemy", skill: 225, max_skill: 300 }) };
  assert.deepEqual(await run(counted, applyMemberCrafts({ memberId: "m1", keyHash: "kh1" }, [rankOp], at, atSec)), [{ index: 0, status: "applied" }]);
});
