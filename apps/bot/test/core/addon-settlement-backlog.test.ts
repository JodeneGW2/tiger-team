import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { dueRaids } from "../../src/domain/addon-settlement.ts";
import { RAID_UPLOAD_SECONDS } from "../../src/stores/quartermaster-store.ts";
import { run } from "../run-effect.ts";
import { startSeason } from "../../src/domain/quartermaster.ts";
import { award, claims, given, INSTALL_ONE, lootSeen, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_END, RAID_START, roster, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const CHANNELS = { officers: OFFICERS, raid: RAID_CHANNEL } as const;

const MINUTE = 60;

const DAY = 86_400;

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

function insertRaid(
  f: Awaited<ReturnType<typeof openFixture>>,
  input: {
    readonly id: number;
    readonly start: number;
    readonly end: number;
    readonly seasonId?: number | null;
    readonly optional?: boolean;
    readonly state?: "collecting" | "settled";
    readonly lastUpload: number;
    readonly leaseUntil?: string | null;
    readonly uploadGeneration?: number;
    readonly lateReadGeneration?: number;
  },
) {
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES (?, ?, ?, 'Synthetic test', 10, ?, ?, ?)")
    .run(input.id, iso(input.start), iso(input.end), input.optional ? 1 : 0, "done", input.seasonId === undefined ? 1 : input.seasonId);
  f.database.prepare(`INSERT INTO addon_raid_settlements
    (raid_id, state, last_upload_at, lease_token, lease_until, settled_at, updated_at, upload_generation, late_read_generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      input.id,
      input.state ?? "collecting",
      iso(input.lastUpload),
      input.leaseUntil ? `lease-${input.id}` : null,
      input.leaseUntil ?? null,
      input.state === "settled" ? iso(input.end + 10 * MINUTE) : null,
      iso(input.lastUpload),
      input.uploadGeneration ?? 1,
      input.lateReadGeneration ?? 0,
    );
}

test("dueRaids skips 20 collecting raids still in their upload quiet window and returns the due 21st raid", async () => {
  const f = await openFixture();

  try {
    f.database.exec("DELETE FROM raids");

    for (let id = 1; id <= 20; id += 1) {
      insertRaid(f, { id, start: RAID_START, end: RAID_END + id * 10, lastUpload: RAID_END + 18 * MINUTE });
    }

    insertRaid(f, { id: 21, start: RAID_START, end: RAID_END + 5 * MINUTE, lastUpload: RAID_END + 6 * MINUTE });

    assert.deepEqual(await f.settlement.dueRaids(iso(RAID_END + 20 * MINUTE)), [21], "quiet raids must not hide a due 21st raid");

    const afterQuiet = await f.settlement.dueRaids(iso(RAID_END + 23 * MINUTE));

    assert.equal(afterQuiet.length, 20, "collecting output stays bounded at 20");
    assert.deepEqual(afterQuiet, Array.from({ length: 20 }, (_, index) => index + 1), "once all are due, oldest 20 run first");
  } finally {
    f.database.close();
  }
});

test("dueRaids skips 20 actively leased collecting raids and returns them once their leases expire", async () => {
  const f = await openFixture();

  try {
    f.database.exec("DELETE FROM raids");
    const leaseUntil = iso(RAID_END + 22 * MINUTE);

    for (let id = 1; id <= 20; id += 1) {
      insertRaid(f, { id, start: RAID_START, end: RAID_END + id * 10, lastUpload: RAID_END + 5 * MINUTE, leaseUntil });
    }

    insertRaid(f, { id: 21, start: RAID_START, end: RAID_END + 5 * MINUTE, lastUpload: RAID_END + 6 * MINUTE });

    assert.deepEqual(await f.settlement.dueRaids(iso(RAID_END + 20 * MINUTE)), [21], "active leases must not starve the 21st raid");
    assert.deepEqual(await f.settlement.dueRaids(leaseUntil), Array.from({ length: 20 }, (_, index) => index + 1), "expired leases remain retryable");
  } finally {
    f.database.close();
  }
});

test("dueRaids exposes an independent optional 21st raid past 20 multi-season blocked raids without bypassing the predecessor for dependent raids", async () => {
  const f = await openFixture();

  try {

    assert.equal((await run(f.d1, startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: "2026-09-12T00:00:00.000Z" }))).outcome, "ok");
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Unmapped Ring", itemId: 7901 };
    const decided = (await f.night()).decide("ordinary", "main", ["m1", "m2"], { deliver: false });

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [ring]),
      claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] }),
      award(4, 2400, { ...ring, order: 1, revision: f.revision(), season: 2, ...decided.fields }),
      given(5, 2410, NAMES[decided.winner], ring),
    ], iso(RAID_END + MINUTE));

    for (let id = 2; id <= 20; id += 1) {
      insertRaid(f, { id, start: RAID_START + (id - 1) * DAY, end: RAID_END + (id - 1) * DAY, seasonId: 2, lastUpload: RAID_END + (id - 1) * DAY + MINUTE });
    }

    insertRaid(f, { id: 21, start: RAID_START + 20 * DAY, end: RAID_END + 20 * DAY, seasonId: 2, optional: true, lastUpload: RAID_END + 20 * DAY + MINUTE });
    insertRaid(f, { id: 22, start: RAID_START + 21 * DAY, end: RAID_END + 21 * DAY, seasonId: 2, optional: false, lastUpload: RAID_END + 21 * DAY + MINUTE });

    const now = iso(RAID_END + 22 * DAY);
    const due = await f.settlement.dueRaids(now);

    assert.deepEqual(due, [1, 21], "blocked dependent raids 2..20 and 22 are excluded while raid 1 and optional raid 21 are due");
    assert.equal((await f.settlement.settle(21, now, CHANNELS)).outcome, "settled", "optional raid 21 settles");
    assert.equal((await f.settlement.settle(22, now, CHANNELS)).outcome, "waiting", "dependent raid 22 still waits behind raid 1");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE raid_id = 22"), 0);
  } finally {
    f.database.close();
  }
});

test("dueRaids puts a fresh 21st raid ahead of 20 attempted waiting or failing raids, rotates attempted raids, and reprioritizes on upload or deadline", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const uploadAt = RAID_END + MINUTE;

    await f.data.storeEvents(officer, INSTALL_ONE, [{ ...roster(1, 600, EVERYONE), raid_id: 1, package_id: "p1-1" }], iso(uploadAt));
    f.database.prepare("UPDATE raids SET ends_at = ? WHERE id = 1").run(iso(RAID_END + 10));
    f.database.prepare("INSERT OR REPLACE INTO raid_loot_snapshots (raid_id, taken_at, payload) VALUES (1, ?, ?)").run(iso(RAID_START), "{bad");

    for (let id = 2; id <= 20; id += 1) {
      insertRaid(f, { id, start: RAID_START, end: RAID_END + id * 10, lastUpload: uploadAt });
      await f.data.storeEvents(officer, INSTALL_ONE, [{ ...roster(id, 600, EVERYONE), raid_id: id, package_id: `p${id}-1` }], iso(uploadAt));
    }

    const firstTick = iso(RAID_END + 15 * MINUTE);

    await assert.rejects(f.settlement.settle(1, firstTick, CHANNELS), SyntaxError, "corrupt snapshot rejects during settle");
    assert.equal(f.rows("SELECT lease_token FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["lease_token"], null, "lease is released after failure");

    for (let id = 2; id <= 20; id += 1) {
      assert.equal((await f.settlement.settle(id, firstTick, CHANNELS)).outcome, "waiting", `roster-only raid ${id} stays waiting`);
    }

    insertRaid(f, { id: 21, start: RAID_START, end: RAID_END + 5 * MINUTE, lastUpload: RAID_END + 6 * MINUTE });

    const nextTick = await f.settlement.dueRaids(iso(RAID_END + 20 * MINUTE));

    assert.equal(nextTick.length, 20, "batch stays bounded at 20");
    assert.equal(nextTick[0], 21, "fresh 21st raid runs ahead of 20 attempted waiting or failing raids");
    assert.ok(nextTick.includes(1), "failing raid 1 remains retryable");

    f.database.prepare("UPDATE addon_raid_settlements SET updated_at = ? WHERE raid_id = 21").run(iso(RAID_END + 14 * MINUTE + 30));
    const rotated = await f.settlement.dueRaids(iso(RAID_END + 20 * MINUTE));

    assert.equal(rotated[0], 21, "least-recently attempted raid rotates to the front");

    f.database.prepare("UPDATE addon_raid_settlements SET updated_at = ? WHERE raid_id = 21").run(iso(RAID_END + 15 * MINUTE));
    const reupload = RAID_END + 16 * MINUTE;

    f.database.prepare("UPDATE addon_raid_settlements SET last_upload_at = ?, updated_at = ?, upload_generation = upload_generation + 1 WHERE raid_id = 20")
      .run(iso(reupload), iso(reupload));
    const afterReupload = await f.settlement.dueRaids(iso(RAID_END + 21 * MINUTE));

    assert.equal(afterReupload[0], 20, "new upload returns raid 20 to the front once quiet time ends");

    const afterFirstDeadlines = RAID_END + RAID_UPLOAD_SECONDS + 4 * MINUTE;

    for (let id = 1; id <= 20; id += 1) {
      f.database.prepare("UPDATE addon_raid_settlements SET updated_at = ? WHERE raid_id = ?").run(iso(afterFirstDeadlines), id);
    }

    f.database.prepare("UPDATE addon_raid_settlements SET updated_at = ? WHERE raid_id = 21").run(iso(RAID_END + 15 * MINUTE));
    const atDeadline = await f.settlement.dueRaids(iso(RAID_END + RAID_UPLOAD_SECONDS + 5 * MINUTE));

    assert.equal(atDeadline[0], 21, "raid crossing its 6-hour deadline unattempted returns to the front");
  } finally {
    f.database.close();
  }
});

test("dueRaids preserves single-season predecessor order when an earlier raid has an unsettled ledger award", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const shield = { slot: "C-1:1", item: "Shield", itemId: 5001 };
    const decided = (await f.night()).decide("ordinary", "main", ["m1", "m2"], { deliver: false });

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [shield]),
      claims(3, 2390, { ...shield, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] }),
      award(4, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }),
    ], iso(RAID_END + MINUTE));
    assert.equal((await f.settlement.settle(1, iso(RAID_END + 15 * MINUTE), CHANNELS)).outcome, "waiting");

    insertRaid(f, { id: 2, start: RAID_START, end: RAID_END + 5 * MINUTE, lastUpload: RAID_END + 6 * MINUTE });
    insertRaid(f, { id: 3, start: RAID_START + 60 * MINUTE, end: RAID_END + 30 * MINUTE, lastUpload: RAID_END + 31 * MINUTE });
    insertRaid(f, { id: 4, start: RAID_START + 60 * MINUTE, end: RAID_END + 30 * MINUTE, optional: true, lastUpload: RAID_END + 31 * MINUTE });

    const checkAt = iso(RAID_END + 45 * MINUTE);
    const due = await f.settlement.dueRaids(checkAt);

    assert.ok(due.includes(1), "earlier waiting raid stays due");
    assert.ok(due.includes(2), "same-start raid is independent");
    assert.ok(due.includes(4), "optional raid is independent");
    assert.ok(!due.includes(3), "later-start official raid does not bypass earlier unsettled ledger award");

    const winner: Raider = decided.winner;

    await f.store(officer, INSTALL_ONE, [given(5, 2410, NAMES[winner], shield)], iso(RAID_END + 46 * MINUTE));
    assert.equal((await f.settlement.settle(1, iso(RAID_END + 52 * MINUTE), CHANNELS)).outcome, "settled");
    assert.ok((await f.settlement.dueRaids(iso(RAID_END + 52 * MINUTE))).includes(3), "later-start raid becomes due once predecessor settles");
  } finally {
    f.database.close();
  }
});

test("dueRaids keeps D1 reads and returned ids bounded when collecting and unread settled raids both overflow 20", async () => {
  const f = await openFixture();

  try {
    f.database.exec("DELETE FROM raids");

    for (let id = 1; id <= 20; id += 1) {
      insertRaid(f, { id, start: RAID_START, end: RAID_END + id, lastUpload: RAID_END + 18 * MINUTE });
    }

    insertRaid(f, { id: 21, start: RAID_START, end: RAID_END + 5 * MINUTE, lastUpload: RAID_END + 6 * MINUTE });

    for (let id = 22; id <= 46; id += 1) {
      insertRaid(f, { id, start: RAID_START, end: RAID_END + id, state: "settled", lastUpload: RAID_END + MINUTE, uploadGeneration: 2, lateReadGeneration: 1 });
    }

    let queries = 0;

    const counted: D1Database = {
      prepare(query) {
        queries += 1;

        return f.d1.prepare(query);
      },
      batch: statements => f.d1.batch?.(statements) ?? Promise.resolve([]),
    };

    const due = await run(counted, dueRaids(iso(RAID_END + 20 * MINUTE)));

    assert.equal(queries, 2, "dueRaids runs one collecting query and one unread-settled query");
    assert.deepEqual(due, [21, ...Array.from({ length: 20 }, (_, index) => 22 + index)]);
  } finally {
    f.database.close();
  }
});
