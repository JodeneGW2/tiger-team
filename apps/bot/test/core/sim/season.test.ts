import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { settle } from "../../../src/domain/addon-settlement.ts";
import { RAID_UPLOAD_SECONDS } from "../../../src/stores/quartermaster-store.ts";
import { LootRecordsStore } from "../../../src/stores/loot-records-store.ts";
import { creditedRaidCounts, currentSeason, lastAward, pendingSeasonAwards, reviewLootItems, startSeason } from "../../../src/domain/quartermaster.ts";
import { takeRaidSnapshots } from "../../../src/domain/raid-snapshot.ts";
import { type AddonDevice, type RawEvent, readAddonState, storeAddonEvents } from "../../../src/domain/addon-sync.ts";
import { run } from "../../run-effect.ts";
import { openMigratedDatabase } from "../../../../../packages/core/test/data-test-adapter.ts";
import { findLua, runAddonPackage } from "./adapters/addon.ts";
import { batch, click, drop, give, raid, raider, randomUint32, seasonCalendar, seasonClaimants, seasonRoster, type SeasonNight } from "./generator.ts";
import { addCredit, credit, firstSeason, ledgers, policyBatchOrder, type Batch, type LedgerRow, type Member, type Season } from "./oracle.ts";
import { asBook, balance, compareMember, epoch, gameName, iso, itemName, raidInputs, type RaidInput, type Selection } from "./replay.ts";

const lua = findLua();

if (process.env.LOOT_SIM_REQUIRE_LUA === "1") assert.ok(lua, "Use the Nix development shell with Lua 5.1.");

const gm = { member_id: "Guild01" };

const channels = { officers: null, raid: null };

const zero = credit(0n);

const listed = 40_001;

const legendary = 40_002;

const secondLegendary = 40_003;

const calendar = seasonCalendar();

const members = seasonRoster(calendar);

const decodeAccounts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  member: Schema.String, credit_num: Schema.String, credit_den: Schema.String, turn: Schema.Finite,
})));

const decodeAwards = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  slot: Schema.String, winner: Schema.NullOr(Schema.String), ledger: Schema.NullOr(Schema.String), state: Schema.String,
})));

function readSeason(database: DatabaseSync, id: number, name: string): Season {
  const rows = database.prepare("SELECT member_id AS member, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = ? AND ledger = ? ORDER BY turn");

  const book = (ledger: string) => decodeAccounts(rows.all(id, ledger)).map(({ member, credit_num, credit_den, turn }) => ({
    member, credit: credit(BigInt(credit_num), BigInt(credit_den)), turn,
  }));

  return { id: name, ledgers: { ordinary: book("ordinary"), prized: book("prized"), offspec: book("offspec") } };
}

function checkLedger(rows: readonly LedgerRow[], context: string) {
  assert.deepEqual(rows.reduce((sum, row) => addCredit(sum, row.credit), zero), zero, context);
  assert.equal(new Set(rows.map(({ member }) => member)).size, rows.length, context);
  assert.equal(new Set(rows.map(({ turn }) => turn)).size, rows.length, context);
  assert.ok(rows.every(({ turn }) => Number.isSafeInteger(turn) && turn >= 1), context);
}

function compareCredit(left: LedgerRow, right: LedgerRow): number {
  const difference = left.credit[0] * right.credit[1] - right.credit[0] * left.credit[1];

  return difference === 0n ? left.turn - right.turn : difference > 0n ? -1 : 1;
}

function seedMembers(database: DatabaseSync, entrants: readonly Member[]) {
  for (const { id, joinedAt } of entrants) {
    const crew = Number(id.slice(-2)) % 2 === 1 ? "onyx" : "amber";

    const rank = Match.value(id).pipe(
      Match.when("Guild01", () => "gm"),
      Match.when("Guild02", () => "officer"),
      Match.orElse(() => "raider"),
    );

    database.prepare("INSERT INTO members (id, display_name, rank, joined_at, crew) VALUES (?, ?, ?, ?, ?)").run(id, id, rank, iso(joinedAt), crew);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Test', 'warrior', 'frost', 'ranged', 1)").run(id, id);
  }
}

function insertNight(database: DatabaseSync, night: SeasonNight) {
  const [start, end] = night.window;
  const title = night.crew === "onyx" ? "Onyx" : "Amber";
  const status = night.kind === "cancelled" ? "cancelled" : "done";

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, is_optional) VALUES (?, ?, ?, 'Synthetic', ?, 20, ?, ?)")
    .run(night.id, iso(start), iso(end), `${title} raid ${night.id}`, status, Number(night.kind === "optional"));
}

function nightInput(night: SeasonNight, active: readonly Member[], book: Season, previous: Season | undefined, revision: number, next: () => number): RaidInput {
  const [start, end] = night.window;
  const writer = night.crew === "onyx" ? "Guild01" : "Guild02";
  const onBench = night.id === 1 ? "Guild05" : "";
  const onyx = night.crew === "onyx";

  const group = active.flatMap(({ id, joinedAt }) => {
    if (Number(id.slice(-2)) % 2 !== Number(onyx) && id !== "Guild01" && id !== "Guild02") return [];

    if (id === onBench) return [{ ...raider(id), group: [], online: [], bench: [[start, end]] as const }];
    const player = raider(id, [Math.max(start, joinedAt), end]);

    return [night.id === 12 && id === "Guild01" ? { ...player, online: [[start, start + 135], [start + 600, end]] as const } : player];
  });

  const pool = group.flatMap(({ member, group: spans }) => spans.some(([from]) => from === start) ? [member] : []);
  const open = start + 100;

  const chooseClaimants = () => {
    if (night.id === 1) return ["Guild01", "Guild02", "Guild03"];

    if (night.id === 12) return ["Guild01"];

    return night.id === 8 || night.id === 9 ? ["Guild01", "Guild02"] : seasonClaimants(next, pool, 2 + next() % 6);
  };

  const choose = chooseClaimants();

  const isListed = night.id === 8 || night.id === 9;

  const main = drop(`raid-${night.id}-contest`, isListed ? "prized" : "ordinary",
    choose.map((member) => click(member, night.id > 2 && night.id % 3 === 0 && night.id !== 9 ? "offspec" : "main", open + 10)));

  const seasonDrop = { ...main, season: book.id, itemId: night.id === 1 || isListed ? listed : main.itemId };
  const later = start + 300;
  const single = drop(`raid-${night.id}-single`, "ordinary", [click(writer, "main", later + 10)]);
  const free = drop(`raid-${night.id}-free`, "ordinary", [click(writer, "pass", later + 110)]);

  const prize = { ...drop("raid-1-legend", "ordinary", [click("Guild01", "main", open + 10), click("Guild02", "main", open + 11)]),
    itemId: legendary, quality: 5, season: book.id };

  const secondPrize = { ...drop("raid-2-legend", "ordinary", [click(writer, "main", open + 10)]),
    itemId: secondLegendary, quality: 5, season: book.id };

  let boss = batch("First boss", [seasonDrop], open);

  if (night.id === 1 || night.id === 2) {
    boss = batch("First boss", [seasonDrop, night.id === 1 ? prize : secondPrize], open);
    const order = policyBatchOrder(boss, night.id, revision);

    boss = {
      ...boss, savedOrder: order,
      actions: order.map((slot, index) => give(slot, open + 40 + index, writer)),
    };
  } else {
    boss = { ...boss, actions: [give(seasonDrop.slotKey, open + 45, writer)] };
  }

  const raids: Batch[] = [boss];

  if (night.id === 7) {
    raids.push({ ...batch("Uncontested", [single], later), actions: [give(single.slotKey, later + 40, writer)] });
    raids.push(batch("Unclaimed", [free], later + 100));
  }

  if (night.id === 6) {
    raids[0] = { ...boss, actions: [
      { kind: "correction", by: writer, at: open + 40, slotKey: seasonDrop.slotKey, member: choose[0] ?? writer, reason: "already-owned", revision: 1 },
      ...boss.actions,
    ] };
  }

  if (night.id === 16) raids[0] = { ...boss, actions: [] };

  if (night.id === 12) raids[0] = { ...boss, actions: [...boss.actions, give(seasonDrop.slotKey, start + 630, writer)] };

  if (previous) {
    const oldDrop = drop("closed-season-item", "prized", [click(writer, "main", later + 10)]);

    raids.push(batch("Earlier item", [{ ...oldDrop, season: previous.id, itemId: listed }], later));
  }

  const scenario = {
    id: `season raid ${night.id}`, members: active, seasons: previous ? [book, previous] : [book], openSeason: book.id,
    steps: [{
      ...raid(`raid ${night.id}`, group, raids, night.window), writer, officers: [writer],
      package: { raidId: night.id, ledgerRevision: revision }, scheduled: night.kind === "optional" ? null : night.window,
    }],
  };

  const [input] = raidInputs(scenario);

  assert.ok(input);

  return input;
}

function contestChanges(input: RaidInput, after: Season) {
  for (const ledger of ledgers) {
    const order = input.opening[ledger].map(({ member }) => member);

    for (const slot of input.expected.publicLog ?? []) {
      const decision = input.expected.slots[slot.slot]?.selection;

      if (decision?.ledger !== ledger) continue;

      if (decision.changes.length < 2) {
        for (const entry of decision.changes) assert.deepEqual(entry.after, entry.before);
        continue;
      }

      order.splice(order.indexOf(decision.winner), 1);
      order.push(decision.winner);
    }

    const known = new Set(order);

    assert.deepEqual(after.ledgers[ledger].flatMap(({ member }) => known.has(member) ? [member] : []), order, ledger);
  }
}

async function recordedSelection(db: D1Database, name: string): Promise<Selection> {
  const award = (await run(db, lastAward(name)))?.drop.result;

  assert.ok(award?.winnerId && award.group && award.ledger, name);

  const changes = award.entries.flatMap(({ memberId: member, before, after }) => before && after ? [{
    before: { member, credit: `${before.num}/${before.den}`, turn: before.turn },
    after: { member, credit: `${after.num}/${after.den}`, turn: after.turn },
  }] : []).sort((left, right) => compareMember(left.before, right.before));

  return { winner: award.winnerId, group: award.group, ledger: award.ledger, changes };
}

const seeds = process.env.LOOT_SIM_SEASON_SOAK === "1" ? 80 : 8;

for (let seed = 0; seed < seeds; seed++) {
  test(`The loot ledgers after each raid of season seed ${seed}`, { skip: !lua && "Lua 5.1 is unavailable." }, async (t) => {
    assert.ok(lua);
    const { database, d1 } = openMigratedDatabase();

    t.after(() => database.close());
    database.exec("DELETE FROM qm_prized_revision");
    const initial = members.filter(({ joinedAt }) => joinedAt < 0);

    seedMembers(database, initial);

    for (const night of calendar) insertNight(database, night);
    const next = randomUint32(seed);
    const credited = new Map<string, number>();
    const seeded = new Set(initial.map(({ id }) => id));
    const draw = { season: "first", seed: String(seed), roster: initial.map(({ id }) => id) };
    const first = await run(d1, startSeason(gm, { name: draw.season, seed: draw.seed, now: iso(0) }));

    assert.equal(first.outcome, "ok");
    const firstId = first.value.season.id;

    assert.deepEqual(readSeason(database, firstId, draw.season), firstSeason(draw));
    let archived: ReturnType<typeof readSeason> | undefined;
    const checkCounts = async (at: number) => assert.deepEqual(await run(d1, creditedRaidCounts(iso(at), null, { kind: "published" })), credited);
    const setLeft = database.prepare("UPDATE members SET left_at = ? WHERE id = 'Guild03'");

    for (const night of calendar) {
      const [start, end] = night.window;
      const at = iso(start);
      const uploadAt = iso(end + 60);
      const finishAt = iso(end + RAID_UPLOAD_SECONDS);
      const context = `seed ${seed}, raid ${night.id}`;
      const current = await run(d1, currentSeason());

      assert.ok(current, context);
      const before = readSeason(database, current.id, current.name);

      const newMembers = members.filter(({ id, joinedAt }) => !seeded.has(id) && joinedAt < end);

      if (night.id === 5) setLeft.run(at);

      if (night.id === 9) setLeft.run(null);
      seedMembers(database, newMembers.filter(({ joinedAt }) => joinedAt <= start));

      const active = members.flatMap((entry) => entry.joinedAt < end && !(night.id >= 5 && night.id < 9 && entry.id === "Guild03")
        ? [{ ...entry, creditedRaids: Array.from({ length: credited.get(entry.id) ?? 0 }, (_, index) => `prior-${index}`) }] : []);

      const input = nightInput(night, active, before, archived, current.ledger_revision, next);
      const device: AddonDevice = { id: `device-${night.crew}`, memberId: input.raid.writer, displayName: input.raid.writer };
      const install = `season-test-${night.crew}-${night.id}`;

      database.prepare("INSERT OR IGNORE INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES (?, ?, ?, 'Test', ?)").run(device.id, device.memberId, device.id, at);
      assert.equal(await run(d1, takeRaidSnapshots(at)), Number(night.kind === "regular"), context);

      const state = await run(d1, readAddonState(device.id, at, { raidId: night.id }));

      assert.equal(state.raid?.id, night.kind === "regular" ? night.id : undefined, context);

      if (night.id === 1) {
        assert.deepEqual(database.prepare("SELECT name FROM qm_items").all(), []);
        assert.deepEqual(database.prepare("SELECT revision FROM qm_prized_revision").all(), []);
        assert.deepEqual(state.prized, []);
      }

      if (night.id === 9) assert.deepEqual(state.prized, [listed]);

      await checkCounts(start);

      for (const row of state.characters) {
        assert.equal(row.qualified, (credited.get(row.member_id) ?? 0) >= 6, `${context}, ${row.member_id}`);
      }

      if (night.id === 8) assert.equal(state.characters.find(({ member_id }) => member_id === "Guild01")?.qualified, false);

      if (night.id === 9) assert.equal(state.characters.find(({ member_id }) => member_id === "Guild01")?.qualified, true);

      if (night.id === 4) assert.equal(state.characters.some(({ member_id }) => member_id === "Guild36"), false);

      if (night.id === 5) assert.equal(state.characters.some(({ member_id }) => member_id === "Guild03"), false);

      if (night.id === 9) assert.equal(state.characters.some(({ member_id }) => member_id === "Guild03"), true);

      if (night.kind !== "regular") {
        if (night.kind === "optional") {
          const addon = runAddonPackage(lua, input, state);

          assert.deepEqual(Object.values(addon.slots).map(({ status }) => status), ["optional"], context);
        }

        const event: RawEvent = { kind: "roster", seq: 1, at: epoch + start, raid_id: night.id, members: [{ name: gameName(device.memberId), online: true }] };
        const uploaded = await run(d1, storeAddonEvents(device, install, [event], uploadAt));
        const settled = await run(d1, settle(night.id, finishAt, channels));

        assert.deepEqual(uploaded.raids, [], context);
        assert.equal(settled.outcome, "busy", context);
        assert.deepEqual(readSeason(database, current.id, current.name), before, context);
        assert.deepEqual(database.prepare("SELECT member_id FROM attendance WHERE raid_id = ?").all(night.id), [], context);
        assert.deepEqual(database.prepare("SELECT slot_key FROM addon_awards WHERE raid_id = ?").all(night.id), [], context);
        await checkCounts(end + 1);
        continue;
      }

      if (archived) {
        const newItem = input.raid.batches[0]?.drops[0];

        assert.ok(newItem);
        database.prepare("INSERT INTO qm_items (item_id, name, status, season_id) VALUES (?, ?, 'ordinary', ?)").run(newItem.itemId, itemName(newItem), current.id);
      }

      const pkg = archived ? await run(d1, readAddonState(device.id, at, { raidId: night.id })) : state;

      const addon = runAddonPackage(lua, input, pkg);

      if (night.id === 8) assert.equal(addon.slots["raid-8-contest"]?.selection?.group, "recruit main");

      if (night.id === 9) assert.equal(addon.slots["raid-9-contest"]?.selection?.group, "qualified main");

      if (night.id === 12) assert.deepEqual(addon.outbox.flatMap((event) => event["kind"] === "given" ? [event["at"]] : []), [epoch + start + 630]);

      seedMembers(database, newMembers.filter(({ joinedAt }) => joinedAt > start));

      for (const { id } of newMembers) seeded.add(id);

      if (night.id === 1) {
        assert.equal((await run(d1, Effect.flatMap(LootRecordsStore, store => store.markBench(gm, { raidId: night.id, memberId: "Guild05", fromMinute: 0, toMinute: 120, now: at })))).outcome, "marked");
      }

      const uploaded = await run(d1, storeAddonEvents(device, install, addon.outbox, uploadAt));

      assert.equal(uploaded.rejected, 0, context);
      assert.equal(uploaded.stored, addon.outbox.length, context);

      if (night.id === 16) {
        const pendingAt = iso(end + 3600);

        assert.equal((await run(d1, settle(night.id, pendingAt, channels))).outcome, "waiting", context);
        assert.equal(await run(d1, pendingSeasonAwards(pendingAt)), 1, context);
        assert.equal((await run(d1, startSeason(gm, { name: "second", seed: "unused", now: pendingAt }))).outcome, "waiting", context);
        assert.deepEqual(readSeason(database, current.id, current.name), before, context);
      }

      assert.equal((await run(d1, settle(night.id, finishAt, channels))).outcome, "settled", context);
      const after = readSeason(database, current.id, current.name);

      if (night.id === 4) {
        for (const ledger of ledgers) {
          const late = after.ledgers[ledger].at(-1);

          assert.equal(late?.member, "Guild36");
          assert.deepEqual(late?.credit, zero);
        }
      }

      const readAwards = () => decodeAwards(database.prepare("SELECT slot_key AS slot, winner_member_id AS winner, ledger, state FROM addon_awards WHERE raid_id = ? ORDER BY ord").all(night.id));
      const persisted = readAwards();

      for (const { member, group, bench } of input.raid.raiders) {
        if (group.some(([from, to]) => to - from >= 3600) || bench.length > 0) credited.set(member, (credited.get(member) ?? 0) + 1);
      }

      await checkCounts(end + 1);

      for (const ledger of ledgers) checkLedger(after.ledgers[ledger], `${context}, ${ledger}`);
      contestChanges(input, after);
      assert.deepEqual(asBook((ledger) => after.ledgers[ledger].map(balance).sort(compareMember)), input.expected.book, context);

      for (const [slot, expected] of Object.entries(input.expected.slots)) {
        const award = persisted.find((row) => row.slot === slot);
        const fromLua = addon.slots[slot];

        assert.ok(award, `${context}, ${slot}`);
        assert.equal(award.state, expected.status === "pending" ? "undelivered" : expected.status, `${context}, ${slot}`);

        if (expected.status !== "delivered") continue;
        assert.equal(award.winner, expected.selection?.winner ?? expected.assignee, `${context}, ${slot}`);
        assert.equal(award.ledger, expected.selection?.ledger ?? null, `${context}, ${slot}`);
        assert.deepEqual(fromLua?.selection, expected.selection, `${context}, ${slot}`);

        if (expected.selection) {
          const dropped = input.raid.batches.flatMap(({ drops }) => drops).find(({ slotKey }) => slotKey === slot);

          assert.ok(dropped, slot);
          assert.deepEqual(await recordedSelection(d1, itemName(dropped)), fromLua?.selection, `${context}, ${slot}`);
        }
      }

      if (night.id === 1) {
        assert.equal(persisted.find(({ slot }) => slot === "raid-1-contest")?.ledger, "ordinary");
        assert.equal(persisted.find(({ slot }) => slot === "raid-1-legend")?.ledger, "prized");
        assert.equal((await run(d1, reviewLootItems(gm, [{ ref: { itemId: listed }, status: "prized" }], finishAt))).outcome, "ok");
      }

      const replay = await run(d1, storeAddonEvents(device, install, addon.outbox, finishAt));

      assert.equal(replay.stored, 0, context);
      assert.equal((await run(d1, settle(night.id, finishAt, channels))).outcome, "busy", context);
      assert.deepEqual(readSeason(database, current.id, current.name), after, context);
      assert.deepEqual(readAwards(), persisted, context);
      await checkCounts(end + 1);

      if (night.id === 16) {
        const opened = await run(d1, startSeason(gm, { name: "second", seed: "unused", now: finishAt }));

        assert.equal(opened.outcome, "ok", context);
        const second = readSeason(database, opened.value.season.id, opened.value.season.name);

        for (const ledger of ledgers) {
          const expected = after.ledgers[ledger].toSorted(compareCredit).map(({ member }, index) => ({ member, turn: index + 1, credit: zero }));

          assert.deepEqual(second.ledgers[ledger], expected, ledger);
        }

        archived = after;
        assert.equal((await run(d1, storeAddonEvents(device, install, addon.outbox, finishAt))).stored, 0, context);
        assert.equal((await run(d1, settle(night.id, finishAt, channels))).outcome, "busy", context);
      }

      if (archived) assert.deepEqual(readSeason(database, firstId, "first"), archived, context);
    }
  });
}
