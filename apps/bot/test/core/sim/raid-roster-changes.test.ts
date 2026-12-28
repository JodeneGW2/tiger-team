import assert from "node:assert/strict";
import { test } from "node:test";
import { findLua, runAddon } from "./adapters/addon.ts";
import { batch, click, drop, give, guildMember, raid, raider, randomUint32, season, seasonClaimants } from "./generator.ts";
import { credit, type Scenario } from "./oracle.ts";
import { epoch, raidInputs } from "./replay.ts";
import * as Match from "effect/Match";

const lua = findLua();

if (process.env.LOOT_SIM_REQUIRE_LUA === "1") assert.ok(lua, "Use the Nix development shell with Lua 5.1.");

const SEEDS = [0x7101, 0x7102, 0x7103, 0x7104];

const CASES = ["join", "leave", "disconnect"] as const;

const ROUNDS = 12;

const PLAYERS = ["Alder", "Birch", "Cedar", "Dusk", "Elm", "Fir"];

for (const seed of SEEDS) {
  test(`Loot during raid group changes, seed ${seed}`, { skip: !lua && "Lua 5.1 is unavailable." }, () => {
    assert.ok(lua);
    const next = randomUint32(seed);

    const rounds = Array.from({ length: ROUNDS }, (_, round) => {
      const kind = CASES[round % CASES.length];
      const order = seasonClaimants(next, PLAYERS, PLAYERS.length);
      const [affected, fallback, other] = order;

      assert.ok(affected && fallback && other);
      const opened = 100 + next() % 60;
      const joined = opened + 1 + next() % 10;
      const left = opened + 31 + next() % 8;
      const disconnected = opened + 21 + next() % 8;
      const reconnected = opened + 50 + next() % 30;
      const interval = [0, 7200] as const;

      const changed = raider(affected, Match.value(kind).pipe(
        Match.withReturnType<readonly [number, number]>(),
        Match.when("join", () => [joined, 7200]),
        Match.when("leave", () => [0, left]),
        Match.orElse(() => interval),
      ));

      const member = kind === "disconnect" ? { ...changed, online: [[0, disconnected], [reconnected, 7200]] as const } : changed;
      const group = [member, raider(fallback), raider(other)];
      const slot = `item-${round}`;
      const item = drop(slot, "ordinary", [affected, fallback, other].map(id => click(id, "main", opened + 20)));
      const boss = batch(`boss-${round}`, [item], opened);
      const firstGive = opened + 40;
      const lastGive = kind === "disconnect" ? reconnected + 1 : firstGive;
      const actions = kind === "disconnect" ? [give(slot, firstGive), give(slot, lastGive)] : boss.actions;
      const session = raid(`seed ${seed}, raid ${round}, ${kind}`, group, [{ ...boss, actions }], interval);
      const guild = [...order, ...session.officers];
      const rows = guild.map((id, index) => ({ member: id, turn: index + 1, credit: credit(0n) }));
      const scenario: Scenario = { id: session.id, members: guild.map(id => guildMember(id)), seasons: [season("old", rows)], steps: [session] };
      const [input] = raidInputs(scenario);

      assert.ok(input);

      const pending = kind === "join" ? [] : raidInputs({ ...scenario, steps: [{
        ...session, actual: [0, kind === "leave" ? left : firstGive + 1], completed: false,
        batches: [{ ...boss, actions: kind === "leave" ? [] : [give(slot, firstGive)] }],
      }] });

      return { input, pending, kind, slot, affected, winner: kind === "disconnect" ? affected : fallback, lastGive };
    });

    const results = runAddon(lua, rounds.map(({ input }) => input));
    const pending = rounds.flatMap(({ pending, affected, slot }) => pending.map(input => ({ input, affected, slot })));

    for (const [index, result] of runAddon(lua, pending.map(({ input }) => input)).entries()) {
      const { input, affected, slot } = pending[index] ?? assert.fail("Missing raid before delivery.");
      const preview = result.slots[slot];

      assert.equal(preview?.status, "pending", input.raid.id);
      assert.equal(preview.selection?.winner, affected, input.raid.id);
      assert.deepEqual(preview.selection, input.expected.slots[slot]?.selection, input.raid.id);
      assert.equal(result.outbox.some(event => event["kind"] === "given"), false, input.raid.id);
      assert.deepEqual(result.book, input.expected.book, input.raid.id);
    }

    for (const [index, { input, kind, slot, affected, winner, lastGive }] of rounds.entries()) {
      const context = input.raid.id;
      const result = results[index] ?? assert.fail(context);
      const decision = result.slots[slot];

      assert.equal(decision?.status, "delivered", context);
      assert.equal(decision.selection?.winner, winner, context);
      assert.deepEqual(decision.selection, input.expected.slots[slot]?.selection, context);
      assert.deepEqual(result.book, input.expected.book, context);
      assert.deepEqual(result.outbox.flatMap(event => event["kind"] === "given" ? [event["at"]] : []), [epoch + lastGive], context);

      if (kind === "join") assert.ok(decision.exclusions.includes(`${affected}:absent-at-kill`), context);

      if (kind !== "disconnect") {
        assert.equal(decision.selection?.changes.some(({ before }) => before.member === affected), false, context);
        assert.equal(result.book.ordinary.find(({ member }) => member === affected)?.credit, "0/1", context);
      }
    }
  });
}
