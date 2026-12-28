import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../../src/domain/addon-sync.ts";
import { INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_START, roster } from "../addon-fixture.ts";
import { randomUint32 } from "./generator.ts";
import * as Match from "effect/Match";

const SEEDS = [0x6501, 0x6502, 0x6503];

const DAY = Date.parse("2026-09-26T00:00:00Z") / 1000;

const at = (hours: number, minutes = 0) => DAY + hours * 3600 + minutes * 60;

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

type Layout = { readonly name: string; readonly optional: readonly [number, number] };

const LAYOUTS: readonly Layout[] = [
  { name: "back to back", optional: [at(4, 15), at(7, 15)] },
  { name: "overlap", optional: [at(3), at(5)] },
];

const COMBOS = ["none", "scheduled", "optional", "both"] as const;

function expected(layout: Layout, combo: typeof COMBOS[number], now: number): number | null {
  const [optionalStart, optionalEnd] = layout.optional;
  const touch = (start: number, end: number) => start - 1800 <= now && now <= end + 6 * 3600;
  const scheduledTouches = touch(at(2), at(4));
  const optionalTouches = touch(optionalStart, optionalEnd);
  const scheduledActive = at(2) <= now && now <= at(4);
  const optionalActive = optionalStart <= now && now <= optionalEnd;
  const scheduledNear = at(2) - 7200 <= now && now <= at(4) + 6 * 3600;

  if (!scheduledNear) return null;

  if (scheduledTouches && optionalTouches) {
    if (combo === "optional") return null;

    if (combo === "scheduled") return 2;

    return scheduledActive ? 2 : optionalActive ? null : 2;
  }

  return scheduledTouches || !optionalTouches ? 2 : null;
}

async function database(layout: Layout) {
  const f = await openFixture();

  f.database.prepare("DELETE FROM raids").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, is_optional) VALUES (2, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 10, 'planned', 0)").run(iso(at(2)), iso(at(4)));
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, is_optional) VALUES (3, ?, ?, 'Barrow Deeps', 'Barrow Deeps (Optional After Hyjal Raid)', 10, 'planned', 1)").run(iso(layout.optional[0]), iso(layout.optional[1]));

  return f;
}

function sign(f: Awaited<ReturnType<typeof database>>, member: string, combo: typeof COMBOS[number]) {
  f.database.prepare("DELETE FROM signups WHERE member_id = ?").run(member);

  for (const raid of Match.value(combo).pipe(
    Match.when("both", () => [2, 3]),
    Match.when("scheduled", () => [2]),
    Match.when("optional", () => [3]),
    Match.orElse(() => []),
  )) {
    f.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (?, ?, 'in', '2026-09-20T00:00:00Z')").run(raid, member);
  }
}

for (const seed of SEEDS) {
  test(`the package follows the signups of the officer when an optional raid is near, seed ${seed}`, async () => {
    const next = randomUint32(seed);

    for (const layout of LAYOUTS) {
      const f = await database(layout);

      try {
        const officer = await f.device("officer");
        const times = Array.from({ length: 24 }, () => at(0) + next() % (10 * 3600));

        times.push(at(4), at(4, 1), at(4, 14), at(4, 15), at(4, 16), at(3, 30), at(3, 45), at(3, 59), at(2) - 1800, at(2) - 1801);

        for (const combo of COMBOS) {
          sign(f, "officer", combo);

          for (const time of times) {
            const state = await f.data.state(officer.id, iso(time));

            assert.equal(state.raid?.id ?? null, expected(layout, combo, time), `${layout.name}, ${combo}, ${iso(time)}`);

            if (combo === "optional" && layout.optional[0] - 1800 <= time && time <= layout.optional[1] + 6 * 3600) assert.notEqual(state.raid?.id, 2, `${layout.name}: ${iso(time)}`);
          }
        }
      } finally {
        f.database.close();
      }
    }
  });
}

test("evidence of an officer who is signed only for the optional raid changes no attendance, learned item or credit of the scheduled raid, and the scheduled upload still settles", async () => {
  const run = async (withOptionalUpload: boolean) => {
    const f = await database({ name: "back to back", optional: [at(4, 15), at(7, 15)] });

    try {
      const scheduled = await f.device("officer");
      const optional = await f.device("standin");
      const ring = { slot: "H-1:1", item: "Ring", itemId: 7001 };
      const trinket = { slot: "B-1:1", item: "Optional Trinket", itemId: 7777 };
      const names = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4];

      sign(f, "officer", "scheduled");
      sign(f, "standin", "optional");

      const send = async (device: typeof scheduled, install: string, events: readonly RawEvent[], now: number) => {
        const state = await f.data.state(device.id, iso(now));
        const raidId = state.raid?.id;
        const stamped = raidId === undefined || state.package_id === undefined || state.package_id === null ? events : events.map(event => ({ ...event, raid_id: raidId, package_id: state.package_id }));

        return f.data.storeEvents(device, install, stamped, iso(now));
      };

      await send(scheduled, INSTALL_ONE, [roster(1, at(2, 10) - RAID_START, names), lootSeen(2, at(2, 30) - RAID_START, "Hyjal", [ring])], at(2, 40));

      if (withOptionalUpload) {
        await send(optional, INSTALL_TWO, [roster(1, at(4, 30) - RAID_START, [NAMES.m1]), lootSeen(2, at(5) - RAID_START, "Barrow", [trinket])], at(5, 10));
        await send(optional, INSTALL_TWO, [lootSeen(3, at(4, 20) - RAID_START, "Barrow", [{ ...trinket, slot: "B-1:2" }])], at(4, 25));
      }

      const channels = { officers: OFFICERS, raid: RAID_CHANNEL };

      for (const raid of [2, 3]) {
        for (let tries = 0; tries < 20; tries++) if ((await f.settlement.settle(raid, iso(at(14)), channels)).outcome !== "more") break;
      }

      return {
        scheduledEvents: f.rows("SELECT kind, raid_id FROM addon_events WHERE install_id = ? ORDER BY seq", INSTALL_ONE),
        optionalOnScheduled: f.rows("SELECT kind, raid_id FROM addon_events WHERE install_id = ? AND raid_id = 2", INSTALL_TWO),
        attendance: f.rows("SELECT raid_id, member_id, status, minutes FROM attendance ORDER BY raid_id, member_id"),
        items: f.rows("SELECT name FROM qm_items ORDER BY name").map(row => String(row["name"])).filter(name => name !== "Optional Trinket"),
        optionalItem: f.rows("SELECT name FROM qm_items WHERE name = 'Optional Trinket'").length,
        credit: f.accounts(),
        settlements: f.rows("SELECT raid_id, state FROM addon_raid_settlements ORDER BY raid_id"),
      };
    } finally {
      f.database.close();
    }
  };

  const alone = await run(false);
  const both = await run(true);

  assert.deepEqual(both.optionalOnScheduled, [], "no event of the optional-only officer is in the scheduled raid");
  assert.deepEqual(both.scheduledEvents, alone.scheduledEvents);
  assert.deepEqual(both.attendance, alone.attendance, "the attendance of the scheduled raid is the same");
  assert.deepEqual(both.items, alone.items, "the learned items are the same");
  assert.equal(both.optionalItem, 0, "an optional raid learns no item");
  assert.deepEqual(both.credit, alone.credit, "no credit changes");
  assert.ok(alone.settlements.some(row => row["raid_id"] === 2 && row["state"] === "settled"), "the scheduled upload settles");
  assert.ok(alone.attendance.some(row => row["raid_id"] === 2), "the scheduled raid has attendance");
  assert.ok(both.attendance.every(row => row["raid_id"] !== 3), "the optional raid has no attendance");
});
