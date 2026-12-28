import type { Stop } from "../src/capabilities/contract.ts";
import { fitRows } from "../src/discord-format.ts";
import { routeCommand } from "../src/command-routes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct } from "@tiger/core/schema";
import { deferCommandReply, signCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "../src/command-context.ts";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent, type LogCommandContext } from "../src/warcraftlogs-commands.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { deathCluster, LIVE_COVERAGE, mostHit, readFight, readPull, readSummary, wclRuntime, type WclRuntime } from "../src/warcraftlogs-reads.ts";
import type { Row } from "../src/capabilities/log-results.ts";
import { run, type WithDbContext, runPrepared } from "./run-effect.ts";
import { fightText, pullText, readText, summaryText } from "../src/warcraftlogs-text.ts";
import { CODE, ENV_SECRETS, FakeWcl, livePull, MEMBER_ID, NOW, QUOTA, testFight, reportBody, fixture } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const SECRET = "test-form-secret-at-least-32-chars!";

function linked(): ReturnType<typeof fixture> {
  const f = fixture();
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'x', ?)").run(CODE, NOW);

  return f;
}

const withRt = <A>(f: ReturnType<typeof fixture>, fake: FakeWcl, work: (rt: WclRuntime<BotOperation>) => Effect.Effect<A, Stop, BotOperation>) =>
  run(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, fake.fetch, NOW), work));

const row = (name: string, parts: readonly (readonly [string, number])[] = []): Row => ({ name, value: parts.reduce((total, part) => total + part[1], 0), count: null, label: null, parts: parts.map(([part, value]) => ({ name: part, value })) });

test("four deaths inside ten seconds make a cluster, and fewer or slower deaths do not", () => {
  assert.deepEqual(deathCluster([40, 41, 45, 50]), { count: 4, at: 40 });
  assert.deepEqual(deathCluster([5, 40, 41, 42, 45, 50, 200]), { count: 5, at: 40 }, "the biggest group wins");
  assert.deepEqual(deathCluster([5, 6, 7, 8, 100, 101, 102, 103, 104]), { count: 5, at: 100 });
  assert.equal(deathCluster([40, 41, 45, 51]), null, "the last death is 11 seconds after the first");
  assert.equal(deathCluster([1, 2, 3]), null);
  assert.equal(deathCluster([]), null);
  assert.deepEqual(deathCluster([80, 10, 12, 15, 11, 79]), { count: 4, at: 10 }, "the order of the input does not matter");
});

test("most hit by turns the rows of the players around: one count for each ability", () => {
  const rows = [
    row("A", [["Fire Nova", 300], ["Melee", 50]]),
    row("B", [["Fire Nova", 100], ["Cleave", 500]]),
    row("C", [["Cleave", 10]]),
    row("D", [["Fire Nova", 5]]),
  ];

  assert.deepEqual(mostHit(rows), { name: "Fire Nova", players: 3 }, "three players have Fire Nova, two have Cleave");
  assert.deepEqual(mostHit([row("A", [["Cleave", 500], ["Fire Nova", 10]]), row("B", [["Cleave", 1], ["Fire Nova", 20]])]), { name: "Cleave", players: 2 }, "equal counts: the bigger damage wins");
  assert.equal(mostHit([row("A")]), null);
  assert.equal(mostHit([]), null);
});

test("one read joins deaths, damage taken, interrupts and dispels of a fight", async () => {
  const f = linked();
  const fake = new FakeWcl().standard();
  const read = await withRt(f, fake, rt => readPull(rt, 1, 2));

  assert.equal(read.status, "ok");

  if (!("data" in read)) throw new Error("No data");
  const card = read.data;

  assert.deepEqual(card.fight, { id: 2, boss: "Rage Winterchill", result: "wipe", durationSeconds: 180, wipePercent: 31.4 });
  assert.deepEqual(card.pull, { number: 1, of: 3, prev: null, next: 3 });
  assert.deepEqual(card.best, { killed: true, wipePercent: 12.2 });
  assert.deepEqual(card.deaths, { total: 3, first: { name: "Garrick", at: 40, by: "Fire Nova" }, cluster: null, causes: [{ name: "Fire Nova", count: 2 }, { name: "Shadow Bolt", count: 1 }] });
  assert.deepEqual(card.damageTaken, { top: [{ name: "Fire Nova", value: 450_000 }, { name: "Melee", value: 200_000 }], mostHit: { name: "Fire Nova", players: 2 } });
  assert.equal(card.interrupts, 3);
  assert.equal(card.dispels, 0, "an empty table is a real 0");
  assert.equal(fake.count("FightTable"), 4);
  assert.deepEqual(fake.unexpected, []);

  const text = pullText(read);

  assert.match(text, /^\*\*Rage Winterchill\*\*\nPull 1 of 3 · fight #2\nWipe · boss at 31\.4% · 3:00\nBoss killed this night\n\n\*\*Deaths\*\*\nTotal: 3\nFirst: Garrick at 0:40 to Fire Nova\nKilled by:\n• Fire Nova · 2\n• Shadow Bolt · 1\n\n\*\*Damage taken\*\*\n• Fire Nova · 450k\n• Melee · 200k\nMost hit by Fire Nova: 2 players\n\n\*\*Utility\*\*\nInterrupts: 3\nDispels: 0$/u);
  assert.ok(text.length <= 1_900);
});

test("the pull card shows a death cluster, and says what it could not read", async () => {
  const f = linked();

  const fake = new FakeWcl().standard()
    .on("FightTable", variables => {
      const kind = String(variables["kind"]);
      const base = 600_000;

      if (kind === "Deaths") return { reportData: { report: { table: { data: { entries: [40, 41, 44, 49, 95].map((second, index) => ({ name: `Raider${index}`, deathTime: base + second * 1_000, killingBlow: { name: "Fire Nova" } })) } } } }, rateLimitData: QUOTA };

      if (kind === "Dispels") return { reportData: { report: { table: { data: "unusable" } } }, rateLimitData: QUOTA };

      return { reportData: { report: { table: { data: { entries: [] } } } }, rateLimitData: QUOTA };
    });

  const read = await withRt(f, fake, rt => readPull(rt, 1, 2));

  assert.equal(read.status, "partial", "a table that cannot be read makes the card partial");

  if (!("data" in read)) throw new Error("No data");
  assert.deepEqual(read.data.deaths?.cluster, { count: 4, at: 40 });
  assert.equal(read.data.dispels, null, "a missing value is null, not 0");
  assert.equal(read.data.interrupts, 0);
  assert.equal(read.data.damageTaken?.mostHit, null);

  const text = pullText(read);

  assert.match(text, /^Total: 5\nFirst: Raider0 at 0:40 to Fire Nova\nCluster: 4 deaths within 10 s from 0:40$/mu);
  assert.match(text, /^Dispels: not read$/mu);
  assert.match(text, /Partial result/u);
});

test("the pull card refuses a fight that is not a boss fight, and a read with no tables at all", async () => {
  const f = linked();
  const fake = new FakeWcl().standard();
  const trash = await withRt(f, fake, rt => readPull(rt, 1, 1));

  assert.equal(trash.status, "no_such_fight");
  assert.equal((await withRt(f, fake, rt => readPull(rt, 1, 99))).status, "no_such_fight");

  const broken = new FakeWcl().standard().on("FightTable", () => ({ reportData: { report: { table: { data: "unusable" } } }, rateLimitData: QUOTA }));
  const read = await withRt(f, broken, rt => readPull(rt, 1, 2));

  assert.equal(read.status, "unavailable");
  assert.match(pullText(read), /does not understand/u);
});

test("the fight views know where the pull sits among the pulls of the same boss", async () => {
  const f = linked();
  const read = await withRt(f, new FakeWcl().standard(), rt => readFight(rt, 1, 4, "deaths"));

  assert.ok("data" in read);
  assert.deepEqual(read.data.pull, { number: 3, of: 3, prev: 3, next: null });
});

const say = Schema.Struct({ data: Schema.Struct({ content: Schema.String, flags: Schema.Finite, components: Schema.optional(Schema.Array(looseStruct({ type: Schema.Finite, components: Schema.Array(looseStruct({ type: Schema.Finite })) }))) }) });

async function answer(response: Response | null) {
  if (response === null) throw new Error("No reply");

  return Schema.decodeUnknownSync(say)(await response.json()).data;
}

const sent = Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(looseObject)) });

const component = looseStruct({ type: Schema.Finite, custom_id: Schema.String, label: Schema.optional(Schema.String), style: Schema.optional(Schema.Finite), disabled: Schema.optional(Schema.Boolean), options: Schema.optional(Schema.Array(looseStruct({ value: Schema.String, label: Schema.String, description: Schema.String }))), placeholder: Schema.optional(Schema.String) });

const rowsOf = (data: Awaited<ReturnType<typeof answer>>) => (data.components ?? []).map(item => item.components.map(entry => Schema.decodeUnknownSync(component)(entry)));

const command = (values: readonly (readonly [string, string | number | boolean])[], actorId = MEMBER_ID): CommandInput => ({ id: "800000000000000001", actorId, token: "t", channelId: null, name: "wcl", path: ["wcl", "show"], values: new Map([["raid", "1"], ...values]), users: {} });

const context = (f: ReturnType<typeof fixture>, fake: FakeWcl): WithDbContext<LogCommandContext> => ({ env: { DB: f.db, FORM_SECRET: SECRET, ...ENV_SECRETS }, transport: fake.fetch, now: NOW });

const click = (customId: string, selectedValues: readonly string[] = [], actorId = MEMBER_ID): CommandComponentInput => ({ id: "800000000000000002", type: 3, actorId, token: "t", channelId: null, customId, values: new Map(), selectedValues, messageId: "800000000000000003" });

test("the summary has one block for each boss, with the boss health at each pull, and no flat list of fights", async () => {
  const f = linked();
  const read = await withRt(f, new FakeWcl().standard(), rt => readSummary(rt, 1));
  const text = summaryText(read);

  assert.doesNotMatch(text, /^Fights:/mu);
  assert.match(text, /^\*\*Bosses\*\*\n• \*\*Rage Winterchill\*\* · killed in 4:12 · 2 wipes\n#2 31\.4% · #3 12\.2% · #4 kill\n• \*\*Anetheron\*\* · killed in 5:00\n#5 kill\n\nPick a pull/mu);
  assert.match(text, /^\*\*Night\*\*\nPulls: 4\nKills: 2\nWipes: 2\nDeaths: 12$/mu);
  assert.match(text, /Pick a pull in the menu for its card\.$/u);
  assert.ok(text.length <= 1_900);
});

test("a boss with many pulls shows the last ten in the progress row", async () => {
  const f = linked();
  const fights = Array.from({ length: 14 }, (_, index) => testFight(index + 1, 601, "Rage Winterchill", false, 60 + index * 300, 120, 90 - index * 5));
  const fake = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights }) }, rateLimitData: QUOTA }));
  const text = summaryText(await withRt(f, fake, rt => readSummary(rt, 1)));

  assert.match(text, /^\+4 earlier · #5 70% · #6 65%/mu);
  assert.match(text, /#14 25%$/mu);
});

test("/raid log has a select menu of the pulls, and the menu holds at most 25", async () => {
  const f = linked();
  const small = await answer(await run(f.db, handleWarcraftLogsCommand(command([]), context(f, new FakeWcl().standard()))));
  const [menu] = rowsOf(small);

  assert.equal(small.flags, 64, "the reply is private");
  assert.equal(menu?.length, 1);
  assert.equal(menu?.[0]?.type, 3);
  assert.equal(menu?.[0]?.placeholder, "Open a pull");
  assert.deepEqual(menu?.[0]?.options?.map(option => option.value), ["2", "3", "4", "5"]);
  assert.deepEqual(menu?.[0]?.options?.[0], { value: "2", label: "#2 Rage Winterchill", description: "Wipe 31.4% · 3:00" });
  assert.ok((menu?.[0]?.custom_id.length ?? 101) <= 100);

  const fights = Array.from({ length: 30 }, (_, index) => testFight(index + 1, 601, "Rage Winterchill", index === 29, 60 + index * 300, 120, 90 - index * 2));
  const g = linked();
  const many = new FakeWcl().standard().on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { fights }) }, rateLimitData: QUOTA }));
  const big = await answer(await run(g.db, handleWarcraftLogsCommand(command([]), context(g, many))));
  const options = rowsOf(big)[0]?.[0]?.options ?? [];

  assert.equal(options.length, 25);
  assert.deepEqual([options[0]?.value, options[24]?.value], ["6", "30"], "the last 25 pulls, in order");
  assert.match(big.content, /The menu shows the last 25 pulls/u);
  assert.ok(big.content.length <= 2_000);
});

test("choosing a pull in the menu opens the card of that pull, with its buttons", async () => {
  const f = linked();
  const fake = new FakeWcl().standard();
  const ctx = context(f, fake);
  const menu = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([]), ctx))))[0]?.[0];

  assert.ok(menu !== undefined);
  const card = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(menu.custom_id, ["3"]), ctx)));

  assert.equal(card.flags, 64);
  assert.match(card.content, /^Pull 2 of 3 · fight #3$/mu);
  assert.match(card.content, /^Wipe · boss at 12\.2% · 3:20$/mu);
  assert.deepEqual(rowsOf(card).map(buttons => buttons.map(button => button.label)), [["Card", "Deaths", "Damage taken", "Buffs"], ["< Pull 1", "Pull 3 >"]]);
});

test("/raid log with a fight number opens the card, and a section of a fight gets the same buttons", async () => {
  const f = linked();
  const ctx = context(f, new FakeWcl().standard());
  const card = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 2]]), ctx))))[0]?.[0]?.custom_id ?? ""), ctx)));

  assert.match(card.content, /^Pull 1 of 3 · fight #2$/mu, "the first button is the card of the same pull");

  const first = await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 2]]), ctx)));
  const [views, steps] = rowsOf(first);

  assert.deepEqual(views?.map(button => [button.label, button.style]), [["Card", 1], ["Deaths", 2], ["Damage taken", 2], ["Buffs", 2]], "the open view is marked");
  assert.deepEqual(steps?.map(button => [button.label, button.disabled]), [["< First pull", true], ["Pull 2 >", false]]);

  for (const fightNum of [2, 4, 5]) {
    const ids = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", fightNum]]), ctx)))).flat().map(button => button.custom_id);

    assert.equal(new Set(ids).size, ids.length, `fight #${fightNum} has unique component custom_ids`);
  }

  const deaths = await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["show", "deaths"], ["fight", 3]]), ctx)));

  assert.match(deaths.content, /^1\. Garrick · Fire Nova · 0:40$/mu);
  assert.deepEqual(rowsOf(deaths)[0]?.map(button => button.style), [2, 1, 2, 2]);

  const healing = await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["show", "healing"], ["fight", 3]]), ctx)));

  assert.equal(healing.components, undefined, "a section with no tab has no buttons");
  assert.equal((await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 1]]), ctx)))).components?.length, 0, "a fight that is not a boss fight has no buttons");
});

test("the tab buttons switch the view of the same fight, and the step buttons keep the view", async () => {
  const f = linked();
  const ctx = context(f, new FakeWcl().standard());
  const open = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 3]]), ctx))));
  const label = (buttons: typeof open[number] | undefined, name: string) => buttons?.find(button => button.label === name)?.custom_id ?? "";

  const deaths = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(open[0], "Deaths")), ctx)));

  assert.match(deaths.content, /^\*\*Rage Winterchill\*\*\nFight #3 · wipe · 3:20\n\n\*\*Deaths\*\*\nUnit: seconds into the fight\n1\. /u);
  assert.match(deaths.content, /Garrick · Fire Nova · 0:40/u);

  const taken = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(rowsOf(deaths)[0], "Damage taken")), ctx)));

  assert.match(taken.content, /damage taken/u);
  assert.match(taken.content, /^1\. Garrick · 500k$/mu);
  assert.deepEqual(rowsOf(taken)[0]?.map(button => button.style), [2, 2, 1, 2]);

  const buffs = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(rowsOf(taken)[0], "Buffs")), ctx)));

  assert.match(buffs.content, /^2\. Flask of the Titans · 4:00 · 1 use$/mu);

  const next = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(rowsOf(buffs)[1], "Pull 3 >")), ctx)));

  assert.match(next.content, /^Fight #4 · kill · 4:12\n\n\*\*Buffs\*\*/mu, "the step keeps the buffs view");
  assert.deepEqual(rowsOf(next)[1]?.map(button => [button.label, button.disabled]), [["< Pull 2", false], ["Last pull >", true]]);

  const back = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(rowsOf(next)[1], "< Pull 2")), ctx)));

  assert.match(back.content, /^Fight #3 · wipe · 3:20\n\n\*\*Buffs\*\*/mu);

  const card = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(label(rowsOf(back)[0], "Card")), ctx)));

  assert.match(card.content, /^Pull 2 of 3 · fight #3$/mu);
  assert.ok(rowsOf(card).flat().every(button => button.custom_id.length <= 100));
});

test("a button works only for a signed id, an active member and a raid that this member may read", async () => {
  const f = linked();
  const ctx = context(f, new FakeWcl().standard());
  const id = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 2]]), ctx))))[0]?.[1]?.custom_id ?? "";

  assert.ok(id.startsWith("tiger-team:command:wcl:pull:"));
  const cut = id.length - 20;

  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(`${id.slice(0, cut)}${id[cut] === "A" ? "B" : "A"}${id.slice(cut + 1)}`), ctx)), null, "a changed signature");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(id.replace("_deaths", "_buffs")), ctx)), null, "a changed view");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(await signCommandId("wcl", "pull", "1_2_everything", SECRET)), ctx)), null, "a view that does not exist");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(await signCommandId("wcl", "pull", "1_2_deaths", "another-secret-of-more-than-32-characters")), ctx)), null, "another secret");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(await signCommandId("wcl", "fight", "1", SECRET), ["abc"]), ctx)), null, "a menu value that is not a number");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(await signCommandId("wcl", "fight", "1", SECRET), []), ctx)), null, "a menu with no value");
  assert.equal(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(await signCommandId("event", "open", "1", SECRET)), ctx)), null, "an id of another scope");

  const stranger = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(id, [], "400000000000000099"), ctx)));

  assert.match(stranger.content, /Only guild members/u);

  f.database.prepare("UPDATE raids SET held_until = '2099-01-01T00:00:00Z' WHERE id = 1").run();
  assert.match((await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(id), ctx)))).content, /Couldn't find that raid/u, "a held raid is hidden from a member");
  assert.match((await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(id, [], "400000000000000001"), ctx)))).content, /^1\. Garrick · Fire Nova · 0:40$/mu, "an officer may read it");
});

test("a step button edits the card in place, a menu opens a new private message, and both end in a Discord edit with the buttons", async () => {
  const f = linked();
  const fake = new FakeWcl().standard();
  const ctx = context(f, fake);
  const patches: { readonly url: string; readonly body: typeof sent.Type }[] = [];
  const waits: Promise<void>[] = [];

  const transport: typeof fetch = async (input, init) => {
    patches.push({ url: String(input), body: Schema.decodeUnknownSync(sent)(JSON.parse(String(init?.body))) });

    return Response.json({});
  };

  // SAFETY: the deferred reply reads only DISCORD_APPLICATION_ID from the environment.
  const defer: CommandContext = { env: { DISCORD_APPLICATION_ID: "100000000000000001" } as CommandContext["env"], context: { waitUntil: task => { waits.push(task); } }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW };
  const open = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(command([["fight", 2]]), ctx))));
  const stepId = open[1]?.[1]?.custom_id ?? "";

  const update = deferCommandReply({ token: "tok" }, defer, () => runPrepared(ctx.env, prepareWarcraftLogsComponent(click(stepId), ctx)), { update: true });

  assert.deepEqual(await update.json(), { type: 6 }, "a deferred update of the card");

  const fresh = deferCommandReply({ token: "tok" }, defer, () => runPrepared(ctx.env, prepareWarcraftLogsComponent(click(stepId), ctx)));

  assert.deepEqual(await fresh.json(), { type: 5, data: { flags: 64 } });
  await Promise.all(waits);
  assert.equal(patches.length, 2);
  assert.match(patches[0]?.url ?? "", /\/webhooks\/100000000000000001\/tok\/messages\/@original$/u);
  assert.match(patches[0]?.body.content ?? "", /^Pull 2 of 3 · fight #3$/mu);
  assert.equal(patches[0]?.body.components?.length, 2, "the buttons come with the new card");
});

test("/raid log defaults to the live raid and keeps live coverage on the pull card", async () => {
  const f = fixture();
  livePull(f, CODE, 3, "posted");
  const ctx = context(f, new FakeWcl().standard());
  const routed = await run(f.db, routeCommand({ ...command([]), name: "raid", path: ["raid", "log"], values: new Map() }, NOW));
  const menu = rowsOf(await answer(await run(ctx.env, handleWarcraftLogsCommand(routed, ctx))))[0]?.[0];

  assert.ok(menu);
  assert.deepEqual(menu.options?.map(option => option.value), ["3"]);
  const card = await answer(await runPrepared(ctx.env, prepareWarcraftLogsComponent(click(menu.custom_id, ["3"]), ctx)));

  assert.match(card.content, /fight #3/u);
  assert.match(card.content, /Only pulls tracked live are shown/u);
});

test("a long fight list keeps whole rows, ends in +N more, and keeps the live and partial notes", () => {
  const rows = Array.from({ length: 60 }, (_, index) => `• Row ${index + 1} ${"x".repeat(40)}`);
  const text = readText({ status: "partial", data: rows, notes: [LIVE_COVERAGE, "Some log data is missing."] }, (data, limit) => fitRows(data, limit));

  assert.ok(text.length <= 1_900);
  assert.ok(text.startsWith(`${LIVE_COVERAGE}\n\n• Row 1 `));
  assert.match(text, /\n• Row \d+ x{40}\n\+\d+ more\n\nPartial result: some data is missing\.\nSome log data is missing\.$/u);
  assert.ok(!/ x{1,39}$/mu.test(text), "no row is cut in the middle");
});

test("a fight with more rows than the read gave says how many it left out", async () => {
  const text = fightText({ status: "ok", notes: [], data: { raid: 1, fight: { id: 3, boss: "Rage Winterchill", result: "wipe", durationSeconds: 200 }, pull: { number: 2, of: 3, prev: 2, next: null }, section: "deaths", unit: "seconds into the fight", rows: [{ name: "Garrick", label: null, value: 40, count: null, parts: [] }], totalRows: 9, truncated: true } });

  assert.match(text, /^\*\*Deaths\*\*\nUnit: seconds into the fight\n1\. Garrick · 0:40\n\nShowing the first 1 of 9$/mu);
});

test("fight counts use only the rows that fit when the API also limits results", () => {
  const text = fightText({ status: "ok", notes: [], data: { raid: 1, fight: { id: 3, boss: "Rage Winterchill", result: "wipe", durationSeconds: 200 }, pull: { number: 2, of: 3, prev: 2, next: null }, section: "deaths", unit: "seconds into the fight", rows: Array.from({ length: 50 }, () => ({ name: "G".repeat(40), label: null, value: 40, count: null, parts: [] })), totalRows: 80, truncated: true } });
  const shown = text.match(/^\d+\. /gmu)?.length;

  assert.ok(text.length <= 1_900);
  assert.ok(text.endsWith(`Showing the first ${shown} of 80`));
  assert.doesNotMatch(text, /\+\d+ more/u);
});
