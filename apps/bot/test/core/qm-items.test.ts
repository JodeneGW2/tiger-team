import { QuartermasterStore } from "../../src/stores/quartermaster-store.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { dataLuaEntries, prizedVersion } from "../../src/domain/qm-items.ts";
import { lootItems, readReviewReceipt, reviewLootItems, setPrized } from "../../src/domain/quartermaster.ts";
import { isPrizedItem, prizedListOf, QmItemsStore } from "../../src/stores/qm-items-store.ts";
import { raidSnapshot, takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { run } from "../run-effect.ts";
import { beforeFirstBatch, openFixture } from "./addon-fixture.ts";

const NOW = "2026-09-10T12:00:00.000Z";

const AT = Date.parse("2026-09-18T17:30:00Z") / 1000;

test("a prized item matches by item_id first and by name as a fallback, and a Legendary quality is always prized", () => {
  const list = prizedListOf([7001], ["Crown"]);

  assert.equal(isPrizedItem(list, { itemId: 7001, itemName: "Other name" }), true, "the item_id on the list");
  assert.equal(isPrizedItem(list, { itemId: 9999, itemName: "  CROWN " }), true, "the name on the list, without case and end spaces");
  assert.equal(isPrizedItem(list, { itemId: 9999, itemName: "Shield" }), false, "an unlisted item is ordinary");
  assert.equal(isPrizedItem(prizedListOf([7001], []), { itemId: 9999, itemName: "Item 7001" }), false, "a number on the list is never a name");
  assert.equal(isPrizedItem(prizedListOf([], []), { itemId: 9999, itemName: "Shield", quality: 5 }), true, "Legendary");
  assert.equal(isPrizedItem(prizedListOf([], []), { itemId: 9999, itemName: "Shield", quality: 4 }), false, "Epic");
});

test("the prized list shows the item_id of a seen item and the name of an item that nobody saw", async () => {
  const f = await openFixture();

  try {
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), ["Crown"], "the fixture has one name");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 0);

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT }, { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT }], NOW)));

    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), [7001], "the first drop gives the Crown its item_id");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 1, "the entry changed from a name to an id");
    assert.deepEqual((await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("unreviewed")))).map(item => [item.item_id, item.name, item.quality, item.first_boss]), [[5001, "Shield", 4, "One"]]);
    assert.match(await prizedVersion(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), /^[a-f0-9]{16}$/u);
  } finally {
    f.database.close();
  }
});

test("a new drop is saved once as unreviewed, with the only loot season", async () => {
  const f = await openFixture();

  try {
    const seen = { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT };

    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [seen, seen], NOW))), 1, "two copies are one item");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(2, [seen], NOW))), 0, "a later raid does not change the first sighting");
    const [item] = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("all")));
    const [shield] = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("unreviewed")));

    assert.equal(item?.name, "Crown");
    assert.deepEqual({ status: shield?.status, season: shield?.season_id, raid: shield?.first_raid_id, at: shield?.first_seen_at }, { status: "unreviewed", season: 1, raid: 1, at: "2026-09-18T17:30:00.000Z" });
  } finally {
    f.database.close();
  }
});

test("with two loot seasons a new drop has no season until an officer maps it (rule 18)", async () => {
  const f = await openFixture();

  try {
    f.database.exec("UPDATE qm_seasons SET status = 'closed'");
    f.database.exec("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Second', 'open', 'x', 'gm', '2026-09-02T00:00:00Z')");
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT }], NOW)));

    assert.equal((await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("unreviewed"))))[0]?.season_id, null);
  } finally {
    f.database.close();
  }
});

test("must fail: the same unseen name twice in one review, with other letter case, is added once and the latest review counts", async () => {
  const f = await openFixture();

  try {
    const twice = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Idol" }, status: "prized" }, { ref: { name: "idol " }, status: "prized" }], "officer", NOW)));

    assert.equal(twice.outcome, "ok");
    assert.deepEqual(twice.results.map(result => [result.found, result.listChanged]), [[true, true], [true, false]]);
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), ["Crown", "Idol"]);
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 1, "one change of the list");

    const undone = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Orb" }, status: "prized" }, { ref: { name: "ORB" }, status: "ordinary" }], "officer", NOW)));

    assert.equal(undone.outcome, "ok");
    assert.deepEqual(undone.results.map(result => [result.found, result.listChanged]), [[true, true], [true, false]]);
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), ["Crown", "Idol"], "the later ordinary review leaves the unseen name off the list");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 1);
  } finally {
    f.database.close();
  }
});

test("a review sets the status, and the revision grows only when the prized set changes", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT }, { itemId: 5002, itemName: "Ring", quality: 4, boss: "One", at: AT }], NOW)));
    const first = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "prized" }, { ref: { name: "Ring" }, status: "ordinary" }, { ref: { itemId: 1 }, status: "ordinary" }], "officer", NOW)));

    assert.equal(first.outcome, "ok");
    assert.deepEqual(first.results.map(result => [result.found, result.listChanged]), [[true, true], [true, false], [false, false]]);
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 1);
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), [5001, "Crown"]);

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "prized" }], "officer", NOW)));
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 1, "no change");
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "prized" }], "gm", "2026-09-11T12:00:00.000Z")));
    assert.deepEqual({ ...f.database.prepare("SELECT reviewed_by, reviewed_at FROM qm_items WHERE item_id = 5001").get() }, { reviewed_by: "officer", reviewed_at: NOW });

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Idol" }, status: "prized" }], "officer", NOW)));
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), [5001, "Crown", "Idol"], "a name that nobody saw is added by name");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 2);
  } finally {
    f.database.close();
  }
});

test("only the Loot & Gear Officer or the GM reviews items, and the Discord list keeps working by name", async () => {
  const f = await openFixture();

  try {

    assert.equal((await run(f.d1, reviewLootItems({ member_id: "standin" }, [{ ref: { name: "Shield" }, status: "prized" }], NOW))).outcome, "not_authorized");
    assert.equal((await run(f.d1, setPrized({ member_id: "officer" }, { itemName: "Shield", prized: true, now: NOW }))).outcome, "ok");
    assert.equal(await run(f.d1, Effect.flatMap(QuartermasterStore, store => store.isPrized("shield"))), true);
    await run(f.d1, setPrized({ member_id: "officer" }, { itemName: "Shield", prized: false, now: NOW }));
    assert.equal((await run(f.d1, setPrized({ member_id: "officer" }, { itemName: "Nothing Here", prized: false, now: NOW }))).outcome, "not_found", "an item that does not exist cannot come off the list");
    assert.equal(await run(f.d1, Effect.flatMap(QuartermasterStore, store => store.isPrized("Shield"))), false);
    assert.equal((await run(f.d1, lootItems("prized"))).revision, 2);
  } finally {
    f.database.close();
  }
});

test("migration 099 moves the rows of the old prized list into qm_items", () => {
  const directory = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(directory).filter(file => file.endsWith(".sql")).sort();
  const database = new DatabaseSync(":memory:");

  try {
    database.exec("PRAGMA foreign_keys = ON");

    for (const file of files.filter(name => name < "099")) database.exec(readFileSync(join(directory, file), "utf8"));
    database.exec(`
      INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z');
      INSERT INTO qm_prized_items (item_name, added_by, added_at) VALUES ('Crown', 'gm', '2026-09-01T00:00:00Z'), ('Idol', 'gm', '2026-09-02T00:00:00Z');
    `);
    database.exec(readFileSync(join(directory, "099_qm_items.sql"), "utf8"));

    assert.deepEqual(database.prepare("SELECT item_id, name, status, reviewed_by, reviewed_at FROM qm_items ORDER BY name").all().map(row => ({ ...row })), [
      { item_id: null, name: "Crown", status: "prized", reviewed_by: "gm", reviewed_at: "2026-09-01T00:00:00Z" },
      { item_id: null, name: "Idol", status: "prized", reviewed_by: "gm", reviewed_at: "2026-09-02T00:00:00Z" },
    ]);
    assert.equal(database.prepare("SELECT revision FROM qm_prized_revision").get()?.["revision"], 1);
    assert.throws(() => database.prepare("SELECT 1 FROM qm_prized_items").get(), /no such table/u);
  } finally {
    database.close();
  }
});

test("must fail: the loot snapshot freezes 30 minutes before the planned start, not at the start", async () => {
  const f = await openFixture();

  try {
    const raid = { id: 1, startsAt: "2026-09-18T17:00:00.000Z" };

    assert.equal(await run(f.d1, raidSnapshot(raid, "2026-09-18T16:29:59.000Z")), null, "more than 30 minutes before the start the live records count");
    assert.equal(await run(f.d1, takeRaidSnapshots("2026-09-18T16:29:59.000Z")), 0);
    assert.equal(await run(f.d1, takeRaidSnapshots("2026-09-18T16:30:00.000Z")), 1, "the maintenance run freezes it in the loot window");

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Shield" }, status: "prized" }], "officer", "2026-09-18T16:45:00.000Z")));
    assert.deepEqual((await run(f.d1, raidSnapshot(raid, "2026-09-18T17:10:00.000Z")))?.prized, ["Crown"], "an edit in the window applies from the next raid");
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), ["Crown", "Shield"]);
  } finally {
    f.database.close();
  }
});

test("must fail: an edit after the freeze never reaches the snapshot, even when the first snapshot is made later", async () => {
  const f = await openFixture();

  try {
    const raid = { id: 1, startsAt: "2026-09-18T17:00:00.000Z" };

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Shield" }, status: "prized" }], "officer", "2026-09-18T16:30:30.000Z")));
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT }], "2026-09-18T16:31:00.000Z")));

    assert.equal(await run(f.d1, takeRaidSnapshots("2026-09-18T16:35:00.000Z")), 1, "the first snapshot is made 5 minutes after the cutoff");
    const snapshot = await run(f.d1, raidSnapshot(raid, "2026-09-18T16:35:00.000Z"));

    assert.deepEqual({ names: snapshot?.prized, ids: snapshot?.prized_ids, revision: snapshot?.prized_revision }, { names: ["Crown"], ids: [], revision: 0 }, "the list of 16:30, before both edits");
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), [7001, "Shield"], "the live list has both edits");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 2);
  } finally {
    f.database.close();
  }
});

test("an edit before the freeze is in the snapshot, with the revision of that edit", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Shield" }, status: "prized" }], "officer", "2026-09-18T16:29:59.000Z")));
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { name: "Shield" }, status: "ordinary" }], "officer", "2026-09-18T16:30:30.000Z")));
    await run(f.d1, takeRaidSnapshots("2026-09-18T16:35:00.000Z"));
    const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00.000Z" }, "2026-09-18T16:36:00.000Z"));

    assert.deepEqual({ names: snapshot?.prized, revision: snapshot?.prized_revision }, { names: ["Crown", "Shield"], revision: 1 });
  } finally {
    f.database.close();
  }
});

test("must fail: a second variant with the same name as a pre-seeded item becomes its own unreviewed item", async () => {
  const f = await openFixture();

  try {
    const added = await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [
      { itemId: 7002, itemName: "Crown", quality: 4, boss: "Two", at: AT + 60 },
      { itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT },
    ], NOW)));

    assert.equal(added, 1, "one variant took the pre-seeded row, the other is new");
    assert.deepEqual((await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("all")))).map(item => [item.item_id, item.name, item.status]), [[7001, "Crown", "prized"], [7002, "Crown", "unreviewed"]], "the first drop attaches its id and keeps the status");
    assert.deepEqual((await run(f.d1, Effect.flatMap(QmItemsStore, store => store.listItems("all")))).map(item => item.season_id), [1, 1], "with the only loot season, the item that an officer listed by name gets it when the bot attaches its id (rule 31)");
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), [7001], "the second variant is ordinary until an officer decides");
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 7002, itemName: "Crown", quality: 4, boss: "Two", at: AT + 60 }], NOW))), 0, "safe to repeat");
  } finally {
    f.database.close();
  }
});

test("must fail: a concurrent item review cannot remove a prized item without a history row or revision bump", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [
      { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT },
      { itemId: 5002, itemName: "Ring", quality: 4, boss: "One", at: AT },
      { itemId: 5003, itemName: "Belt", quality: 4, boss: "One", at: AT },
    ], NOW)));

    const raceLegacy = beforeFirstBatch(f.d1, async () => {
      await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "prized" }], "gm", "2026-09-18T16:30:30.000Z")));
    });

    await run(raceLegacy, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "ordinary" }], "officer", "2026-09-18T16:31:00.000Z")));
    assert.deepEqual(dataLuaEntries(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedList()))), ["Crown"]);
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 2);
    assert.deepEqual(f.database.prepare("SELECT revision_before, ids, names FROM qm_prized_log ORDER BY revision_before").all().map(row => ({ ...row })), [
      { revision_before: 0, ids: "[]", names: '["Crown"]' },
      { revision_before: 1, ids: "[5001]", names: '["Crown"]' },
    ]);
    assert.deepEqual(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedListAsOf("2026-09-18T16:30:45.000Z"))), { list: { ids: [5001], names: ["Crown"] }, revision: 1 });

    const raceKeyed = beforeFirstBatch(f.d1, async () => {
      await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5002 }, status: "prized" }], "gm", "2026-09-18T16:32:00.000Z", "call-prized-2")));
    });

    const keyed = await run(raceKeyed, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5002 }, status: "ordinary" }], "officer", "2026-09-18T16:33:00.000Z", "call-ordinary-2")));
    assert.deepEqual(keyed, { outcome: "ok", changed: 1, missing: 0, revision: 4, replayed: false });
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 4);
    assert.deepEqual({ ...f.database.prepare("SELECT revision_before, ids FROM qm_prized_log WHERE revision_before = 3").get() }, { revision_before: 3, ids: "[5002]" });
    assert.deepEqual(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5002 }, status: "ordinary" }], "officer", "2026-09-18T16:34:00.000Z", "call-ordinary-2"))), { outcome: "ok", changed: 1, missing: 0, revision: 4, replayed: true });

    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5003 }, status: "prized" }], "gm", "2026-09-18T16:35:00.000Z")));

    const raceRemove = beforeFirstBatch(f.d1, async () => {
      await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5003 }, status: "ordinary" }], "gm", "2026-09-18T16:36:00.000Z")));
    });

    await run(raceRemove, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5003 }, status: "ordinary" }], "officer", "2026-09-18T16:37:00.000Z")));
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 6, "a duplicate concurrent removal does not bump the revision twice");
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"]), 6);
  } finally {
    f.database.close();
  }
});

test("must fail: an edit after the cutoff that lands during the read stays out of the frozen prized list", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT }], NOW)));
    let edited = false;

    const edit = async () => {
      if (edited) return;
      edited = true;
      await run(f.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "prized" }], "gm", "2026-09-18T16:31:00.000Z")));
    };

    const statement = (inner: D1PreparedStatement): D1PreparedStatement => ({
      ...inner,
      bind: (...values) => statement(inner.bind(...values)),
      first: async <T extends object>() => {
        const row = await inner.first<T>();
        await edit();

        return row;
      },
    });

    const racing: D1Database = { ...f.d1, prepare: query => statement(f.d1.prepare(query)) };
    const frozen = await run(racing, Effect.flatMap(QmItemsStore, store => store.prizedListAsOf("2026-09-18T16:30:00.000Z")));

    assert.equal(edited, true);
    assert.deepEqual(frozen, { list: { ids: [], names: ["Crown"] }, revision: 0 });
  } finally {
    f.database.close();
  }
});

test("must fail: ambiguous item names are refused before writing, name-only plus identified variant is refused, and readReviewReceipt stays read-only", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7002, 'Crown', 4, 'unreviewed')").run();
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (8002, 'Twin Ring', 4, 'unreviewed'), (8001, 'Twin Ring', 4, 'ordinary')").run();

    assert.deepEqual(
      await run(f.d1, reviewLootItems({ member_id: "officer" }, [{ ref: { name: "Crown" }, status: "ordinary" }], NOW, "ambig-name-only")),
      { outcome: "ambiguous", ambiguous: { name: "Crown", itemIds: [7002] } },
    );
    assert.deepEqual(
      await run(f.d1, setPrized({ member_id: "officer" }, { itemName: "Twin Ring", prized: true, now: NOW, callKey: "ambig-set" })),
      { outcome: "ambiguous", ambiguous: { name: "Twin Ring", itemIds: [8001, 8002] } },
    );
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 0);
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls").get()?.["n"]), 0);

    assert.deepEqual(await run(f.d1, readReviewReceipt({ member_id: "standin" }, "empty-probe")), { outcome: "not_authorized" });
    assert.deepEqual(await run(f.d1, readReviewReceipt({ member_id: "officer" }, "empty-probe")), { outcome: "ok", receipt: null });
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls").get()?.["n"]), 0);

    const exact = await run(f.d1, reviewLootItems({ member_id: "officer" }, [{ ref: { itemId: 8001 }, status: "prized" }], NOW, "exact-8001"));

    assert.deepEqual(exact, { outcome: "ok", value: { changed: 1, missing: 0, revision: 1 } });
    assert.deepEqual(await run(f.d1, readReviewReceipt({ member_id: "officer" }, "exact-8001")), { outcome: "ok", receipt: { changed: 1, missing: 0, revision: 1 } });
    assert.equal(f.database.prepare("SELECT status FROM qm_items WHERE item_id = 8001").get()?.["status"], "prized");
    assert.equal(f.database.prepare("SELECT status FROM qm_items WHERE item_id = 8002").get()?.["status"], "unreviewed");
  } finally {
    f.database.close();
  }
});

test("must fail: a concurrent second variant inserted before the review batch aborts with ambiguous and leaves all rows untouched", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (8050, 'Clean Blade', 4, 'unreviewed'), (8051, 'Race Crown', 4, 'unreviewed')").run();

    const racingReview = beforeFirstBatch(f.d1, () => {
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (8052, 'Race Crown', 4, 'unreviewed')").run();
    });

    const outcome = await run(racingReview, reviewLootItems({ member_id: "officer" }, [
      { ref: { itemId: 8050 }, status: "prized" },
      { ref: { name: "Race Crown" }, status: "prized" },
    ], NOW, "race-ambig-review"));

    assert.deepEqual(outcome, { outcome: "ambiguous", ambiguous: { name: "Race Crown", itemIds: [8051, 8052] } });
    assert.deepEqual(
      f.database.prepare("SELECT item_id, status FROM qm_items WHERE item_id IN (8050, 8051, 8052) ORDER BY item_id").all().map(row => ({ ...row })),
      [
        { item_id: 8050, status: "unreviewed" },
        { item_id: 8051, status: "unreviewed" },
        { item_id: 8052, status: "unreviewed" },
      ],
    );
    assert.equal(await run(f.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())), 0);
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"]), 0);
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls").get()?.["n"]), 0);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (8061, 'Race Ring', 4, 'unreviewed')").run();

    const racingNoKey = beforeFirstBatch(f.d1, () => {
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (8062, 'Race Ring', 4, 'unreviewed')").run();
    });

    const noKeyOutcome = await run(racingNoKey, reviewLootItems({ member_id: "officer" }, [
      { ref: { name: "Race Ring" }, status: "ordinary" },
    ], NOW));

    assert.deepEqual(noKeyOutcome, { outcome: "ambiguous", ambiguous: { name: "Race Ring", itemIds: [8061, 8062] } });
    assert.deepEqual(
      f.database.prepare("SELECT item_id, status FROM qm_items WHERE item_id IN (8061, 8062) ORDER BY item_id").all().map(row => ({ ...row })),
      [
        { item_id: 8061, status: "unreviewed" },
        { item_id: 8062, status: "unreviewed" },
      ],
    );
  } finally {
    f.database.close();
  }
});

test("large name-based reviews stay within D1's 100 bound-parameter limit per statement", async () => {
  const f = await openFixture();

  try {
    const ordinaryNames: string[] = [];
    const unseenNames: string[] = [];

    for (let index = 0; index < 40; index += 1) {
      const ordinary = `Existing Ordinary ${index}`;
      ordinaryNames.push(ordinary);
      unseenNames.push(`Unseen Prized ${index}`);
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (?, ?, 4, 'unreviewed')").run(9000 + index, ordinary);
    }

    let maxBoundParams = 0;

    const d1Batch = f.d1.batch;
    assert.ok(d1Batch !== undefined);

    const checkedD1: D1Database = {
      prepare(sql) {
        const statement = f.d1.prepare(sql);

        return {
          bind(...values) {
            maxBoundParams = Math.max(maxBoundParams, values.length);
            assert.ok(values.length <= 100, `bound parameter count ${values.length} exceeded D1 limit of 100`);

            return statement.bind(...values);
          },
          first: <T extends object>() => statement.first<T>(),
          all: <T extends object>() => statement.all<T>(),
          run: () => statement.run(),
        };
      },
      batch: statements => d1Batch.call(f.d1, statements),
    };

    const outcome = await run(checkedD1, reviewLootItems({ member_id: "officer" }, [
      ...ordinaryNames.map(name => ({ ref: { name }, status: "ordinary" as const })),
      ...unseenNames.map(name => ({ ref: { name }, status: "prized" as const })),
    ], NOW, "large-batch-review"));

    assert.deepEqual(outcome, { outcome: "ok", value: { changed: 80, missing: 0, revision: 1 } });
    assert.ok(maxBoundParams > 0 && maxBoundParams <= 20, `expected bounded parameter count, got ${maxBoundParams}`);
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE name LIKE 'Unseen Prized %' AND status = 'prized'").get()?.["n"]), 40);
    assert.equal(Number(f.database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE name LIKE 'Existing Ordinary %' AND status = 'ordinary'").get()?.["n"]), 40);
  } finally {
    f.database.close();
  }
});
