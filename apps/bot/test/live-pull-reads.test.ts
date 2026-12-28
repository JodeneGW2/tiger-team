import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { makeBossStrategy, parseStoredStrategy } from "@tiger/core/boss-strategy";
import { livePullTools } from "../src/live-pull-tools.ts";
import { readCooldownTimeline } from "../src/warcraftlogs-live.ts";
import { cacheGet, cachePut, readFight, wclRuntime } from "../src/warcraftlogs-reads.ts";
import { boundTools } from "./bound-tools.ts";
import { run } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, FIGHTS, NOW, OTHER_CODE, QUOTA, REPORT_START, fixture, testFight, reportBody, tableBody, type Json } from "./warcraftlogs-fixture.ts";
import { call, liveWcl, pinned, withPinned } from "./live-pull-fixture.ts";

test("a late cache write cannot replace the next minute's fight list", async () => {
  const f = fixture();
  const fake = new FakeWcl();
  const older = await run(f.db, wclRuntime(ENV_SECRETS, fake.fetch, NOW, { pinned: CODE }));
  const newer = await run(f.db, wclRuntime(ENV_SECRETS, fake.fetch, new Date(older.nowMs + 60_000).toISOString(), { pinned: CODE }));
  await run(f.db, cachePut(newer, CODE, "fights", [1, 2], 300));
  await run(f.db, cachePut(older, CODE, "fights", [1], 300));
  assert.deepEqual(await run(f.db, cacheGet(newer, CODE, "fights", { parse: Schema.decodeUnknownSync(Schema.Array(Schema.Finite)) })), [1, 2]);
});

const START = 600_000;

const fake = () => liveWcl();

const table = (body: Json) => ({ reportData: { report: { table: body } }, rateLimitData: QUOTA });

const lastTable = (wcl: FakeWcl) => wcl.calls.filter(item => item.operation === "FightTable").at(-1);

function compareNight() {
  const f = fixture();
  const older = "2026-12-07T02:00:00Z";
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, ?, '2026-12-07T04:00:00Z', 'Hyjal Summit', 20, 'done')").run(older);
  f.database.prepare("INSERT INTO raid_wcl_reports VALUES (2, ?, 'discovered', 'test', ?)").run(OTHER_CODE, older);

  const fights = [
    ...FIGHTS.slice(0, 3),
    testFight(6, 601, "Rage Winterchill", false, 1_200, 100, 60),
    ...FIGHTS.slice(3),
    testFight(7, 601, "Rage Winterchill", false, 2_200, 180, 20),
  ];

  const wcl = fake()
    .on("ReportFights", args => ({ reportData: { report: args["code"] === CODE ? reportBody(CODE, { fights }) : reportBody(OTHER_CODE, {
      start: Date.parse(older), end: Date.parse(older) + 3_600_000,
      fights: [testFight(10, 601, "Rage Winterchill", false, 600, 180, 2), testFight(11, 601, "Rage Winterchill", true, 900, 150, 0)],
    }) }, rateLimitData: QUOTA }))
    .on("FightAbilityTable", args => table({ data: { entries: args["kind"] === "Casts" ? [{ name: "Tranquility", guid: 740, total: 1 }] : [{ name: "Fire Nova", guid: 31_944, total: Number(args["fight"]) * 100 }] } }))
    .on("FightEvents", args => ({ reportData: { report: { events: { data: [{ timestamp: Number(args["from"]) + Number(args["fight"]) * 10_000, type: "cast", sourceID: 11, abilityGameID: 740 }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }))
    .on("FightTable", args => {
      const id = Number(args["fight"]);
      const start = fights.find(fight => fight.id === id)?.startTime ?? 900_000;

      if (args["kind"] === "Deaths") return table({ data: { entries: [
        { name: "Fennic", type: "Druid", deathTime: start + id * 1_000, killingBlow: { name: "Fire Nova", guid: 31_944 } },
        ...(id === 6 ? [{ name: "Tarnel", deathTime: start + 10_000, killingBlow: { name: "Melee" } }] : []),
      ] } });

      if (args["kind"] === "DamageDone") return table({ data: { entries: [
        { name: "Rage Winterchill", type: "Boss", total: id * 2_000 }, { name: "Ice Wisp", type: "NPC", total: id * 1_000 }, { name: "Tarnel", type: "Warlock", total: 5_000 },
      ] } });

      return table(tableBody(String(args["kind"]), id));
    });

  return { f, wcl };
}

test("one comparison reads the previous, best prior and best linked pull and caches their data", async () => {
  const { f, wcl } = compareNight();

  const tools = await pinned(f, wcl, 1, 4, new Date(REPORT_START + 2_100_000).toISOString());
  const result = await call(tools, "compare_earlier", { baseline: "pulls" });
  const baselines = Schema.decodeUnknownSync(Schema.Array(looseStruct({ kinds: Schema.Array(Schema.String), fight: Schema.Finite, left: Schema.NullOr(Schema.Finite) })))(result["baselines"]);

  assert.equal(result["status"], "ok");
  assert.deepEqual(baselines.map(row => [row.kinds, row.fight, row.left]), [[['previous'], 6, 60], [['bestTonight'], 3, 12.2], [['bestEarlier'], 11, 0]]);
  assert.deepEqual(baselines[0]?.["delta"], { left: -60, seconds: 152, deaths: -1, firstAt: -2, bossDps: -88, addsDps: -44,
    taken: [{ ability: "Fire Nova", id: 31_944, takenPerSecond: 1.6, delta: -4.4 }], heals: [{ spell: "Tranquility", count: 0, seconds: -20 }] });
  assert.equal(baselines[0]?.["addsDps"], 60);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ addsDps: Schema.Finite }))(result["current"]).addsDps, 16);
  assert.deepEqual(baselines[2]?.["first"], [{ who: "Fennic", by: "Fire Nova", id: 31_944, at: 11 }]);
  assert.equal(baselines[2]?.["date"], "2026-12-06");
  const calls = wcl.calls.length;

  assert.equal(calls, 32, "only the selected pulls use detail reads, with one actor read for each report");
  assert.deepEqual(await call(tools, "compare_earlier", { baseline: "pulls" }), result);
  assert.equal(wcl.calls.length, calls);

  const nextTools = await pinned(f, wcl, 1, 7, new Date(REPORT_START + 2_500_000).toISOString());
  const next = await call(nextTools, "compare_earlier", { baseline: "pulls" });
  const nextCalls = wcl.calls.slice(calls);

  assert.equal(next["status"], "ok");
  assert.ok(nextCalls.some(call => call.variables["fight"] === 7));
  assert.deepEqual(nextCalls.flatMap(call => {
    const fight = call.variables["fight"];

    return fight === undefined || fight === 7 ? [] : [fight];
  }), [], "The next pull uses the cached details of the baseline pulls");
  assert.deepEqual(wcl.unexpected, []);

  const early = await call(tools, "compare_earlier", { baseline: "pulls", fight: 3 });
  const earlyBaselines = Schema.decodeUnknownSync(Schema.Array(looseStruct({ kinds: Schema.Array(Schema.String), fight: Schema.Finite })))(early["baselines"]);

  assert.deepEqual(earlyBaselines.map(row => [row.kinds, row.fight]), [[['previous', 'bestTonight'], 2], [['bestEarlier'], 11]]);
});

type PendingRead = { readonly release: () => void; readonly operation: string };

async function readWaves(pending: PendingRead[], run: () => Promise<void>): Promise<string[][]> {
  const seen: string[][] = [];
  let done = false;
  const result = run().finally(() => { done = true; });

  while (!done) {
    await new Promise(resolve => setImmediate(resolve));

    if (pending.length === 0) continue;
    const wave = pending.splice(0);
    seen.push(wave.map(item => item.operation).sort());
    wave.forEach(item => item.release());
  }

  await result;

  return seen;
}

test("one comparison starts the reads of every baseline together", async () => {
  const { f, wcl } = compareNight();
  const pending: PendingRead[] = [];

  const gated: typeof fetch = async (input, init) => {
    await new Promise<void>(release => pending.push({ release, operation: String(input) }));

    return wcl.fetch(input, init);
  };

  const tools = boundTools(f.db, await run(f.db, Effect.map(wclRuntime(ENV_SECRETS, gated, new Date(REPORT_START + 2_100_000).toISOString(), { pinned: CODE }), rt => livePullTools(rt, 1, 4))));
  const seen = await readWaves(pending, async () => assert.equal((await call(tools, "compare_earlier", { baseline: "pulls" }))["status"], "ok"));
  const waves = seen.length;
  const widest = Math.max(...seen.map(wave => wave.length));

  assert.equal(wcl.calls.length, 32, "the same reads as one after the other");
  assert.ok(waves <= 5, `${waves} waves`);
  assert.ok(widest >= 8, `${widest} reads at once`);
});

test("a first pull with no linked baseline needs only report metadata", async () => {
  const wcl = fake();
  const tools = await pinned(fixture(), wcl, 1, 2);
  const result = await call(tools, "compare_earlier", { baseline: "pulls" });

  assert.equal(result["status"], "ok");
  assert.deepEqual(result["baselines"], []);
  assert.deepEqual(wcl.calls.map(call => call.operation), ["ReportFights"]);
});

test("the night trend lists each ended boss pull, oldest first, with the deaths, the first death and the top killer", async () => {
  const wcl = fake();
  const tools = await pinned(fixture(), wcl, 1, 2);
  const all = await call(tools, "night_trend");
  const rows = Schema.decodeUnknownSync(Schema.Array(looseStruct({ fight: Schema.Finite, pull: Schema.Finite, result: Schema.String, left: Schema.NullOr(Schema.Finite) })))(all["pulls"]);

  assert.equal(all["status"], "ok");
  assert.deepEqual(rows.map(row => [row.fight, row.pull, row.result, row.left]), [[2, 1, "wipe", 31.4], [3, 2, "wipe", 12.2], [4, 3, "kill", 0], [5, 1, "kill", 0]]);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Array(Schema.Json))(all["pulls"])[0], { pull: 1, fight: 2, boss: "Rage Winterchill", result: "wipe", left: 31.4, seconds: 180, deaths: 3, first: { who: "Garrick", by: "Fire Nova", at: 40 }, top: { ability: "Fire Nova", deaths: 2 } });

  const one = await call(tools, "night_trend", { boss: "anetheron" });

  assert.deepEqual(Schema.decodeUnknownSync(Schema.Array(looseStruct({ boss: Schema.String })))(one["pulls"]).map(row => row.boss), ["Anetheron"]);
  assert.equal(wcl.count("FightTable"), 4, "four death tables; the second call reads them from the cache");
  assert.ok("error" in await call(tools, "night_trend", { boss: "" }));
});

test("night_trend discloses a capped history without loading extra death tables", async () => {
  const fights = Array.from({ length: 18 }, (_, i) => testFight(i + 1, 601, "Rage Winterchill", false, 600 + i * 200, 180, 20));
  const wcl = fake().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights }) }, rateLimitData: QUOTA }));
  const trend = await call(await pinned(fixture(), wcl, 1, 18), "night_trend");

  assert.equal(trend["totalPulls"], 18);
  assert.equal(trend["truncated"], true);
  assert.equal(trend["status"], "partial");
  assert.equal(Schema.decodeUnknownSync(Schema.Array(looseStruct({ pull: Schema.Finite })))(trend["pulls"])[0]?.pull, 7);
  assert.equal(wcl.count("FightTable"), 12);
});

test("a death table that cannot be read leaves the deaths of that pull null and makes the trend partial", async () => {
  const wcl = fake().on("FightTable", variables => variables["fight"] === 3 ? new Response("bad", { status: 503 }) : table(tableBody(String(variables["kind"]), Number(variables["fight"]))));
  const trend = await call(await pinned(fixture(), wcl, 1, 2), "night_trend", { boss: "Rage Winterchill" });
  const pulls = Schema.decodeUnknownSync(Schema.Array(looseStruct({ fight: Schema.Finite, deaths: Schema.NullOr(Schema.Finite), first: Schema.Json })))(trend["pulls"]);

  assert.equal(trend["status"], "partial");
  assert.deepEqual(pulls.map(row => [row.fight, row.deaths]), [[2, 3], [3, null], [4, 3]]);
  assert.equal(pulls[1]?.first, null);
});

test("the first death comes from the timestamp when the log gives no death time", async () => {
  const start = 600_000;

  const wcl = fake().on("FightTable", () => table({ data: { entries: [
    { name: "Nix", timestamp: start + 95_000, killingBlow: { name: "Fire Nova" } },
    { name: "Garrick", timestamp: start + 40_000, killingAbility: { name: "Melee" } },
  ] } }));

  const trend = await call(await pinned(fixture(), wcl, 1, 2), "night_trend", { boss: "Rage Winterchill" });
  const [pull] = Schema.decodeUnknownSync(Schema.Array(looseStruct({ first: Schema.Json })))(trend["pulls"]);

  assert.deepEqual(pull?.first, { who: "Garrick", by: "Melee", at: 40 });
});

test("the boss strategy is the live plan for this boss, the newest confirmed one, as capped text, with no mention", async () => {
  const f = fixture();
  const body = (line: string) => ({ phases: [{ name: "Phase 1", lines: [line] }], cooldowns: [{ when: "Second spike", player: "Tamsin", ability: "Tranquility" }], pull_check: { buffs: [], consumables: [], resistances: [] } });

  for (const [line, thread] of [["An older plan", "700000000000000001"], ["Kill the adds first @everyone", "700000000000000002"]] as const) {
    const made = makeBossStrategy("Rage Winterchill", body(line));

    if (!made.ok) throw new Error(made.error);
    const draft = await run(f.db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: thread, draftedBy: "400000000000000001", now: NOW })));
    assert.equal(await run(f.db, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "400000000000000001", NOW, draft.strategy))), "done");
  }

  const tools = await pinned(f, fake(), 1, 2);
  const plan = await call(tools, "boss_strategy");

  assert.equal(plan["status"], "ok");
  assert.equal("night" in plan, false, "a plan holds for every raid");
  assert.equal(plan["boss"], "Rage Winterchill");
  assert.match(String(plan["text"]), /^## Phase 1\n- Kill the adds first everyone\nCD: Second spike \| Tamsin \| Tranquility/u);
  assert.deepEqual(await call(tools, "boss_strategy", { boss: "Anetheron" }), { status: "none", boss: "Anetheron" });
  assert.equal((await call(tools, "boss_strategy", { boss: "  rage   WINTERCHILL " }))["status"], "ok", "the boss key ignores case and spaces");

  const long = fixture();
  const lines = (from: number) => Array.from({ length: 9 }, (_, index) => `${String(from + index).padStart(2, "0")} ${"x".repeat(180)}`);
  const made = parseStoredStrategy({ v: 1, boss: "Anetheron", phases: [{ name: "One", lines: lines(0) }, { name: "Two", lines: lines(10) }], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } });

  if (!made.ok) throw new Error(made.error);
  const draft = await run(long.db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: "700000000000000003", draftedBy: "400000000000000001", now: NOW })));
  await run(long.db, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "400000000000000001", NOW, draft.strategy)));

  const longText = String((await call(await pinned(long, fake(), 1, 5), "boss_strategy"))["text"]);

  assert.ok(longText.length > 3_000, "the complete allowed strategy text is returned without a 3,000-char cap");
  assert.equal(longText.includes("18 "), true);
});

function cooldownWcl(extra: { readonly healing?: Json; readonly buffs?: Json } = {}): FakeWcl {
  return fake()
    .on("FightAbilityTable", () => table({ data: { entries: [
      { name: "Flash Heal", guid: 2_061, total: 40 }, { name: "Divine Hymn", guid: 64_843, total: 1 }, { name: "Rebirth", guid: 26_994, total: 2 }, { name: "Power Infusion", guid: 10_060, total: 0 }, { name: "Soulstone", guid: 20_707, total: 1 },
    ] } }))
    .on("FightEvents", () => ({ reportData: { report: { events: { data: [
      { timestamp: START + 95_000, type: "cast", sourceID: 13, abilityGameID: 64_843 },
      { timestamp: START + 120_040, type: "cast", sourceID: 12, abilityGameID: 26_994 },
    ], nextPageTimestamp: null } } }, rateLimitData: QUOTA }))
    .on("FightTable", variables => table(Match.value(variables["kind"]).pipe(
      Match.when("Healing", () => extra.healing ?? { data: { entries: [] } }),
      Match.when("Buffs", () => extra.buffs ?? { data: { auras: [] } }),
      Match.orElse(() => ({ data: { entries: [] } })),
    )));
}

test("the cooldown timeline gives who cast which listed spell and when, with the spell id, from one filtered event read", async () => {
  const wcl = cooldownWcl();
  const read = await withPinned(fixture(), wcl, rt => readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.deepEqual(read.data.uses, [
    { who: "Hesper", spell: "Divine Hymn", id: 64_843, kind: "heal", t: 95, seen: "cast" },
    { who: "Garrick", spell: "Rebirth", id: 26_994, kind: "bres", t: 120, seen: "cast" },
  ]);
  assert.equal(read.status, "ok");

  const events = wcl.calls.filter(item => item.operation === "FightEvents");

  assert.equal(events.length, 1);
  assert.equal(events[0]?.variables["kind"], "Casts");
  assert.equal(events[0]?.variables["filter"], "type = \"cast\" and ability.id in (64843,26994,20707)", "only the listed spells that the casts table has (a Soulstone name counts by its prefix); the ids come from the table");
  assert.match(events[0]?.query ?? "", /limit: 100, filterExpression: \$filter\)/u);
});

test("a cooldown that only the healing or the buffs table shows is listed with no time, a cast is not listed twice, and a complete read is kept", async () => {
  const healing = { data: { entries: [
    { name: "Tamsin", type: "Druid", abilities: [{ name: "Rejuvenation", total: 24_520 }, { name: "Tranquility", guid: 740, total: 6_946 }] },
    { name: "Hesper", type: "Priest", abilities: [{ name: "Divine Hymn", guid: 64_843, total: 12_000 }] },
  ] } };

  const buffs = { data: { auras: [{ name: "Pain Suppression", guid: 33_206, totalUses: 1 }, { name: "Divine Hymn", guid: 64_843, totalUses: 10 }, { name: "Well Fed", totalUses: 20 }] } };
  const wcl = cooldownWcl({ healing, buffs });
  const f = fixture();
  const rt = await run(f.db, wclRuntime(ENV_SECRETS, wcl.fetch, NOW, { pinned: CODE }));
  const read = await run(f.db, readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.deepEqual(read.data.uses, [
    { who: "Hesper", spell: "Divine Hymn", id: 64_843, kind: "heal", t: 95, seen: "cast" },
    { who: "Garrick", spell: "Rebirth", id: 26_994, kind: "bres", t: 120, seen: "cast" },
    { who: null, spell: "Pain Suppression", id: 33_206, kind: "heal", t: null, seen: "buffs" },
    { who: "Tamsin", spell: "Tranquility", id: 740, kind: "heal", t: null, seen: "healing" },
  ]);
  assert.equal(read.status, "ok");

  const again = await run(f.db, readCooldownTimeline(rt, 1, 2));

  assert.ok("data" in again);
  assert.deepEqual(again.data.uses, read.data.uses);
  assert.equal(wcl.count("FightEvents"), 1, "the second read comes from the cache");
});

test("with no listed spell in the casts there is no event read", async () => {
  const none = cooldownWcl().on("FightAbilityTable", () => table({ data: { entries: [{ name: "Flash Heal", guid: 2_061, total: 40 }] } }));
  const read = await withPinned(fixture(), none, rt => readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.deepEqual(read.data.uses, []);
  assert.equal(read.status, "ok");
  assert.match(read.notes.join(" "), /as far as the log shows/u);
  assert.equal(none.count("FightEvents"), 0);
});

const HEALING = { data: { entries: [{ name: "Tamsin", type: "Druid", abilities: [{ name: "Tranquility", guid: 740, total: 6_946 }] }] } };

const TRANQUILITY = { who: "Tamsin", spell: "Tranquility", id: 740, kind: "heal", t: null, seen: "healing" };

test("when the events cannot be read, the healing and buffs rows are still given, as a partial read that is not kept", async () => {
  const down = cooldownWcl({ healing: HEALING }).on("FightEvents", () => new Response("bad", { status: 503 }));
  const f = fixture();
  const rt = await run(f.db, wclRuntime(ENV_SECRETS, down.fetch, NOW, { pinned: CODE }));
  const read = await run(f.db, readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.equal(read.status, "partial");
  assert.deepEqual(read.data.uses, [TRANQUILITY]);
  assert.match(read.notes.join(" "), /cast events could not be read/u);

  await run(f.db, readCooldownTimeline(rt, 1, 2));
  assert.equal(down.count("FightEvents"), 2, "a partial read is read again");
});

test("when the casts table cannot be read, the other tables are still given, and when no table can be read the read is refused", async () => {
  const noTable = cooldownWcl({ healing: HEALING }).on("FightAbilityTable", () => new Response("bad", { status: 503 }));
  const read = await withPinned(fixture(), noTable, rt => readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.equal(read.status, "partial");
  assert.deepEqual(read.data.uses, [TRANQUILITY]);
  assert.equal(noTable.count("FightEvents"), 0);

  const nothing = cooldownWcl().on("FightAbilityTable", () => new Response("bad", { status: 503 })).on("FightTable", () => new Response("bad", { status: 503 }));
  assert.equal((await withPinned(fixture(), nothing, rt => readCooldownTimeline(rt, 1, 2))).status, "unavailable");
});

test("a listed spell that the casts table gives without a spell id makes the read partial and it is not kept", async () => {
  const wcl = cooldownWcl().on("FightAbilityTable", () => table({ data: { entries: [{ name: "Divine Hymn", total: 1 }, { name: "Rebirth", guid: 26_994, total: 2 }] } }));
  const f = fixture();
  const rt = await run(f.db, wclRuntime(ENV_SECRETS, wcl.fetch, NOW, { pinned: CODE }));
  const read = await run(f.db, readCooldownTimeline(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.equal(read.status, "partial");
  assert.match(read.notes.join(" "), /no spell id for Divine Hymn/u);
  assert.deepEqual(read.data.uses.map(use => use.spell), ["Rebirth"], "the cast of the spell that has an id is listed");

  await run(f.db, readCooldownTimeline(rt, 1, 2));
  assert.equal(wcl.count("FightAbilityTable"), 2, "a partial read is read again");
});

test("the cooldown tool answers as compact JSON with the spell id of each row", async () => {
  const tools = await pinned(fixture(), cooldownWcl(), 1, 2);
  const result = await call(tools, "cooldown_timeline");

  assert.deepEqual(Object.keys(result), ["status", "fight", "uses"]);
  assert.ok(Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.Finite })))(result["uses"]).every(row => row.id > 0));
});

test("the table read narrows the query with fixed words and whole numbers, and its rows carry the spell id", async () => {
  const wcl = fake().on("FightTable", () => table({ data: { entries: [{ name: "Fire Nova", guid: 31_944, type: 4, total: 450_000.4, hitCount: 30 }, { name: "Melee", guid: 1, total: 200_000, hitCount: 90 }] } }));
  const tools = await pinned(fixture(), wcl, 1, 2);
  const read = await call(tools, "wcl_table", { type: "DamageTaken", by: "ability" });

  assert.equal(read["status"], "ok");
  assert.deepEqual(read["rows"], [{ name: "Fire Nova", id: 31_944, total: 450_000, hits: 30 }, { name: "Melee", id: 1, total: 200_000, hits: 90 }]);
  assert.equal(read["count"], 2);
  assert.match(lastTable(wcl)?.query ?? "", /dataType: \$kind, viewBy: Ability\)/u);
  assert.equal(lastTable(wcl)?.variables["kind"], "DamageTaken");

  await call(tools, "wcl_table", { type: "DamageDone", enemies: true, by: "target", source: 12, ability: 31_944, from: 10, to: 20.5 });
  const query = lastTable(wcl)?.query ?? "";

  for (const part of ["hostilityType: Enemies", "viewBy: Target", "sourceID: 12", "abilityID: 31944", "startTime: 610000", "endTime: 620500"]) assert.ok(query.includes(part), part);
  assert.ok(!query.includes("targetID"), "an argument that was not given is not in the query");
});

test("aura rows give the uptime in seconds and as a share of the window, and a player row keeps the actor id", async () => {
  const wcl = fake().on("FightTable", variables => table(variables["kind"] === "Debuffs"
    ? { data: { auras: [{ name: "Sunder Armor", guid: 7_386, totalUptime: 90_000, totalUses: 12 }] } }
    : { data: { entries: [{ name: "Garrick", id: 12, type: "Warlock", total: 500, abilities: [{ name: "Fire Nova", guid: 31_944, total: 300 }, { name: "Dud", total: 0 }] }] } }));

  const tools = await pinned(fixture(), wcl, 1, 2);

  assert.deepEqual((await call(tools, "wcl_table", { type: "Debuffs", enemies: true }))["rows"], [{ name: "Sunder Armor", id: 7_386, uses: 12, uptime: 90, pct: 50 }]);
  assert.deepEqual((await call(tools, "wcl_table", { type: "DamageTaken" }))["rows"], [{ name: "Garrick", id: 12, type: "Warlock", total: 500, parts: [{ name: "Fire Nova", total: 300, id: 31_944 }] }]);
});

test("a death row has its time, its killing blow and the spell id of the blow", async () => {
  const wcl = fake().on("FightTable", () => table({ data: { entries: [{ name: "Garrick", id: 12, type: "Warlock", deathTime: START + 40_000, killingBlow: { name: "Fire Nova", guid: 31_944 } }] } }));
  const read = await call(await pinned(fixture(), wcl, 1, 2), "wcl_table", { type: "Deaths" });

  assert.deepEqual(read["rows"], [{ name: "Garrick", id: 12, type: "Warlock", at: 40, by: "Fire Nova", byId: 31_944 }]);
});

test("death events supply the time and killing ability when the table omits them", async () => {
  const wcl = fake()
    .on("FightTable", () => table({ data: { entries: [{ name: "Garrick", id: 12, type: "Warlock" }] } }))
    .on("FightEvents", () => ({ reportData: { report: { events: { data: [
      { timestamp: START + 40_300, type: "death", targetID: 12, targetIsFriendly: true, killingAbility: { name: "Fire Nova", guid: 31_944 } },
    ], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));

  const tools = await pinned(fixture(), wcl, 1, 2);
  const result = await call(tools, "deaths_recap");

  assert.deepEqual(result["deaths"], [{ name: "Garrick", class: "Warlock", atSeconds: 40.3, killedBy: "Fire Nova", killedById: 31_944, lastHits: null }]);
});

test("interrupt and dispel tables return the counts inside their nested spell entries", async () => {
  const wcl = fake().on("FightTable", args => table({ data: { entries: [{ name: "Total", entries: args["kind"] === "Interrupts" ? [
    { name: "Frost Bolt", id: 104, spellsBegun: 9, spellsCompleted: 2, spellsInterrupted: 7, details: [{ name: "Fennic", id: 11, total: 5 }, { name: "Tarnel", id: 12, total: 2 }] },
  ] : [
    { name: "Curse of Weakness", id: 702, total: 4, details: [{ name: "Fennic", id: 11, total: 4 }] },
  ] }] } }));

  const tools = await pinned(fixture(), wcl, 1, 2);

  const interrupts = await call(tools, "wcl_table", { type: "Interrupts" });
  const dispels = await call(tools, "wcl_table", { type: "Dispels" });

  assert.deepEqual(interrupts["rows"], [
    { name: "Fennic", id: 11, total: 5, parts: [{ name: "Frost Bolt", total: 5 }] },
    { name: "Tarnel", id: 12, total: 2, parts: [{ name: "Frost Bolt", total: 2 }] },
  ]);
  assert.equal(interrupts["total"], 7);
  assert.deepEqual(dispels["rows"], [
    { name: "Fennic", id: 11, total: 4, parts: [{ name: "Curse of Weakness", total: 4 }] },
  ]);
  assert.equal(dispels["total"], 4);
  const limited = await call(tools, "wcl_table", { type: "Interrupts", limit: 1 });

  assert.equal(limited["count"], 2);
  assert.equal(limited["total"], 7);
  assert.deepEqual(limited["rows"], [{ name: "Fennic", id: 11, total: 5, parts: [{ name: "Frost Bolt", total: 5 }] }]);
  assert.equal(wcl.count("FightTable"), 2);
});

test("a selected debuff groups its applications and stacks by recipient", async () => {
  const wcl = fake()
    .on("FightTable", () => table({ data: { auras: [] } }))
    .on("FightEvents", () => ({ reportData: { report: { events: { data: [
      { timestamp: START + 10_000, type: "applydebuff", sourceID: 40, targetID: 11, abilityGameID: 49311 },
      { timestamp: START + 20_000, type: "applydebuffstack", sourceID: 40, targetID: 11, abilityGameID: 49311, stack: 2 },
      { timestamp: START + 25_000, type: "removebuff", sourceID: 40, targetID: 11, abilityGameID: 49311 },
      { timestamp: START + 30_000, type: "removedebuff", sourceID: 40, targetID: 11, abilityGameID: 49311 },
      { timestamp: START + 150_000, type: "applydebuff", sourceID: 40, targetID: 12, abilityGameID: 49311 },
    ], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));

  const f = fixture();
  const tools = await pinned(f, wcl, 1, 2);
  const tool = tools.find(item => item.definition.function.name === "wcl_table");
  assert.ok(tool);
  const args = JSON.stringify({ type: "Debuffs", by: "target", ability: 49311 });
  const fresh = await tool.run(args);
  const cached = await tool.run(args);

  assert.equal(fresh, JSON.stringify({
    status: "ok", fight: 2, type: "Debuffs", rows: [
      { name: "Garrick", id: 12, uses: 1, maxStacks: 1, uptime: 30, pct: 17 },
      { name: "Nix", id: 11, uses: 1, maxStacks: 2, uptime: 20, pct: 11 },
    ], count: 2,
  }));
  assert.equal(cached, JSON.stringify({
    status: "ok", rows: [
      { name: "Garrick", id: 12, uses: 1, uptime: 30, pct: 17, maxStacks: 1 },
      { name: "Nix", id: 11, uses: 1, uptime: 20, pct: 11, maxStacks: 2 },
    ], count: 2, fight: 2, type: "Debuffs",
  }));
  assert.match(wcl.calls.find(item => item.operation === "FightEvents")?.query ?? "", /abilityID: 49311/u);
});

test("cached tables keep the original field order with an absent or null total and no saved notes", async () => {
  const f = fixture();
  const effectRt = await run(f.db, wclRuntime(ENV_SECRETS, fake().fetch, NOW, { pinned: CODE }));
  const tool = boundTools(f.db, livePullTools(effectRt, 1, 2)).find(item => item.definition.function.name === "wcl_table");
  assert.ok(tool);
  await run(f.db, cachePut(effectRt, CODE, "x:2:Casts:::::::", { rows: [], count: 0 }, 60));
  await run(f.db, cachePut(effectRt, CODE, "x:v3:2:Interrupts:::::::", { rows: [], count: 0, total: null }, 60));

  assert.equal(await tool.run('{"type":"Casts"}'), '{"status":"ok","rows":[],"count":0,"fight":2,"type":"Casts"}');
  assert.equal(await tool.run('{"type":"Interrupts"}'), '{"status":"ok","rows":[],"count":0,"total":null,"fight":2,"type":"Interrupts"}');
});

test("the table read caps its rows, caches by argument, and refuses a shape that it does not know", async () => {
  const many = Array.from({ length: 20 }, (_, index) => ({ name: `Player ${index}`, id: index, total: 100 - index }));
  const wcl = fake().on("FightTable", () => table({ data: { entries: many } }));
  const tools = await pinned(fixture(), wcl, 1, 2);
  const rowCount = async (args: Readonly<Record<string, Json>>) => Schema.decodeUnknownSync(Schema.Array(Schema.Json))((await call(tools, "wcl_table", args))["rows"]).length;

  assert.equal(await rowCount({ type: "DamageDone" }), 15, "15 rows by default");
  assert.equal(await rowCount({ type: "DamageDone", limit: 3 }), 3);
  assert.equal(await rowCount({ type: "DamageDone", limit: 30 }), 20);
  assert.equal((await call(tools, "wcl_table", { type: "DamageDone" }))["count"], 20);
  assert.equal(wcl.count("FightTable"), 1, "calls with the same arguments read once");

  await call(tools, "wcl_table", { type: "DamageDone", by: "source" });
  assert.equal(wcl.count("FightTable"), 2, "another argument is another read");

  const odd = fake().on("FightTable", () => table({ data: { something: [] } }));
  assert.equal((await call(await pinned(fixture(), odd, 1, 2), "wcl_table", { type: "Casts" }))["status"], "unavailable");
});

test("event pagination resumes at the exact millisecond", async () => {
  const wcl = fake().on("FightEvents", () => ({ reportData: { report: { events: { data: [], nextPageTimestamp: START + 12_360 } } }, rateLimitData: QUOTA }));
  const tools = await pinned(fixture(), wcl, 1, 2);
  const page = await call(tools, "wcl_events", { type: "Debuffs" });
  assert.equal(page["next"], 12.36);
  await call(tools, "wcl_events", { type: "Debuffs", from: page["next"] });
  assert.equal(wcl.calls.filter(item => item.operation === "FightEvents")[1]?.variables["from"], START + 12_360);
});

test("the event read gives names, spell ids and times, keeps the names, and says where the next page starts", async () => {
  const wcl = fake().on("FightEvents", variables => ({ reportData: { report: { events: { data: [
    { timestamp: START + 12_300, type: "applydebuff", sourceID: 40, targetID: 12, abilityGameID: 31_944, stack: 2 },
    { timestamp: START + 20_000, type: "damage", sourceID: -1, targetID: 11, abilityGameID: 101, amount: 1_234.6, unmitigatedAmount: 2_000 },
  ], nextPageTimestamp: Number(variables["from"]) + 60_000 } } }, rateLimitData: QUOTA }));

  const tools = await pinned(fixture(), wcl, 1, 2);
  const args = { type: "Debuffs", target: 12, filter: "type = \"applydebuff\"", from: 0, to: 30 };
  const read = await call(tools, "wcl_events", args);

  assert.equal(read["status"], "ok");
  assert.deepEqual(read["rows"], [
    { t: 12.3, type: "applydebuff", src: "Rage Winterchill", tgt: "Garrick", id: 31_944, stack: 2 },
    { t: 20, type: "damage", src: "environment", tgt: "Nix", id: 101, amount: 1_235, unmit: 2_000 },
  ]);
  assert.equal(read["next"], 60);

  const first = wcl.calls.find(item => item.operation === "FightEvents");

  assert.match(first?.query ?? "", /limit: 80, targetID: 12, filterExpression: \$filter\)/u);
  assert.equal(first?.variables["filter"], "type = \"applydebuff\"");
  assert.equal(first?.variables["from"], START);
  assert.equal(first?.variables["to"], START + 30_000);

  await call(tools, "wcl_events", args);
  await call(tools, "wcl_events", { type: "Casts", limit: 5 });
  assert.equal(wcl.count("FightEvents"), 2, "the same read comes from the cache");
  assert.equal(wcl.count("ReportActors"), 1, "the actors are read once");
  assert.match(wcl.calls.filter(item => item.operation === "FightEvents")[1]?.query ?? "", /limit: 5\)/u);
});

test("when the actors cannot be read the rows show ids and say so, and the read is not kept", async () => {
  const wcl = fake().on("ReportActors", () => new Response("bad", { status: 503 })).on("FightEvents", () => ({ reportData: { report: { events: { data: [{ timestamp: START + 1_000, type: "cast", sourceID: 12, abilityGameID: 5 }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));
  const tools = await pinned(fixture(), wcl, 1, 2);
  const read = await call(tools, "wcl_events", { type: "Casts" });

  assert.deepEqual(read["rows"], [{ t: 1, type: "cast", src: "#12", id: 5 }]);
  assert.equal(read["next"], null);
  assert.match(String(read["notes"]), /#id/u);
  await call(tools, "wcl_events", { type: "Casts" });
  assert.equal(wcl.count("FightEvents"), 2, "a read without names is read again");
});

test("the generic reads are optional: at 85% of the hour they stop and the pull card still reads", async () => {
  const wcl = fake().on("ReportFights", () => ({ reportData: { report: reportBody() }, rateLimitData: { ...QUOTA, pointsSpentThisHour: 850 } }));
  const tools = await pinned(fixture(), wcl, 1, 2);

  assert.equal((await call(tools, "wcl_table", { type: "Casts" }))["status"], "deferred");
  assert.equal((await call(tools, "wcl_events", { type: "Casts" }))["status"], "deferred");
  assert.equal(wcl.count("FightTable") + wcl.count("FightEvents"), 0, "no call was made");

  const card = await call(tools, "pull_card");

  assert.equal(card["status"], "partial", "the essential tables are read, the optional interrupts and dispels are not");
  assert.notEqual(card["deaths"], null);
  assert.equal(card["interrupts"], null);
});

test("the comparison takes the fight of any boss pull, and a bad fight is refused", async () => {
  const wcl = fake();
  const tools = await pinned(fixture(), wcl, 1, 2);

  assert.equal((await call(tools, "compare_earlier", { baseline: "last_week", fight: 5 }))["status"], "no_baseline");
  assert.equal((await call(tools, "compare_earlier", { baseline: "last_week", fight: 1 }))["status"], "no_such_fight", "trash is not a boss fight");
  assert.ok("error" in await call(tools, "compare_earlier", { baseline: "last_week", fight: 0 }));
});

test("an uptime longer than the window has no pct and says why, also from the cache", async () => {
  const wcl = fake().on("FightTable", () => table({ data: { auras: [{ name: "Curse", guid: 1, totalUptime: 400_000 }, { name: "Mark", guid: 2, totalUptime: 90_000 }] } }));
  const tools = await pinned(fixture(), wcl, 1, 2);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = await call(tools, "wcl_table", { type: "Debuffs", enemies: true });

    assert.deepEqual(read["rows"], [{ name: "Curse", id: 1, uptime: 400 }, { name: "Mark", id: 2, uptime: 90, pct: 50 }]);
    assert.match(String(read["notes"]), /longer than the window/u);
  }

  assert.equal(wcl.count("FightTable"), 1);
});

function gatedRuntime(f: ReturnType<typeof fixture>, wcl: FakeWcl, now: string) {
  const pending: PendingRead[] = [];

  const gated: typeof fetch = async (input, init) => {
    if (String(input).includes("oauth")) return wcl.fetch(input, init);
    const operation = String(JSON.parse(String(init?.body ?? "{}"))["operationName"]);
    await new Promise<void>(resolve => pending.push({ release: resolve, operation }));

    return wcl.fetch(input, init);
  };

  const tools = async (raidId: number, target: number) => boundTools(f.db, await run(f.db, Effect.map(wclRuntime(ENV_SECRETS, gated, now, { pinned: CODE }), rt => livePullTools(rt, raidId, target))));

  const waves = (run: () => Promise<void>) => readWaves(pending, run);

  return { tools, waves };
}

test("the intake timeline reads the ability names and the deaths while the damage events come in", async () => {
  const wcl = fake();
  const { tools, waves } = gatedRuntime(fixture(), wcl, new Date(REPORT_START + 2_100_000).toISOString());
  const seen = await waves(async () => assert.equal((await call(await tools(1, 4), "intake_timeline"))["status"], "ok"));

  assert.deepEqual(seen, [["ReportFights"], ["FightAbilityTable", "FightEvents", "FightTable"]]);
});

test("the event rows read the actor names together with the events", async () => {
  const wcl = fake();
  const { tools, waves } = gatedRuntime(fixture(), wcl, new Date(REPORT_START + 2_100_000).toISOString());
  const seen = await waves(async () => assert.equal((await call(await tools(1, 4), "wcl_events", { type: "Casts" }))["status"], "ok"));

  assert.deepEqual(seen, [["ReportFights"], ["FightEvents", "ReportActors"]]);
});

test("a pull that ended five minutes ago is read from the cache by the next analysis of a live night, and a chat read keeps the short life", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'x', ?)").run(CODE, NOW);
  const wcl = fake();
  const first = new Date(REPORT_START + 2_100_000).toISOString();
  const later = new Date(REPORT_START + 3_300_000).toISOString();

  const live = (now: string) => pinned(f, wcl, 1, 5, now);

  const chatFight = (now: string, section: "deaths" | "damage_taken") =>
    run(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, wcl.fetch, now), rt => readFight(rt, 1, 3, section)));

  await call(await live(first), "night_trend");
  assert.equal(wcl.count("FightTable"), 4);
  await call(await live(later), "night_trend");
  assert.equal(wcl.count("FightTable"), 5, "only the pull that had not ended at the first read is read again");

  assert.equal((await chatFight(later, "deaths")).status, "ok");
  assert.equal(wcl.count("FightTable"), 6, "chat refreshes the death table that live analysis saved twenty minutes ago");

  assert.equal((await chatFight(first, "damage_taken")).status, "ok");
  assert.equal((await chatFight(later, "damage_taken")).status, "ok");
  assert.equal(wcl.calls.filter(item => item.operation === "FightTable" && item.variables["kind"] === "DamageTaken").length, 2, "a chat read of a recent report still keeps its tables for five minutes");
});

test("intake_timeline marks incomplete event, ability, death, and display coverage partial without caching or filling unread zeroes", async () => {
  const now = new Date(REPORT_START + 2_100_000).toISOString();

  let pageCalls = 0;

  const failedSecond = fake().on("FightEvents", () => {
    pageCalls += 1;

    return pageCalls === 1
      ? { reportData: { report: { events: { data: [{ timestamp: START + 5_000, type: "damage", abilityGameID: 31_944, amount: 2_000 }], nextPageTimestamp: START + 20_000 } } }, rateLimitData: QUOTA }
      : new Response("bad", { status: 503 });
  });

  const fFailed = fixture();
  const rFailed = await call(await pinned(fFailed, failedSecond, 1, 2, now), "intake_timeline");
  assert.equal(rFailed["status"], "partial");
  assert.deepEqual(rFailed["bucketsK"], [2, 0]);
  assert.equal(fFailed.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope LIKE 'intake:%'").get()?.["n"], 0);

  const stuckCursor = fake().on("FightEvents", () => ({
    reportData: { report: { events: { data: [], nextPageTimestamp: START } } },
    rateLimitData: QUOTA,
  }));

  const fStuck = fixture();
  const rStuck = await call(await pinned(fStuck, stuckCursor, 1, 2, now), "intake_timeline");
  assert.equal(rStuck["status"], "partial");
  assert.deepEqual(rStuck["bucketsK"], []);
  assert.doesNotMatch(String(rStuck["notes"]), /no damage taken events/u);
  assert.match(String(rStuck["notes"]), /cursor/u);

  const partialEmpty = fake().on("FightEvents", () => Response.json({
    data: { reportData: { report: { events: { data: [], nextPageTimestamp: null } } } },
    errors: [{ message: "partial" }],
  }));

  const fPartialEmpty = fixture();
  const rPartialEmpty = await call(await pinned(fPartialEmpty, partialEmpty, 1, 2, now), "intake_timeline");
  assert.equal(rPartialEmpty["status"], "partial");
  assert.deepEqual(rPartialEmpty["bucketsK"], []);
  assert.doesNotMatch(String(rPartialEmpty["notes"]), /no damage taken events/u);
  assert.equal(fPartialEmpty.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope LIKE 'intake:%'").get()?.["n"], 0);

  const missingAmount = fake().on("FightEvents", () => ({
    reportData: {
      report: {
        events: {
          data: [
            { timestamp: START + 5_000, type: "damage", abilityGameID: 31_944, amount: null },
            { timestamp: START + 25_000, type: "damage", abilityGameID: 31_944, amount: 2_000 },
          ],
          nextPageTimestamp: null,
        },
      },
    },
    rateLimitData: QUOTA,
  }));

  const rMissingAmount = await call(await pinned(fixture(), missingAmount, 1, 2, now), "intake_timeline");
  assert.equal(rMissingAmount["status"], "partial");
  assert.deepEqual(rMissingAmount["bucketsK"], []);
  assert.match(String(rMissingAmount["notes"]), /amount/u);
  assert.doesNotMatch(String(rMissingAmount["notes"]), /no damage taken events/u);

  const partialAbilities = fake().on("FightAbilityTable", () => Response.json({
    data: { reportData: { report: { table: { data: { entries: [{ name: "Fire Nova", guid: 31_944, total: 1000 }] } } } } },
    errors: [{ message: "partial" }],
  }));

  const fAbil = fixture();
  const rAbil = await call(await pinned(fAbil, partialAbilities, 1, 2, now), "intake_timeline");
  assert.equal(rAbil["status"], "partial");
  assert.match(String(rAbil["notes"]), /ability/iu);
  assert.equal(fAbil.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope LIKE 'intake:%'").get()?.["n"], 0);

  const manyDeaths = Array.from({ length: 45 }, (_, index) => ({ name: `Player${index}`, deathTime: START + (index + 1) * 1_000, killingBlow: { name: "Fire Nova" } }));
  const truncDeaths = fake().on("FightTable", () => table({ data: { entries: manyDeaths } }));
  const rTruncDeaths = await call(await pinned(fixture(), truncDeaths, 1, 2, now), "intake_timeline");
  assert.equal(rTruncDeaths["status"], "partial");
  assert.match(String(rTruncDeaths["notes"]), /truncated|10/iu);

  const longFight = [testFight(2, 601, "Rage Winterchill", false, 600, 1_300, 20)];
  const longWcl = fake().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights: longFight }) }, rateLimitData: QUOTA }));
  const fLong = fixture();
  const rLong = await call(await pinned(fLong, longWcl, 1, 2, now), "intake_timeline");
  assert.equal(rLong["status"], "partial");
  assert.equal(Schema.decodeUnknownSync(Schema.Array(Schema.Finite))(rLong["bucketsK"]).length, 120);
  assert.match(String(rLong["notes"]), /120/u);
  assert.equal(fLong.database.prepare("SELECT COUNT(*) AS n FROM wcl_report_cache WHERE scope LIKE 'intake:%'").get()?.["n"], 0);

  const fOldCache = fixture();
  const rtOld = await run(fOldCache.db, wclRuntime(ENV_SECRETS, fake().fetch, now, { pinned: CODE }));
  await run(fOldCache.db, cachePut(rtOld, CODE, "intake:2", { body: { totalTaken: 999, averagePerSecond: 9, bucketsK: [9], spikes: [], deaths: [] }, notes: [] }, 3_600));
  const freshWcl = fake();
  const rFresh = await call(await pinned(fOldCache, freshWcl, 1, 2, now), "intake_timeline");
  assert.equal(rFresh["status"], "ok");
  assert.ok(freshWcl.count("FightEvents") > 0, "legacy intake:2 cache key is ignored");
  assert.notEqual(rFresh["totalTaken"], 999);
});
