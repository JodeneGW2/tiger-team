import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../src/stores/public-store.ts";
import { run } from "../run-effect.ts";
import { award, claims, given, INSTALL_ONE, lootSeen, NAMES, OFFICERS, openFixture, RAID_CHANNEL, roster } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const LATE = "2026-09-19T03:30:00.000Z";

const RING = { slot: "C-1:1", item: "Ring", itemId: 7001 };

const BELT = { slot: "C-2:1", item: "Belt", itemId: 7002 };

const need = (name: string) => [{ name, claim: "main" as const }];

function overlappingRaid(f: Awaited<ReturnType<typeof openFixture>>): void {
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T19:10:00Z', '2026-09-18T21:10:00Z', 'Synthetic test', 10, 'done')").run();
}

async function settleRaid(f: Awaited<ReturnType<typeof openFixture>>, raidId: number, now: string): Promise<string> {
  for (;;) {
    const result = await f.settlement.settle(raidId, now, { officers: OFFICERS, raid: RAID_CHANNEL });

    if (result.outcome !== "more") return result.outcome;
  }
}

test("item 4: a loot window that is stored in raid 2 still lets raid 1 book the Belt that is stored in raid 1, and the public loot log shows both awards", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const night = await f.night();
    const base = f.revision();
    const ringDecision = night.decide("ordinary", "main", ["m1"]);
    const beltDecision = night.decide("ordinary", "main", ["m2"]);

    overlappingRaid(f);
    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), roster(2, 6_050, EVERYONE),
      claims(4, 5_750, { ...BELT, entries: need(NAMES.m2) }), award(5, 5_760, { ...BELT, order: 1, revision: base, ...beltDecision.fields }), given(6, 5_770, NAMES.m2, BELT),
      claims(7, 6_100, { ...RING, entries: need(NAMES.m1) }),
    ], "2026-09-18T18:20:00.000Z");
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(3, 5_700, "One", [RING, BELT])], "2026-09-18T18:25:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, slot_key, raid_id FROM (SELECT kind, json_extract(payload, '$.slot_key') AS slot_key, raid_id, seq FROM addon_events WHERE kind IN ('award', 'loot_seen')) ORDER BY seq"), [
      { kind: "loot_seen", slot_key: null, raid_id: 2 }, { kind: "award", slot_key: "C-2:1", raid_id: 1 },
    ]);

    assert.equal(await settleRaid(f, 1, "2026-09-19T01:00:00.000Z"), "settled", "raid 1 settles");
    await f.data.storeEvents(officer, INSTALL_ONE, [award(8, 6_200, { ...RING, order: 1, revision: f.revision(), ...ringDecision.fields }), given(9, 6_210, NAMES.m1, RING)], "2026-09-19T01:10:00.000Z");
    assert.equal(await settleRaid(f, 2, LATE), "settled", "raid 2 settles");
    assert.deepEqual(f.rows("SELECT raid_id, slot_key, state FROM addon_awards ORDER BY raid_id"), [
      { raid_id: 1, slot_key: "C-2:1", state: "delivered" }, { raid_id: 2, slot_key: "C-1:1", state: "delivered" },
    ], "both awards are booked");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no conflict is recorded");

    const log = (await run(f.d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot.map(entry => `${entry.item_name} ${entry.character_first_name} ${entry.character_last_name}`).sort();

    assert.deepEqual(log, ["Belt Birch Vale", "Ring Alder Stone"], "the public loot log has both deliveries");
  } finally {
    f.database.close();
  }
});
