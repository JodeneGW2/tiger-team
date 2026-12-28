import { benchRemovalRecount } from "../../../src/domain/addon-settlement.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { LootRecordsStore } from "../../../src/stores/loot-records-store.ts";
import { creditedRaids } from "../../../src/domain/quartermaster.ts";
import { run } from "../../run-effect.ts";
import { DEADLINE, INSTALL_ONE, lootSeen, NAMES, openFixture, roster, UPLOAD } from "../addon-fixture.ts";
import { randomUint32 } from "./generator.ts";

const SEEDS = [0x3101, 0x3102, 0x3103, 0x3104, 0x3105, 0x3106];

const STEPS = ["upload", "settle", "late", "bench", "settle", "late", "bench", "settle"] as const;

const MEMBERS = ["m1", "m2", "m3", "m4"] as const;

const LATER = "2026-09-20T00:00:00.000Z";

for (const seed of SEEDS) {
  for (const kind of ["cancel", "optional"] as const) {
    test(`a ${kind === "cancel" ? "cancelled" : "optional"} raid gets no attendance and no credit after the change, seed ${seed}`, async () => {
      const random = randomUint32(seed);
      const f = await openFixture();

      try {
        const officer = await f.device("officer");
        const names = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4];
        const attendance = () => JSON.stringify(f.rows("SELECT member_id, status, minutes, source FROM attendance WHERE raid_id = 1 ORDER BY member_id"));
        const learned = () => f.rows("SELECT name FROM qm_items WHERE name = 'Cancel Ring'").length;
        let sequence = 0;
        let held: string | null = null;
        let settledBeforeChange = false;
        let rowsAtChange = "[]";

        const cancelAt = kind === "cancel" ? random() % (STEPS.length + 1) : -1;

        if (kind === "optional") {
          f.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
          held = attendance();
        }

        for (const [index, step] of [...STEPS, "end"].entries()) {
          if (index === cancelAt) {
            settledBeforeChange = f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").some(row => row["state"] === "settled");
            f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
            held = attendance();
            rowsAtChange = held;
          }

          if (step === "upload") {
            sequence += 1;
            await f.store(officer, INSTALL_ONE, [...Array.from({ length: 24 }, (_, slot) => roster(sequence * 100 + slot, slot * 300, names)), lootSeen(sequence * 100 + 50, 600, "Boss", [{ slot: "cancel:1", item: "Cancel Ring", itemId: 91_001 }])]);
          } else if (step === "late") {
            sequence += 1;
            await f.store(officer, INSTALL_ONE, [roster(sequence * 100, 6_900 + sequence, names)], UPLOAD);
            await f.settle(DEADLINE);
          } else if (step === "settle") {
            await f.settleAll(DEADLINE);
            await f.settleAll(DEADLINE);
          } else if (step === "bench") {
            await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 50 + random() % 10, now: UPLOAD })));
            await f.settlement.recountBench(1, "m4", DEADLINE);
          }

          if (held !== null) assert.equal(attendance(), held, `${kind}: no attendance change after ${step}`);
        }

        await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m4" }, () => benchRemovalRecount(1, "m4", DEADLINE))));
        await f.settlement.recountBench(1, "m4", DEADLINE);

        if (held !== null) assert.equal(attendance(), held, `${kind}: the removal of a bench mark changes nothing`);

        if (kind === "optional") assert.equal(attendance(), "[]", "an optional raid has no attendance");

        if (kind === "cancel" && !settledBeforeChange && cancelAt <= STEPS.indexOf("settle")) assert.equal(rowsAtChange, "[]", "cancelled before the first settlement: nothing was written");

        for (const member of MEMBERS) assert.equal(await run(f.d1, creditedRaids(member, LATER, { kind: "published" })), 0, `${kind}: no credit for ${member}`);

        if (kind === "optional" || !settledBeforeChange) assert.equal(learned(), 0, `${kind}: no item is learned`);
      } finally {
        f.database.close();
      }
    });
  }
}
