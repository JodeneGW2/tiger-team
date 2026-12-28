import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../src/stores/public-store.ts";
import { run } from "../run-effect.ts";
import { takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { legacyAssignment, award, claims, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, RAID_START, roster, UPLOAD, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

async function night(f: Fixture, item: { readonly slot: string; readonly item: string; readonly itemId: number }, ledger: "ordinary" | "prized" | "offspec", group: string, options: { readonly deliver: boolean }) {
  const officer = await f.device("officer");
  const decision = (await f.night()).decide(ledger, group, ["m1", "m2"]);
  const entries = need("m1", "m2").map(entry => ({ ...entry, claim: ledger === "offspec" ? "offspec" as const : entry.claim }));

  await f.data.storeEvents(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [item]), claims(3, 2390, { ...item, entries }),
    award(4, 2400, { ...item, order: 1, revision: f.revision(), ...decision.fields }), ...(options.deliver ? [given(5, 2410, NAMES[decision.winner], item)] : []),
  ], UPLOAD);
  await f.settleAll(DEADLINE);

  return decision.winner;
}

const rows = async (f: Fixture) => (await run(f.d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot.map(entry => [entry.item_name, `${entry.character_first_name} ${entry.character_last_name}`, entry.kind]);

test("a delivered award is in the public log with its kind: Need, Offspec or Prized", async () => {
  for (const [ledger, group, kind] of [["ordinary", "main", "need"], ["offspec", "offspec", "offspec"], ["prized", "recruit main", "prized"]] as const) {
    const f = await openFixture();

    try {
      const item = ledger === "prized" ? { slot: "S:1", item: "Crown", itemId: 7001 } : { slot: "S:1", item: "Shield", itemId: 5001 };
      const winner = await night(f, item, ledger, group, { deliver: true });

      assert.deepEqual(await rows(f), [[item.item, NAMES[winner], kind]]);
    } finally {
      f.database.close();
    }
  }
});

test("an award that nobody received is not in the public log", async () => {
  const f = await openFixture();

  try {
    await night(f, { slot: "S:1", item: "Shield", itemId: 5001 }, "ordinary", "main", { deliver: false });
    assert.deepEqual(f.rows("SELECT state FROM addon_awards"), [{ state: "undelivered" }]);
    assert.deepEqual(await rows(f), []);
  } finally {
    f.database.close();
  }
});

test("a given assigned Legendary is in the public log as Assigned, and a held one is not", async () => {
  const f = await openFixture();

  try {
    await legacyAssignment(f.d1, { itemId: 8001, itemName: "Blade", memberId: "m1" });
    await legacyAssignment(f.d1, { itemId: 8002, itemName: "Axe", memberId: "m3" });
    await run(f.d1, takeRaidSnapshots("2026-09-18T16:35:00.000Z"));
    const officer = await f.device("officer");

    const assigned = (seq: number, offset: number, slot: string, item: string, itemId: number, winner: string, memberId: string, inRaid: boolean) => ({
      seq, kind: "award", at: RAID_START + offset, slot_key: slot, item_id: itemId, name: item, boss: "One", assigned: true, assigned_member_id: memberId, assigned_in_raid: inRaid,
      season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner, ledger: null,
    });

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m4]), lootSeen(2, 2340, "One", [{ slot: "L:1", item: "Blade", itemId: 8001, quality: 5 }, { slot: "L:2", item: "Axe", itemId: 8002, quality: 5 }]),
      assigned(5, 2400, "L:1", "Blade", 8001, NAMES.m1, "m1", true), assigned(6, 2401, "L:2", "Axe", 8002, NAMES.m3, "m3", false), given(7, 2410, NAMES.m1, { slot: "L:1", item: "Blade", itemId: 8001 })], UPLOAD);
    await f.settleAll(DEADLINE);

    assert.deepEqual(await rows(f), [["Blade", NAMES.m1, "assigned"]]);
  } finally {
    f.database.close();
  }
});

test("a manual gear record stays in the public log with no kind", async () => {
  const f = await openFixture();

  try {
    f.database.exec("INSERT INTO loot (id, raid_id, character_id, item_id, item_name, awarded_by, reason, awarded_at) VALUES (900, 1, 1, NULL, 'Old Ring', 'officer', 'Manual record.', '2026-09-18T18:00:00Z')");
    const winner = await night(f, { slot: "S:1", item: "Shield", itemId: 5001 }, "ordinary", "main", { deliver: true });

    assert.deepEqual((await rows(f)).toSorted(), [["Old Ring", "Alder Stone", null], ["Shield", NAMES[winner], "need"]].toSorted());
  } finally {
    f.database.close();
  }
});

test("must fail: a manual gear record of an optional run is not in the public log (rules 22 and 35)", async () => {
  const f = await openFixture();

  try {
    f.database.exec("INSERT INTO loot (id, raid_id, character_id, item_id, item_name, awarded_by, reason, awarded_at) VALUES (900, 1, 1, NULL, 'Old Ring', 'officer', 'Manual record.', '2026-09-18T18:00:00Z')");
    assert.deepEqual(await rows(f), [["Old Ring", "Alder Stone", null]], "the same record in a normal raid is shown");
    f.database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1");
    assert.deepEqual(await rows(f), []);
  } finally {
    f.database.close();
  }
});
