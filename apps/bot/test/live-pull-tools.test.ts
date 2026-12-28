import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { LIVE_PULL_TOOL_NAMES, LivePull, pullCard, type LiveReads } from "../src/capabilities/live-pull.ts";
import type { PullCard } from "../src/capabilities/log-results.ts";
import { livePullTools } from "../src/live-pull-tools.ts";
import { readDeathRecaps, readIntake } from "../src/warcraftlogs-live.ts";
import { wclRuntime } from "../src/warcraftlogs-reads.ts";
import { boundTools } from "./bound-tools.ts";
import { run, runCapability } from "./run-effect.ts";
import { CODE, FakeWcl, NOW, NO_CALLS, QUOTA, fixture, tableBody } from "./warcraftlogs-fixture.ts";
import { call, liveWcl, pinned, withPinned } from "./live-pull-fixture.ts";

const DEATHS = { data: { entries: [
  { name: "Hesper", type: "Priest", deathTime: 600_000 + 100_000, killingBlow: { name: "Fire Nova", guid: 31_944 }, events: [
    { timestamp: 600_000 + 90_000, type: "damage", amount: 30_000, ability: { name: "Melee" }, source: { name: "Rage Winterchill" } },
    { timestamp: 600_000 + 95_000, type: "heal", amount: 50_000, ability: { name: "Flash Heal" }, source: { name: "Hesper" } },
    { timestamp: 600_000 + 98_000, type: "damage", amount: 80_000, ability: { name: "Fire Nova", guid: 31_944 }, source: { name: "Rage Winterchill" } },
    { timestamp: 600_000 + 99_500, type: "damage", amount: 120_000, ability: { name: "Fire Nova", guid: 31_944 }, source: { name: "Rage Winterchill" } },
  ] },
  { name: "Garrick", type: "Warlock", deathTime: 600_000 + 40_000, killingBlow: { name: "Fire Nova" } },
] } };

const CASTS = { data: { entries: [
  { name: "Hesper", type: "Priest", abilities: [{ name: "Flash Heal", total: 40 }, { name: "Divine Hymn", total: 1 }, { name: "Power Infusion", total: 0 }] },
  { name: "Garrick", type: "Warlock", abilities: [{ name: "Soulstone", total: 1 }, { name: "Shadow Bolt", total: 90 }] },
  { name: "Brindle", type: "Druid", abilities: [{ name: "Rebirth", total: 2 }] },
] } };

function fake(): FakeWcl {
  return liveWcl().on("FightTable", variables => ({ reportData: { report: { table: Match.value(variables["kind"]).pipe(
    Match.when("Deaths", () => DEATHS),
    Match.when("Casts", () => CASTS),
    Match.orElse(() => tableBody(String(variables["kind"]), Number(variables["fight"]))),
  ) } }, rateLimitData: QUOTA }));
}

const data = (read: Effect.Success<ReturnType<typeof readIntake>>) => {
  if (!("data" in read)) throw new Error(`No data: ${read.status}`);

  return read;
};

test("the tool set is the ten read tools, takes no report and no raid, and writes nothing to Discord", async () => {
  const f = fixture();
  const tools = await pinned(f, fake(), 1, 2);

  assert.deepEqual(tools.map(tool => tool.definition.function.name), [...LIVE_PULL_TOOL_NAMES]);

  for (const tool of tools) {
    assert.equal(tool.access, undefined, "the read family");
    const properties = Object.keys(Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }))(tool.definition.function.parameters).properties ?? {});
    assert.ok(properties.every(name => !["report", "raid", "code", "url", "channel", "message"].includes(name)), `${tool.definition.function.name}: ${properties.join(", ")}`);
  }
});

test("with no log secrets every tool answers with a plain status and makes no call", async () => {
  const f = fixture();
  const tools = boundTools(f.db, await run(f.db, Effect.map(wclRuntime({}, NO_CALLS, NOW, { pinned: CODE }), rt => livePullTools(rt, 1, 2))));

  for (const name of LIVE_PULL_TOOL_NAMES) assert.equal((await call(tools, name, name === "wcl_table" || name === "wcl_events" ? { type: "Casts" } : name === "compare_earlier" ? { baseline: "last_week" } : {}))["status"], "disabled", name);
});

test("a bad argument or a fight that is not in the report gives a short refusal", async () => {
  const f = fixture();
  const tools = await pinned(f, fake(), 1, 2);

  assert.ok("error" in await call(tools, "pull_card", { fight: "two" }));
  assert.ok("error" in await call(tools, "pull_card", { report: "ZyXwVuTs98765432" }), "a report address is not an argument");
  assert.equal((await call(tools, "wcl_table", { fight: 1, type: "Casts" }))["status"], "no_such_fight", "trash is not a boss fight");
  assert.equal((await call(tools, "deaths_recap", { fight: 99 }))["status"], "no_such_fight");
});

test("the pull card and the pull list read the pinned report, with no link of the raid", async () => {
  const f = fixture();
  const wcl = fake();
  const tools = await pinned(f, wcl, 1, 2);
  const card = await call(tools, "pull_card");

  assert.equal(card["status"], "ok");
  assert.deepEqual(card["fight"], { id: 2, boss: "Rage Winterchill", result: "wipe", durationSeconds: 180, wipePercent: 31.4 });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0, "the analysis writes no link");

  assert.equal(wcl.count("FightTable"), 4, "the card reads four tables");
  assert.equal("raid" in card, false, "no raid number in a compact result");
  assert.equal("untrusted" in card, false, "no fixed prose in a result");
});

test("the damage timeline buckets the events, finds the spikes with their abilities, follows the next page, and ignores heals", async () => {
  const f = fixture();
  const wcl = fake();
  const read = data(await withPinned(f, wcl, rt => readIntake(rt, 1, 2)));

  assert.equal(read.status, "ok");
  assert.equal(wcl.count("FightEvents"), 2, "two pages");
  assert.deepEqual(wcl.calls.filter(item => item.operation === "FightEvents").map(item => item.variables["from"]), [600_000, 700_000]);
  assert.equal(read.data.totalTaken, 470_000, "20k + 300k + 50k + 100k; the heal is not damage");
  assert.equal(read.data.averagePerSecond, Math.round(470_000 / 180));
  assert.equal(read.data.bucketSeconds, 10);
  assert.equal(read.data.bucketsK.length, 18);
  assert.deepEqual(read.data.bucketsK.slice(0, 3), [20, 350, 0]);

  const [first, second] = read.data.spikes;

  assert.deepEqual(first, { atSeconds: 0, taken: 20_000, perSecond: 2_000, timesAverage: 0.8, abilities: [{ id: 102, ability: "Melee", damage: 20_000 }] }, "spikes are in time order");
  assert.deepEqual(second?.abilities, [{ id: 101, ability: "Fire Nova", damage: 300_000 }, { id: 102, ability: "Melee", damage: 50_000 }]);
  assert.equal(second?.atSeconds, 10);
  assert.equal(second?.timesAverage, 13.4);
  assert.deepEqual(read.data.deaths.map(death => death.name), ["Garrick", "Hesper"]);
});

test("the damage timeline is read once: a second read comes from the cache and a partial read is not kept", async () => {
  const f = fixture();
  const wcl = fake();
  const first = data(await withPinned(f, wcl, rt => readIntake(rt, 1, 2)));
  const reads = wcl.count("FightEvents");
  const second = data(await withPinned(f, wcl, rt => readIntake(rt, 1, 2)));

  assert.equal(wcl.count("FightEvents"), reads, "no new events read");
  assert.deepEqual(second, first);

  const cut = fixture();
  const paged = fake().on("FightEvents", variables => ({ reportData: { report: { events: { data: [{ timestamp: Number(variables["from"]) + 1_000, type: "damage", abilityGameID: 101, amount: 1_000 }], nextPageTimestamp: Number(variables["from"]) + 20_000 } } }, rateLimitData: QUOTA }));
  const partial = data(await withPinned(cut, paged, rt => readIntake(rt, 1, 2)));
  const pages = paged.count("FightEvents");
  assert.equal(pages, 3);
  assert.equal(partial.status, "partial");
  assert.match(partial.notes.join(" "), /Only the start of it is counted/u);
  await withPinned(cut, paged, rt => readIntake(rt, 1, 2));
  assert.equal(paged.count("FightEvents"), pages * 2, "a partial read is read again");
});

test("the timeline refuses when the events cannot be read, and keeps the ids when the names are missing", async () => {
  const f = fixture();
  const down = fake().on("FightEvents", () => new Response("bad", { status: 503 }));
  assert.equal((await withPinned(f, down, rt => readIntake(rt, 1, 2))).status, "unavailable");

  const nameless = fake().on("FightAbilityTable", () => ({ reportData: { report: { table: { data: { entries: "x" } } } }, rateLimitData: QUOTA }));
  const read = data(await withPinned(fixture(), nameless, rt => readIntake(rt, 1, 2)));

  assert.equal(read.data.spikes.at(-1)?.abilities[0]?.ability, "ability 101");
  assert.match(read.notes.join(" "), /ability names are missing/u);
});

test("the death recap gives the class, the killing blow and the last damage hits, and is null when the log has no events", async () => {
  const f = fixture();
  const read = await withPinned(f, fake(), rt => readDeathRecaps(rt, 1, 2));

  if (!("data" in read)) throw new Error("No data");
  assert.deepEqual(read.data.deaths, [
    { name: "Garrick", class: "Warlock", atSeconds: 40, killedBy: "Fire Nova", killedById: null, lastHits: null },
    { name: "Hesper", class: "Priest", atSeconds: 100, killedBy: "Fire Nova", killedById: 31_944, lastHits: [
      { id: null, ability: "Melee", amount: 30_000, from: "Rage Winterchill", secondsBefore: 10 },
      { id: 31_944, ability: "Fire Nova", amount: 80_000, from: "Rage Winterchill", secondsBefore: 2 },
      { id: 31_944, ability: "Fire Nova", amount: 120_000, from: "Rage Winterchill", secondsBefore: 0.5 },
    ] },
  ]);
  assert.equal(read.status, "ok");
});

test("the comparison reuses the shared read for the pinned report", async () => {
  const f = fixture();
  const tools = await pinned(f, fake(), 1, 2);

  assert.equal((await call(tools, "compare_earlier", { baseline: "last_week" }))["status"], "no_baseline");
});

test("a point budget that is nearly spent defers every read and calls no more API", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, 1000, 990, ?)").run(new Date(Date.parse(NOW) + 600_000).toISOString());
  const wcl = fake();
  const tools = await pinned(f, wcl, 1, 2);

  assert.equal((await call(tools, "pull_card"))["status"], "deferred");
  assert.equal((await call(tools, "intake_timeline"))["status"], "deferred");
  assert.equal((await call(tools, "cooldown_timeline"))["status"], "deferred");
  assert.equal(wcl.calls.length, 0);
  assert.deepEqual(wcl.unexpected, []);
});

test("compactOf omits raid and empty notes, preserves serialized field order, and rejects extra envelope or data fields", async () => {
  const sampleCard: PullCard = {
    raid: 1,
    fight: { id: 2, boss: "Rage Winterchill", result: "wipe", durationSeconds: 180, wipePercent: 31.4 },
    pull: { number: 1, of: 3, prev: null, next: 3 },
    best: { killed: false, wipePercent: 31.4 },
    deaths: { total: 0, first: null, cluster: null, causes: [] },
    damageTaken: { top: [], mostHit: null },
    interrupts: 0,
    dispels: 0,
  };

  const unused = () => Effect.die(new Error("unused"));

  const servicesFor = (read: Effect.Effect<Awaited<ReturnType<LiveReads["pull"]>> extends Effect.Effect<infer A, infer _E, infer _R> ? A : never>) =>
    Context.make(LivePull, {
      target: 2,
      pull: () => read,
      intake: unused,
      deaths: unused,
      cooldowns: unused,
      trend: unused,
      pulls: unused,
      publicKills: unused,
      baseline: unused,
      table: unused,
      events: unused,
      bossName: unused,
      strategy: unused,
    });

  const withoutNotes = await runCapability(pullCard, {}, servicesFor(Effect.succeed({ status: "ok", data: sampleCard, notes: [] })));
  assert.ok(Result.isSuccess(withoutNotes));
  assert.deepEqual(Object.keys(withoutNotes.success), ["status", "fight", "pull", "best", "deaths", "damageTaken", "interrupts", "dispels"]);

  const withNotes = await runCapability(pullCard, {}, servicesFor(Effect.succeed({ status: "partial", data: sampleCard, notes: ["partial window"] })));
  assert.ok(Result.isSuccess(withNotes));
  assert.deepEqual(Object.keys(withNotes.success), ["status", "fight", "pull", "best", "deaths", "damageTaken", "interrupts", "dispels", "notes"]);

  const emptyNotes: readonly string[] = [];
  const extraEnvelope = { status: "ok" as const, data: sampleCard, notes: emptyNotes, extra: 1 };
  await assert.rejects(runCapability(pullCard, {}, servicesFor(Effect.succeed(extraEnvelope))));

  const extraData = { ...sampleCard, extra: 1 };
  await assert.rejects(runCapability(pullCard, {}, servicesFor(Effect.succeed({ status: "ok", data: extraData, notes: [] }))));
});
