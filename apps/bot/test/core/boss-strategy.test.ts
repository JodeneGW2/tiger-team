import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { STRATEGY_LIMITS, bossKey, makeBossStrategy, parseStoredStrategy, parseStrategyEditText, renderBossStrategy, strategyLength, strategyToEditText, type BossStrategy, type StrategyBody, type StrategyJson } from "@tiger/core/boss-strategy";
import * as Effect from "effect/Effect";
import { bossStrategySetupSchema, StrategyStore } from "../../src/stores/strategy-store.ts";
import { run } from "../run-effect.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const decodeSetup = Schema.decodeUnknownSync(bossStrategySetupSchema);

const decodeSetupOption = Schema.decodeUnknownOption(bossStrategySetupSchema);

const body = {
  summary: "Kill the adds first. Tanks swap at 3 stacks.",
  phases: [
    { name: "Phase 1: ground", lines: ["{skull} is the main tank. Face the boss away from the raid.", "Kill {star} first."] },
    { name: "Phase 2: air", lines: ["Spread out. Healers stay on {square}."] },
  ],
  cooldowns: [
    { when: "Phase 2 start", player: "Brindle", ability: "Rallying Cry", note: "before the first breath" },
    { when: "30% health", player: "Cassia", ability: "Heroism" },
  ],
  pull_check: { buffs: ["Prayer of Fortitude", "Arcane Intellect"], consumables: ["Flask of Titans"], resistances: [{ school: "fire", min: 120 }, { school: "shadow", min: 60 }], min_durability_pct: 80 },
} satisfies StrategyBody;

function strategy(boss = "Kael'thas", change: Readonly<Record<string, StrategyJson>> = {}): BossStrategy {
  const made = makeBossStrategy(boss, { ...body, ...change });

  assert.ok(made.ok, made.ok ? "" : made.error);

  return made.strategy;
}

test("a strategy passes the limits and the Discord text shows the marker symbols", () => {
  const rendered = renderBossStrategy(strategy());

  assert.match(rendered, /^\*\*Kael'thas\*\*\n/u);
  assert.doesNotMatch(rendered, /Wednesday|Sunday/u, "no raid night: the plan holds for every raid");
  assert.match(rendered, /💀 is the main tank/u);
  assert.doesNotMatch(rendered, /\{skull\}/u);
  assert.match(rendered, /\*\*Cooldowns · Phase 2 start\*\*\n- Brindle: Rallying Cry \(before the first breath\)/u);
  assert.doesNotMatch(rendered, /Pull check|Prayer of Fortitude|Flask of Titans|Resistances:|Durability:/u);
});

test("pull checks stay in the editor and do not reduce the Discord card budget", () => {
  const phases = Array.from({ length: 2 }, () => ({ name: "Adds", lines: Array.from({ length: 6 }, () => "x".repeat(90)) }));
  const consumables = Array.from({ length: 10 }, (_, i) => `Potion ${i} ${"x".repeat(45)}`);
  const plan = strategy("Boss", { phases, pull_check: { ...body.pull_check, consumables } });
  const card = renderBossStrategy(plan);
  const edit = strategyToEditText(plan);

  assert.ok(strategyLength(plan) > STRATEGY_LIMITS.renderedChars);
  assert.ok(card.length <= STRATEGY_LIMITS.renderedChars);
  assert.doesNotMatch(card, /Pull check|Potion/u);
  assert.match(edit, /BUFF: Prayer of Fortitude/u);
  assert.match(edit, /CONSUMABLE: Potion 9/u);
  assert.match(edit, /RESIST: fire 120/u);
  assert.match(edit, /DURABILITY: 80/u);
  const parsed = parseStrategyEditText(edit, plan.boss);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.strategy.pull_check, plan.pull_check);
});

test("cooldowns of the same moment stand under one header, in the order of the strategy", () => {
  const cooldowns = [
    { when: "Horror 1 (0:34)", player: "Briar", ability: "Arcane Power + Presence of Mind" },
    { when: "Horror 2 (1:10)", player: "Rowan", ability: "Heroism", note: "on {skull}" },
    { when: "Horror 1 (0:34)", player: "Bramwell", ability: "Death Wish" },
  ];

  const lines = renderBossStrategy(strategy("Boss", { cooldowns })).split("\n");
  const start = lines.indexOf("**Cooldowns · Horror 1 (0:34)**");

  assert.ok(start > 0);
  assert.deepEqual(lines.slice(start), [
    "**Cooldowns · Horror 1 (0:34)**", "- Briar: Arcane Power + Presence of Mind", "- Bramwell: Death Wish", "",
    "**Cooldowns · Horror 2 (1:10)**", "- Rowan: Heroism (on 💀)",
  ]);
  assert.equal(lines.filter(line => line.includes("Horror 1 (0:34)")).length, 1, "the moment is written once");
});

test("the limits refuse a strategy that is too big and the error says what to cut", () => {
  const phase = { name: "Phase", lines: ["Brindle: tank."] };
  const cooldown = { when: "now", player: "Brindle", ability: "Heroism" };
  const refused = (change: Readonly<Record<string, StrategyJson>>) => makeBossStrategy("Boss", { ...body, ...change });

  const error = (change: Readonly<Record<string, StrategyJson>>): string => {
    const result = refused(change);

    return result.ok ? "" : result.error;
  };

  assert.equal(refused({ phases: Array.from({ length: STRATEGY_LIMITS.phases }, () => phase) }).ok, true, "5 phases");
  assert.match(error({ phases: Array.from({ length: STRATEGY_LIMITS.phases + 1 }, () => phase) }), /phases: More than 5 phases\. Merge phases/u);
  assert.match(error({ phases: [{ name: "Phase", lines: Array.from({ length: STRATEGY_LIMITS.linesPerPhase + 1 }, () => "x") }] }), /More than 6 lines in one phase/u);
  assert.equal(refused({ phases: [] }).ok, false, "no phase");
  assert.equal(refused({ cooldowns: Array.from({ length: STRATEGY_LIMITS.cooldowns + 1 }, () => cooldown) }).ok, false, "13 cooldowns");
  assert.equal(refused({ pull_check: { ...body.pull_check, buffs: Array.from({ length: STRATEGY_LIMITS.listItems + 1 }, () => "x") } }).ok, false, "11 buffs");
  assert.equal(refused({ pull_check: { ...body.pull_check, resistances: [{ school: "holy", min: 5 }] } }).ok, false, "unknown school");
  assert.equal(refused({ pull_check: { ...body.pull_check, min_durability_pct: 101 } }).ok, false, "durability over 100");
  assert.equal(refused({ cooldowns: [{ ...cooldown, player: "Bri|ndle" }] }).ok, false, "a | sign in a cooldown");
  assert.equal(refused({ phases: [{ name: "Phase", lines: ["two\nlines"] }] }).ok, false, "a line break");
  assert.equal(refused({ summary: "x".repeat(STRATEGY_LIMITS.summary + 1) }).ok, false, "a long summary");
  assert.equal(refused({ summary: "x".repeat(STRATEGY_LIMITS.summary) }).ok, true, "the longest summary");
  assert.match(error({ phases: [{ name: "Phase", lines: ["x".repeat(STRATEGY_LIMITS.line + 1), "ok"] }] }), /phases #1 lines #1: 91 characters\. The most is 90\. Keep who and what, and cut the why\./u);
  assert.equal(refused({ phases: [{ name: "Phase", lines: ["x".repeat(STRATEGY_LIMITS.line)] }] }).ok, true, "a line of 90");
  assert.match(error({ night: "sunday" }), /night/u, "the night is not a field any more");
  assert.equal(parseStoredStrategy({ ...strategy(), extra: true }).ok, false, "an unknown field");
  assert.equal(parseStoredStrategy({ ...strategy(), v: 2 }).ok, false, "another version");
});

test("the total text of a new strategy must stay a short pull sheet", () => {
  const long = { name: "Phase", lines: Array.from({ length: STRATEGY_LIMITS.linesPerPhase }, () => "x".repeat(STRATEGY_LIMITS.line)) };
  const result = makeBossStrategy("Boss", { ...body, phases: Array.from({ length: STRATEGY_LIMITS.phases }, () => long) });

  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.error, /The text is \d{4} characters\. The most is 1500\. Cut \d+ or more: drop lines that say why/u);
  const fits = strategy("Boss");

  assert.ok(strategyLength(fits) <= STRATEGY_LIMITS.renderedChars);
  assert.ok(strategyToEditText(fits).length <= STRATEGY_LIMITS.editChars);
});

test("a new draft must fit the text that Discord shows, where each moment of the cooldowns has a header", () => {
  const cooldowns = Array.from({ length: 12 }, (_, index) => ({ when: `Add ${index}`, player: "Brindle", ability: "Heroism" }));
  const draft = (last: number) => makeBossStrategy("Boss", { ...body, summary: "Adds first.", cooldowns, pull_check: { buffs: [], consumables: [], resistances: [] }, phases: [{ name: "One", lines: Array.from({ length: 6 }, () => "x".repeat(90)) }, { name: "Two", lines: Array.from({ length: 4 }, () => "w".repeat(90)) }, { name: "Three", lines: ["y".repeat(last)] }] });
  const tries = Array.from({ length: STRATEGY_LIMITS.line }, (_, index) => ({ last: index + 1, result: draft(index + 1) }));
  const toBig = tries.find(item => !item.result.ok && /Discord shows the text as \d+ characters/u.test(item.result.error));

  assert.ok(toBig, "a draft with a flat text of 1,500 or less is refused for the text of Discord");
  assert.match(toBig.result.ok ? "" : toBig.result.error, /The most is 1500\. Cut \d+ or more: drop lines that say why/u);

  for (const { result } of tries) {
    if (result.ok) {
      assert.ok(strategyLength(result.strategy) <= STRATEGY_LIMITS.renderedChars);
      assert.ok(renderBossStrategy(result.strategy).length <= STRATEGY_LIMITS.renderedChars, "what Discord shows is a short pull sheet");
    }
  }

  assert.ok(tries.some(item => item.result.ok), "a shorter last line fits");
  const text = `## One\n${Array.from({ length: 6 }, () => `- ${"x".repeat(90)}`).join("\n")}\n${cooldowns.map(item => `CD: ${item.when} | ${item.player} | ${item.ability}`).join("\n")}`;

  assert.ok(parseStrategyEditText(text, "Boss").ok);
});

test("the edit text must fit the modal field, though a raid marker takes more room there than in Discord", () => {
  const marks = (count: number) => "{cross}".repeat(count);

  const body2 = {
    summary: marks(17),
    phases: Array.from({ length: 5 }, (_, index) => ({ name: `Phase ${index}`, lines: Array.from({ length: 6 }, () => marks(12)) })),
    cooldowns: Array.from({ length: 12 }, () => ({ when: "Pull", player: "Ann", ability: "Heroism", note: marks(8) })),
    pull_check: { buffs: Array.from({ length: 4 }, () => "b".repeat(STRATEGY_LIMITS.listItem)), consumables: [], resistances: [] },
  } satisfies StrategyBody;

  const result = makeBossStrategy("Boss", body2);

  assert.equal(result.ok, false);
  assert.doesNotMatch(result.ok ? "" : result.error, /The text is|Discord shows/u, "the Discord text is short");
  assert.match(result.ok ? "" : result.error, /The edit text is \d{4} characters\. The most is 4000\. A raid marker such as \{skull\} takes more room there\. Cut \d+ or more\./u);
  const filler = [7, 7, 5].map((count, index) => `## Phase ${index}\n${Array.from({ length: count }, () => `- ${marks(28)}`).join("\n")}`).join("\n");
  const last = (size: number) => `${filler}\n## Last\n- ${"y".repeat(size)}`;
  const room = STRATEGY_LIMITS.editChars - last(0).length;

  assert.ok(room >= 1 && room <= 200, `the last line needs ${room} characters`);
  assert.equal(last(room).length, STRATEGY_LIMITS.editChars);
  assert.ok(parseStrategyEditText(last(room), "Boss").ok, "4,000 characters");
  const over = parseStrategyEditText(last(room + 1), "Boss");

  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.error, /The edit text is 4001 characters\. The most is 4000\./u);
});

test("an owner is at most 96 UTF-8 bytes, because the installer refuses the whole reply for a longer one", () => {
  const withOwner = (player: string) => makeBossStrategy("Boss", { ...body, cooldowns: [{ when: "Pull", player, ability: "Heroism" }] });
  const edit = (player: string) => parseStrategyEditText(`## Phase\n- a\nCD: Pull | ${player} | Heroism`, "Boss");

  assert.ok(withOwner("世".repeat(32)).ok, "32 characters of 3 bytes are 96 bytes");
  assert.ok(edit("世".repeat(32)).ok);

  for (const refused of [withOwner("世".repeat(33)), edit("世".repeat(33))]) {
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /more than 96 bytes/u);
  }

  assert.ok(withOwner("Thalindrasse/Morwennalyn").ok);
});

test("the limit counts the flat text that the addon estimates, so both sides refuse at the same size", () => {
  const cooldowns = Array.from({ length: 12 }, (_, index) => ({ when: `Add ${index} (${index}:00)`, player: "Brindle", ability: "Rallying Cry", note: "now" }));
  const worst = strategy("Boss", { cooldowns, pull_check: { buffs: [], consumables: [], resistances: [] }, phases: [{ name: "Phase", lines: ["Brindle: tank."] }] });

  const grouped = renderBossStrategy(worst).length;

  assert.ok(grouped > strategyLength(worst));
  assert.ok(grouped < 4_000, `the grouped text of the worst case is ${grouped} characters: an embed holds 4096`);
});

test("a stored strategy from before the pull sheet rule still loads, with its night and its long text", () => {
  const long = { v: 1, boss: "Old Boss", night: "wednesday", summary: "s".repeat(400), phases: Array.from({ length: 8 }, (_, index) => ({ name: `Phase ${index + 1} ${"n".repeat(50)}`, lines: Array.from({ length: 12 }, () => "l".repeat(200)) })).slice(0, 8), cooldowns: Array.from({ length: 40 }, () => ({ when: "w".repeat(60), player: "Brindle", ability: "a".repeat(60), note: "n".repeat(120) })), pull_check: { buffs: Array.from({ length: 20 }, () => "b".repeat(80)), consumables: [], resistances: [], min_durability_pct: 80 } };
  const stored = parseStoredStrategy(long);

  assert.ok(stored.ok, stored.ok ? "" : stored.error);
  assert.equal("night" in stored.strategy, false);
  assert.equal(stored.strategy.phases.length, 8);
  assert.equal(makeBossStrategy("Old Boss", { summary: long.summary, phases: long.phases, cooldowns: long.cooldowns, pull_check: long.pull_check }).ok, false, "the same text is refused as a new draft");
  assert.equal(parseStoredStrategy({ ...long, extra: 1 }).ok, false, "a stored strategy with an unknown field is not read");
  assert.equal(parseStoredStrategy("text").ok, false);
});

test("the edit text goes back to the same strategy", () => {
  const { summary: _summary, ...withoutSummary } = body;
  const plain = makeBossStrategy("Lady Vashj", { ...withoutSummary, cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } });

  assert.ok(plain.ok);

  for (const original of [strategy(), plain.strategy]) {
    const edit = strategyToEditText(original);
    const back = parseStrategyEditText(edit, original.boss);

    assert.ok(back.ok, back.ok ? "" : back.error);
    assert.deepEqual(back.strategy, original);
    assert.equal(strategyToEditText(back.strategy), edit);
  }
});

test("a person can change the edit text, and a mistake names the line", () => {
  const original = strategy();
  const edited = strategyToEditText(original).replace("DURABILITY: 80", "DURABILITY: 90").replace("Kill {star} first.", "Kill {moon} first.");
  const back = parseStrategyEditText(edited, original.boss);

  assert.ok(back.ok);
  assert.equal(back.strategy.pull_check.min_durability_pct, 90);
  assert.equal(back.strategy.phases[0]?.lines[1], "Kill {moon} first.");

  const refusals: readonly [string, RegExp][] = [
    ["- a line with no phase", /Line 1: put a ## phase name/u],
    ["## Phase\n- ok\nFOO: bar", /Line 3: start a line with/u],
    ["## Phase\n- ok\nCD: only | two", /Line 3: write CD:/u],
    ["## Phase\n- ok\nRESIST: fire much", /Line 3: write RESIST/u],
    ["## Phase\n- ok\nDURABILITY: high", /Line 3: write DURABILITY/u],
    ["## Phase\n- ok\nSUMMARY: a\nSUMMARY: b", /Line 4: use SUMMARY/u],
    ["SUMMARY: only a summary", /phases/u],
    ["## Phase\n- ok\nRESIST: holy 5", /school/u],
    [`## Phase\n- ${"x".repeat(201)}`, /phases #1 lines #1: 201 characters\. The most is 200/u],
  ];

  for (const [text, message] of refusals) {
    const result = parseStrategyEditText(text, "Boss");

    assert.equal(result.ok, false, text);
    assert.match(result.ok ? "" : result.error, message, text);
  }
});

test("an edit of a plan that exists has the limits of the addon, and the same count as the addon", () => {
  const parse = (text: string) => parseStrategyEditText(text, "Boss");
  const lines = Array.from({ length: 12 }, (_, index) => `- ${String(index).padStart(2, "0")} ${"z".repeat(88)}`);

  assert.ok(parse(`## Phase\n- ${"x".repeat(91)}`).ok);
  assert.ok(parse(`## Phase\n${lines.join("\n")}`).ok);
  assert.ok(parse(`## Phase\n- a\nCD: Pull | ${"o".repeat(STRATEGY_LIMITS.player)} | Heroism`).ok);
  assert.equal(parse(`## Phase\n- a\nCD: Pull | ${"o".repeat(STRATEGY_LIMITS.player + 1)} | Heroism`).ok, false);
  assert.equal(parse(`## ${"p".repeat(61)}\n- a`).ok, false, "the limit of the addon for a phase name is 60");
  const ADDON_HEADER = " · Wednesday".length;
  const filler = Array.from({ length: 4 }, (_, index) => `## Phase ${index}\n${Array.from({ length: 4 }, () => `- ${"x".repeat(200)}`).join("\n")}`);
  const text = (last: number) => [...filler, `## Last\n- ${"y".repeat(last)}`].join("\n");
  const probe = parse(text(1));

  assert.ok(probe.ok);
  const room = 1 + STRATEGY_LIMITS.editRenderedChars - ADDON_HEADER - strategyLength(probe.strategy);

  assert.ok(room > 1 && room <= 200, `the probe needs a last line of ${room}`);
  assert.ok(parse(text(room)).ok, "the addon count is exactly 3500");
  const over = parse(text(room + 1));

  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.error, /The text is 3501 characters\. The most is 3500\. Shorten it\./u);
});

test("a plan that the old rule allowed, with many different `when` values, still fits one embed", () => {
  const cooldowns = Array.from({ length: 40 }, (_, index) => ({ when: `${"w".repeat(12)} ${String(index).padStart(2, "0")}`, player: "Brindle", ability: "a".repeat(20) }));
  const phases = Array.from({ length: 4 }, (_, index) => ({ name: `Phase ${index}`, lines: Array.from({ length: 4 }, () => "l".repeat(88)) }));
  const old = { v: 1, boss: "Old Boss", night: "wednesday", phases, cooldowns, pull_check: { buffs: [], consumables: [], resistances: [] } };
  const stored = parseStoredStrategy(old);

  assert.ok(stored.ok, stored.ok ? "" : stored.error);
  assert.ok(strategyLength(stored.strategy) <= 3_500, "the old rule passed it");
  assert.match(renderBossStrategy({ ...stored.strategy, cooldowns: stored.strategy.cooldowns.slice(0, 1) }), /\*\*Cooldowns · /u, "a short plan is grouped");
  const rendered = renderBossStrategy(stored.strategy);

  assert.ok(rendered.length <= STRATEGY_LIMITS.embedChars, `${rendered.length} characters fit one embed`);
  assert.doesNotMatch(rendered, /Cooldowns ·/u, "the flat text is used when the grouped text is too long");
  assert.match(rendered, /\*\*Cooldowns\*\*\n- w{12} 00: Brindle, a{20}\n/u);
});

test("two spellings of a boss name are one boss", () => {
  assert.equal(bossKey("  Kael’thas   Sunstrider "), bossKey("kael'thas sunstrider"));
});

const FORUM = "810000000000000001";

const setup = decodeSetup({ forum_id: FORUM });

test("the setup is the forum, and an older setup with raid nights still reads", async () => {
  assert.equal(Option.isSome(decodeSetupOption({ forum_id: "forum" })), false, "a bad channel id");
  const { database, d1 } = openMigratedDatabase();

  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.readSetup())), null);
  await run(d1, Effect.flatMap(StrategyStore, store => store.saveSetup(setup, "900000000000000001", "2026-12-05T00:00:00.000Z")));
  assert.deepEqual(await run(d1, Effect.flatMap(StrategyStore, store => store.readSetup())), { forum_id: FORUM });
  const prod = `{"forum_id":"${FORUM}","nights":[{"key":"wednesday","label":"Raider","role_id":"820000000000000001"}]}`;

  database.prepare("UPDATE settings SET value = ? WHERE key = 'boss_strategy'").run(prod);
  assert.deepEqual(await run(d1, Effect.flatMap(StrategyStore, store => store.readSetup())), { forum_id: FORUM }, "the setup of the old shape works and drops the nights");
  database.exec("UPDATE settings SET value = '{broken' WHERE key = 'boss_strategy'");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.readSetup())), null, "a saved text that is not valid counts as no setup");
  database.close();
});

const LEAD = "900000000000000002";

const OTHER_LEAD = "900000000000000003";

const NOW = "2026-12-05T18:00:00.000Z";

const THREAD = "830000000000000001";

test("Confirm makes a draft live, replaces the old live strategy, and a second Confirm changes nothing", async () => {
  const { database, d1 } = openMigratedDatabase();
  const first = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy(), threadId: THREAD, draftedBy: LEAD, now: NOW })));

  assert.equal(first.status, "draft");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(first.id, LEAD, NOW, first.strategy))), "done");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(first.id, LEAD, "2026-12-05T18:01:00.000Z", first.strategy))), "already_live");
  const live = await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(first.id)));

  assert.equal(live?.status, "live");
  assert.equal(live?.decided_at, NOW, "the second click did not change the time");
  assert.equal(live?.decided_by, LEAD);

  const changed = strategy("kael'thas", { summary: "A new plan." });
  const second = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: changed, threadId: THREAD, draftedBy: OTHER_LEAD, now: NOW })));

  assert.notEqual(second.id, first.id);
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(second.id, OTHER_LEAD, "2026-12-05T19:00:00.000Z", second.strategy))), "done");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(first.id))))?.status, "replaced");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(second.id))))?.status, "live");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(first.id, LEAD, NOW, first.strategy))), "closed", "a replaced strategy cannot come back");
  assert.deepEqual((await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()))).map(row => [row.id, row.strategy.summary]), [[second.id, "A new plan."]]);
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM boss_strategies WHERE status = 'live'").get()?.["n"]), 1);
  database.close();
});

test("an older draft cannot replace a newer live strategy, and a bad row does not hide the others", async () => {
  const { database, d1 } = openMigratedDatabase();
  const older = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy(), threadId: THREAD, draftedBy: LEAD, now: NOW })));
  const newer = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy("Kael'thas", { summary: "Newer." }), threadId: THREAD, draftedBy: OTHER_LEAD, now: NOW })));

  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(newer.id, OTHER_LEAD, NOW, newer.strategy))), "done");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(older.id, LEAD, NOW, older.strategy))), "superseded");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(newer.id))))?.status, "live");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(older.id))))?.status, "draft");

  const vashj = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy("Vashj"), threadId: THREAD, draftedBy: LEAD, now: NOW })));
  await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(vashj.id, LEAD, NOW, vashj.strategy)));
  database.prepare("UPDATE boss_strategies SET content = '{broken' WHERE id = ?").run(vashj.id);
  assert.deepEqual((await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()))).map(row => row.id), [newer.id]);
  database.close();
});

test("a boss has one live plan, and another boss does not replace it", async () => {
  const { database, d1 } = openMigratedDatabase();
  const rows = [strategy("Kael'thas"), strategy("Kael'thas", { summary: "Newer plan." }), strategy("Vashj")];
  const ids: number[] = [];

  for (const item of rows) {
    const draft = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: item, threadId: THREAD, draftedBy: LEAD, now: NOW })));
    ids.push(draft.id);
    assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, NOW, draft.strategy))), "done");
  }

  assert.deepEqual((await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()))).map(row => `${row.boss_key}:${row.id}`), [`kael'thas:${ids[1]}`, `vashj:${ids[2]}`]);
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readLive("kael'thas"))))?.strategy.summary, "Newer plan.");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.readLive("nobody"))), null);
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.findNewer("kael'thas", ids[0] ?? 0, "someone"))), ids[1], "an edit that starts from the old plan is old");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.findNewer("kael'thas", ids[1] ?? 0, "someone"))), null);
  assert.throws(() => database.prepare("INSERT INTO boss_strategies (night, boss, boss_key, status, content, thread_id, drafted_by, created_at) VALUES ('wednesday', 'K', ?, 'live', '{}', 't', 'd', 'n')").run("kael'thas"), /UNIQUE/u, "the table keeps one live plan for each boss");
  database.close();
});

test("a plan that was confirmed before the pull sheet rule is read and stays live", async () => {
  const { database, d1 } = openMigratedDatabase();
  const old = { v: 1, boss: "Old Boss", summary: "s".repeat(300), phases: [{ name: "Phase", lines: ["l".repeat(190), "m".repeat(190)] }], cooldowns: [{ when: "w", player: "Brindle", ability: "Heroism" }], pull_check: { buffs: [], consumables: [], resistances: [] } };

  assert.equal(makeBossStrategy("Old Boss", { summary: old.summary, phases: old.phases, cooldowns: old.cooldowns, pull_check: old.pull_check }).ok, false, "a new draft with this text is refused");
  database.prepare("INSERT INTO boss_strategies (night, boss, boss_key, status, content, thread_id, drafted_by, created_at, decided_at) VALUES ('wednesday', 'Old Boss', 'old boss', 'live', ?, 't', 'd', 'n', 'n')").run(JSON.stringify({ ...old, night: "wednesday" }));
  const live = await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()));

  assert.equal(live.length, 1);
  assert.equal(live[0]?.strategy.summary?.length, 300);
  database.close();
});

test("the migration keeps every confirmed plan, and the newest live row of a boss stays live", () => {
  const directory = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
  const index = files.findIndex(name => name.startsWith("132_"));
  const last = files[index];
  const database = new DatabaseSync(":memory:");

  for (const name of files.slice(0, index)) database.exec(readFileSync(join(directory, name), "utf8"));
  const insert = database.prepare("INSERT INTO boss_strategies (night, boss, boss_key, status, content, thread_id, drafted_by, created_at) VALUES (?, ?, ?, ?, ?, 't', 'd', 'n')");

  insert.run("wednesday", "Kael", "kael", "live", '{"v":1,"night":"wednesday"}');
  insert.run("sunday", "Kael", "kael", "live", '{"v":1,"night":"sunday"}');
  insert.run("wednesday", "Vashj", "vashj", "live", '{"v":1}');
  insert.run("wednesday", "Vashj", "vashj", "replaced", '{"v":1}');
  insert.run("sunday", "Morogrim", "morogrim", "draft", '{"v":1}');
  database.exec(readFileSync(join(directory, last ?? ""), "utf8"));

  const rows = database.prepare("SELECT id, boss_key, status, content FROM boss_strategies ORDER BY id").all();

  assert.deepEqual(rows.map(row => `${String(row["boss_key"])}:${String(row["status"])}`), ["kael:replaced", "kael:live", "vashj:live", "vashj:replaced", "morogrim:draft"]);
  assert.equal(rows[1]?.["content"], '{"v":1,"night":"sunday"}', "the content is not changed");
  assert.equal(database.prepare("PRAGMA table_info(boss_strategies)").all().some(column => column["name"] === "night"), true, "the night column stays for the old Worker");
  assert.throws(() => insert.run("sunday", "Kael", "kael", "live", "{}"), /UNIQUE/u, "one live plan for each boss, whatever the night");
  assert.doesNotThrow(() => insert.run("wednesday", "Kael", "kael", "draft", "{}"), "the old Worker can still insert a draft with its night");
  assert.deepEqual(database.prepare("SELECT night FROM boss_strategies WHERE boss_key = 'kael' AND status = 'live'").all().map(row => row["night"]), ["sunday"], "an old Worker read still finds the night");
  database.close();
});

test("a plan that the bot saves is a plan that the bot reads, also with the full name of a shared first name", async () => {
  const { database, d1 } = openMigratedDatabase();
  const owner = "Abcdefghijkl Mnopqrstuvwx";
  const longest = "o".repeat(STRATEGY_LIMITS.player);
  const item = strategy("Kael'thas", { cooldowns: [{ when: "Pull", player: owner, ability: "Heroism" }, { when: "30%", player: longest, ability: "Shield Wall" }] });
  const draft = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: item, threadId: THREAD, draftedBy: LEAD, now: NOW })));
  const read = await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(draft.id)));

  assert.equal(read?.strategy.cooldowns[0]?.player, owner);
  assert.equal(read?.strategy.cooldowns[1]?.player, longest);
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: item, threadId: THREAD, draftedBy: LEAD, now: NOW })))).id, draft.id, "a retry finds a readable row");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, NOW, draft.strategy))), "done");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()))).length, 1);
  assert.deepEqual(parseStrategyEditText(strategyToEditText(item), "Kael'thas"), { ok: true, strategy: item }, "an edit of the plan reads it back");
  database.close();
});

test("Discard closes a draft, and a discarded or unknown draft cannot be confirmed", async () => {
  const { database, d1 } = openMigratedDatabase();
  const draft = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy(), threadId: THREAD, draftedBy: LEAD, now: NOW })));

  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.discard(draft.id, LEAD, NOW, draft.strategy))), "done");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.discard(draft.id, LEAD, NOW, draft.strategy))), "closed");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, LEAD, NOW, draft.strategy))), "closed");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(9_999, LEAD, NOW, draft.strategy))), "missing");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.discard(9_999, LEAD, NOW, draft.strategy))), "missing");
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(draft.id))))?.status, "discarded");
  assert.deepEqual(await run(d1, Effect.flatMap(StrategyStore, store => store.listLive())), []);
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.updateDraft(draft.id, strategy(), draft.strategy))), false, "a discarded draft cannot be edited");

  const live = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy("Vashj"), threadId: THREAD, draftedBy: LEAD, now: NOW })));
  await run(d1, Effect.flatMap(StrategyStore, store => store.confirm(live.id, LEAD, NOW, live.strategy)));
  const later = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: strategy("Vashj", { summary: "Other." }), threadId: THREAD, draftedBy: LEAD, now: NOW })));
  await run(d1, Effect.flatMap(StrategyStore, store => store.discard(later.id, LEAD, NOW, later.strategy)));
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(live.id))))?.status, "live");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.discard(live.id, LEAD, NOW, live.strategy))), "closed", "a live strategy is not discarded");
  database.close();
});

test("a retry of a draft uses the same row, and an edit changes the saved content", async () => {
  const { database, d1 } = openMigratedDatabase();
  const input = { strategy: strategy(), threadId: THREAD, draftedBy: LEAD, now: NOW };
  const first = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft(input)));
  const retry = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft(input)));

  assert.equal(retry.id, first.id, "a draft with no message is used again");
  const changed = strategy("Kael'thas", { summary: "Changed before the post." });
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ ...input, strategy: changed })))).id, first.id);
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(first.id))))?.strategy.summary, "Changed before the post.");

  await run(d1, Effect.flatMap(StrategyStore, store => store.setMessage(first.id, "840000000000000001")));
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ ...input, strategy: changed })))).id, first.id, "the same content after the post is the same draft");
  const next = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft(input)));

  assert.notEqual(next.id, first.id, "other content after the post is a new draft");
  assert.equal(await run(d1, Effect.flatMap(StrategyStore, store => store.updateDraft(first.id, strategy("Kael'thas", { summary: "Edited." }), changed))), true);
  assert.equal((await run(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(first.id))))?.strategy.summary, "Edited.");

  for (const row of database.prepare("SELECT content FROM boss_strategies").all()) assert.equal(JSON.parse(String(row["content"])).night, "wednesday");

  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 2);
  database.close();
});

test("a role heading replaces repeated role labels but keeps assignments and cross-role instructions", () => {
  const plan = strategy("Boss", { phases: [
    { name: "Tanks", lines: ["Tanks: Face away.", "tanks: Swap at two.", "Mira: Take {skull}.", "Healers: Move."] },
    { name: "Healers", lines: ["Healers: Dispel."] },
    { name: "Melee", lines: ["Melee: Stack."] },
    { name: "Ranged", lines: ["RANGED: Spread."] },
    { name: "Pull", lines: ["Tanks: Move first."] },
  ] });

  const card = renderBossStrategy(plan);

  assert.deepEqual(plan.phases[0]?.lines, ["Face away.", "Swap at two.", "Mira: Take {skull}.", "Healers: Move."]);
  assert.ok(card.includes("**Tanks**\n- Face away.\n- Swap at two.\n- Mira: Take 💀.\n- Healers: Move."));
  assert.ok(card.includes("**Healers**\n- Dispel.\n\n**Melee**\n- Stack.\n\n**Ranged**\n- Spread."));
  assert.ok(card.includes("**Pull**\n- Tanks: Move first."));
  const legacy = { ...plan, phases: [{ name: "Tanks", lines: ["Tanks: Face away."] }] };

  assert.ok(renderBossStrategy(legacy).includes("**Tanks**\n- Face away."));
  assert.match(strategyToEditText(legacy), /Tanks: Face away/u);
});

test("refusal text matches the exact Zod contract for combined array limits and edit bounds", () => {
  const refusal = (result: ReturnType<typeof makeBossStrategy>): string => {
    assert.equal(result.ok, false);

    return result.error;
  };

  assert.equal(
    refusal(makeBossStrategy("Boss", {
      ...body,
      phases: [{ name: "Phase 1", lines: ["a".repeat(95), "b", "c", "d", "e", "f", "g"] }],
    })),
    "phases #1 lines #1: 95 characters. The most is 90. Keep who and what, and cut the why. phases #1 lines: More than 6 lines in one phase. Keep the assignments and drop the rest.",
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", {
      ...body,
      phases: [{ name: "Phase 1", lines: ["b", "c", "d", "e", "f", "g", "a".repeat(95)] }],
    })),
    "phases #1 lines #7: 95 characters. The most is 90. Keep who and what, and cut the why. phases #1 lines: More than 6 lines in one phase. Keep the assignments and drop the rest.",
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", {
      ...body,
      phases: Array.from({ length: 6 }, (_, index) => ({ name: `P${index + 1}`, lines: [index === 0 ? "a".repeat(95) : "ok"] })),
    })),
    "phases #1 lines #1: 95 characters. The most is 90. Keep who and what, and cut the why. phases: More than 5 phases. Merge phases that have the same people on the same tasks.",
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", {
      ...body,
      cooldowns: Array.from({ length: 25 }, (_, index) => ({ when: index === 0 ? "x".repeat(45) : "Pull", player: "A", ability: "B" })),
    })),
    "cooldowns #1 when: 45 characters. The most is 40. Keep who and what, and cut the why. cooldowns: More than 24 cooldowns. Keep the ones that decide the fight.",
  );
  assert.equal(
    refusal(parseStrategyEditText("## P1\n- ok\nDURABILITY: 105", "Boss")),
    "pull_check min_durability_pct: Too big: expected number to be <=100",
  );
  assert.equal(
    refusal(parseStrategyEditText("## P1\n- ok\nDURABILITY: 0", "Boss")),
    "pull_check min_durability_pct: Too small: expected number to be >=1",
  );
  assert.equal(
    refusal(parseStrategyEditText("## P1\n- ok\nRESIST: fire 501", "Boss")),
    "pull_check resistances #1 min: Too big: expected number to be <=500",
  );
  assert.equal(
    refusal(parseStrategyEditText("## P1\n- ok\nRESIST: holy 100", "Boss")),
    'pull_check resistances #1 school: Invalid option: expected one of "fire"|"frost"|"nature"|"shadow"|"arcane"',
  );
  assert.equal(
    refusal(parseStrategyEditText(["## P1", `- ${"a".repeat(205)}`, ...Array.from({ length: 12 }, (_, index) => `- ok ${index}`)].join("\n"), "Boss")),
    "phases #1 lines #1: 205 characters. The most is 200. Keep who and what, and cut the why. phases #1 lines: More than 12 lines in one phase. Keep the assignments and drop the rest.",
  );
  assert.equal(
    refusal(parseStrategyEditText(["## P1", "- ok", `CONSUMABLE: ${"c".repeat(85)}`, ...Array.from({ length: 20 }, (_, index) => `CONSUMABLE: c${index}`)].join("\n"), "Boss")),
    "pull_check consumables #1: 85 characters. The most is 80. Keep who and what, and cut the why. pull_check consumables: Too big: expected array to have <=20 items",
  );
  assert.equal(
    refusal(parseStrategyEditText("SUMMARY: hi", "Boss")),
    "phases: Too small: expected array to have >=1 items",
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", { ...body, extra1: 1, extra2: 2 })),
    'Unrecognized keys: "extra1", "extra2"',
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", { ...body, pull_check: { ...body.pull_check, min_durability_pct: 105, extra: 1 } })),
    'pull_check min_durability_pct: Too big: expected number to be <=100 pull_check: Unrecognized key: "extra"',
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", { ...body, summary: "   " })),
    "summary: Too small: expected string to have >=1 characters summary: Use one line of text.",
  );
  assert.equal(
    refusal(makeBossStrategy("Boss", { ...body, pull_check: { ...body.pull_check, min_durability_pct: 50.5 } })),
    "pull_check min_durability_pct: Invalid input: expected int, received number",
  );
  assert.equal(
    refusal(parseStoredStrategy({ v: 2, boss: "Boss", ...body })),
    "v: Invalid input: expected 1",
  );
  assert.equal(
    refusal(parseStoredStrategy({ v: 1, ...body })),
    "boss: Invalid input: expected string, received undefined",
  );
});
