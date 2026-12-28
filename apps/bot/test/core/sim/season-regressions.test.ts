import assert from "node:assert/strict";
import { test } from "node:test";
import { DEADLINE, INSTALL_ONE, NAMES, UPLOAD, lootSeen, openFixture, roster } from "../addon-fixture.ts";

test("settlement writes attendance after a raid with an upload is cancelled", async (t) => {
  const fixture = await openFixture();

  t.after(() => fixture.database.close());
  const officer = await fixture.device("officer");
  const people = [NAMES.m1];

  await fixture.data.storeEvents(officer, INSTALL_ONE, [roster(1, 0, people), roster(2, 3600, people)], UPLOAD);
  fixture.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");

  assert.equal((await fixture.settleAll(DEADLINE)).outcome, "settled");
  assert.deepEqual(fixture.rows("SELECT member_id, minutes FROM attendance WHERE raid_id = 1"), []);
});

test("settlement adds a drop to the review list after the raid is cancelled", async (t) => {
  const fixture = await openFixture();

  t.after(() => fixture.database.close());

  const officer = await fixture.device("officer");
  const itemId = 56_000;

  await fixture.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 600, "One", [{ slot: "cancelled:1", item: "Shield", itemId }])], UPLOAD);
  fixture.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");

  assert.equal((await fixture.settleAll(DEADLINE)).outcome, "settled");
  assert.deepEqual(fixture.rows("SELECT name FROM qm_items WHERE item_id = ?", itemId), []);
});
