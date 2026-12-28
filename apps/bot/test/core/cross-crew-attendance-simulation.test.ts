import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { LootRecordsStore } from "../../src/stores/loot-records-store.ts";
import { creditedRaids } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { openFixture, RAID_START } from "./addon-fixture.ts";
import { randomUint32 } from "./sim/generator.ts";

const DAY = 86_400;

const HOUR = 3600;

const SEEDS = [0xa771, 0xa772, 0xa773, 0xa774];

const OFFICER = { member_id: "officer" };

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

type Night = readonly [day: number, startMinute: number, crew: "Onyx" | "Amber", minutes: number, earned: number,
  kind?: "bench" | "optional" | "cancelled"];

for (const seed of SEEDS) {
  test(`Qualification follows a member across crews, seed ${seed}`, async t => {
    const f = await openFixture();
    t.after(() => f.database.close());
    const officer = await f.device(OFFICER.member_id);
    const next = randomUint32(seed);
    const full = () => 60 + next() % 61;
    const duplicated = 30 + next() % 29;
    const split = 20 + next() % 21;

    const nights: readonly Night[] = [
      [1, 0, "Onyx", full(), 1],
      [3, 0, "Amber", full(), 1],
      [5, 0, "Amber", 0, 0],
      [7, 0, "Onyx", full(), 0, "optional"],
      [9, 0, "Amber", full(), 0, "cancelled"],
      [11, 0, "Onyx", 59, 0],
      [13, 0, "Amber", 60, 1, "bench"],
      [15, 0, "Onyx", duplicated, 0],
      [15, 0, "Amber", duplicated, 0],
      [17, 0, "Onyx", split, 0],
      [17, split, "Amber", 60 - split, 1],
      [19, 0, "Amber", full(), 1],
      [21, 0, "Onyx", 60, 1],
      [23, 0, "Amber", full(), 1],
    ];

    const schedule = f.database.prepare(`INSERT INTO raids (id, season_id, starts_at, ends_at, instance, title, size, status, is_optional)
      VALUES (?, 1, ?, ?, 'Synthetic', ?, 10, ?, ?)`);

    const attended = f.database.prepare(`INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans)
      VALUES (?, 'm1', ?, 'present', ?, 'officer', ?, 'addon', ?)`);

    const setCrew = f.database.prepare("UPDATE members SET crew = ? WHERE id = 'm1'");

    for (const [index, [day, minute, crew, , , kind]] of nights.entries()) {
      const start = RAID_START + day * DAY + minute * 60;

      schedule.run(index + 2, iso(start), iso(start + 2 * HOUR), `${crew} synthetic raid`, kind === "cancelled" ? "cancelled" : "done", Number(kind === "optional"));
    }

    let credited = 0;

    for (const [index, [day, minute, crew, minutes, earned, kind]] of nights.entries()) {
      const raidId = index + 2;
      const start = RAID_START + day * DAY + minute * 60;
      const end = start + 2 * HOUR;
      const context = `seed ${seed}, raid ${raidId}, ${crew}`;
      const official = kind !== "optional" && kind !== "cancelled";

      setCrew.run(index < 6 ? "onyx" : "amber");
      assert.equal(await run(f.d1, creditedRaids("m1", iso(start), { kind: "published" })), credited, context);
      const state = await f.data.state(officer.id, iso(start), { raidId });

      assert.equal(state.raid?.id, official ? raidId : undefined, context);

      if (official) assert.equal(state.characters.find(row => row.member_id === "m1")?.qualified, credited >= 6, context);

      if (kind === "bench") {
        const result = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(OFFICER, { raidId, memberId: "m1", fromMinute: 0, toMinute: minutes, now: iso(start) })));

        assert.equal(result.outcome, "marked", context);
      } else if (minutes > 0) {
        const character = crew === "Onyx" ? 1 : 9;

        attended.run(raidId, character, minutes, iso(start + minutes * 60), JSON.stringify([[start, start + minutes * 60]]));
      }

      if (credited === 5 && earned === 1) {
        assert.equal(await run(f.d1, creditedRaids("m1", iso(end - 1), { kind: "published" })), 5, context);
        const overtime = await f.data.state(officer.id, iso(end + 60), { raidId });

        assert.equal(overtime.raid?.id, raidId, context);
        assert.equal(overtime.characters.find(row => row.member_id === "m1")?.qualified, false, context);
      }

      credited += earned;
      assert.equal(await run(f.d1, creditedRaids("m1", iso(end + 60), { kind: "published" })), credited, context);
    }

    assert.equal(credited, 7);
  });
}
