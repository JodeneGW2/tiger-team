import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { findLua, runAddon, runRetention } from "./adapters/addon.ts";
import { runBot, runDraw, runSeasonChange } from "./adapters/bot.ts";
import { handCases, withOfficers } from "./cases.ts";
import { caseId, compare, count, shrink, type Difference } from "./compare.ts";
import { generateScenario } from "./generator.ts";
import { knownDefects, reviewedRunHashes } from "./known-defects.ts";
import { firstSeason, ledgers, retainedEvents, simulate, type Scenario } from "./oracle.ts";
import { fraction, raidInputs } from "./replay.ts";

const lua = findLua();

if (process.env.LOOT_SIM_REQUIRE_LUA === "1") assert.ok(lua, "Lua 5.1 is unavailable. Use nix develop .#addon.");

const scenarioCount = Number(process.env.LOOT_SIM_RAIDS ?? "60");

const selected = process.env.LOOT_SIM_REPLAY;

assert.ok(Number.isSafeInteger(scenarioCount) && scenarioCount > 0, "LOOT_SIM_RAIDS must be a positive integer.");

type CheckedDifference = Difference & { readonly scenario: string; readonly finding: string };

function classify(scenario: string, difference: Difference): CheckedDifference {
  const input = { ...difference, scenario };
  const checked = knownDefects.find(({ match }) => match(input));

  return { ...input, finding: checked?.id ?? "unclassified" };
}

function encode<T>(value: T): string {
  const serialized = JSON.stringify(value, (_key, entry) => Array.isArray(entry) && Predicate.isBigInt(entry[0])
    ? entry.join("/") : entry);

  return serialized;
}

async function replay(scenario: Scenario, focus?: CheckedDifference, runLua = lua) {
  const results = [];

  for (const input of raidInputs(scenario)) {
    if (focus && focus.raid !== input.raid.id) continue;
    const bot = await runBot(input);
    const [addon] = runLua ? runAddon(runLua, [input]) : [];
    const comparisons = [compare(input, "bot", bot)];

    if (addon) comparisons.push(compare(input, "addon", addon), compare(input, "outbox", await runBot(input, addon.outbox)));
    const changes = comparisons.flatMap(({ differences }) => differences.map((difference) => classify(scenario.id, difference)));

    results.push({ input, oracle: input.expected, bot, addon, comparisons, changes });
  }

  return results;
}

const decodeAwardKey = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.String, selection: Schema.optional(Schema.Struct({
  winner: Schema.String, ledger: Schema.String, group: Schema.String,
})) }));

function sameOutcome(left: CheckedDifference["expected"], right: CheckedDifference["expected"]): boolean {
  const before = decodeAwardKey(left);
  const after = decodeAwardKey(right);

  return Option.isSome(before) && Option.isSome(after) && encode(before.value) === encode(after.value);
}

async function explain(scenario: Scenario, focus: CheckedDifference): Promise<string> {
  const same = (diff: CheckedDifference) => diff.side === focus.side && diff.raid === focus.raid &&
    diff.key === focus.key && diff.field === focus.field && diff.finding === focus.finding &&
    diff.onlyTurns === focus.onlyTurns &&
    (focus.field === "award" ? sameOutcome(diff.expected, focus.expected) && sameOutcome(diff.actual, focus.actual)
      : focus.field === "ledger" || encode(diff.expected) === encode(focus.expected) && encode(diff.actual) === encode(focus.actual));

  const minimal = await shrink(scenario, async (candidate) => (await replay(candidate, focus))
    .some(({ changes }) => changes.some(same)));

  const result = (await replay(minimal, focus)).find(({ changes }) => changes.some(same));
  const match = result?.changes.find(same);

  return encode({
    finding: focus.finding, seedOrCase: scenario.id, raid: focus.raid, comparison: match ?? focus, replay: minimal,
    results: result ? { oracle: result.oracle, bot: result.bot, addon: result.addon ?? { not_applicable: "Lua 5.1 is unavailable." } } : null,
  });
}

test("The bot uses the same saved first-season draw", async (t) => {
  const draw = { season: "first", seed: "fixed", roster: ["Alex", "Blair", "Casey", "Drew"] };
  const expected = firstSeason(draw);

  assert.deepEqual(await runDraw(draw), ledgers.map((ledger) => expected.ledgers[ledger].map(({ member }) => member)));
  t.diagnostic("not_applicable 1. The addon consumes the saved first-season turns.");
});

test("The bot opens the next season with the inherited order of the oracle (loot rule 36, policy sections 6 and 7)", async (t) => {
  let compared = 0;
  let corrected = 0;

  for (const scenario of [...Array.from({ length: Math.min(scenarioCount, 200) }, (_, index) => generateScenario(index)), ...handCases]) {
    if (selected && scenario.id !== selected) continue;

    for (const entry of simulate(withOfficers(scenario)).snapshots) {
      if (entry.status !== "saved") continue;

      if (entry.transition.version > 1 || entry.transition.correctedClosing !== undefined) {
        corrected += 1;
        continue;
      }

      const opened = await runSeasonChange({ members: withOfficers(scenario).members, source: entry.source, name: entry.transition.to, at: entry.boundaryAt });

      for (const ledger of ledgers) {
        assert.deepEqual(opened[ledger], entry.target.ledgers[ledger].map(({ member, credit, turn }) => ({ member, credit: fraction(credit), turn })).sort((left, right) => left.turn - right.turn),
          `${scenario.id}: the ${ledger} ledger of ${entry.transition.to}`);
      }

      compared += 1;
    }
  }

  if (compared === 0 && selected !== undefined) {
    t.skip(`The selected scenario ${selected} has no saved season change to compare.`);

    return;
  }

  assert.ok(compared > 0, "The generated scenarios have a season change.");
  t.diagnostic(`Compared ${compared} season changes with the oracle.`);
  t.diagnostic(`not_applicable ${corrected}. bot corrected season snapshot with a new version: an officer repairs it.`);
});

test("Addon acknowledgement and retention", { skip: lua ? false : "Lua 5.1 is unavailable. Use nix develop .#addon." }, () => {
  assert.ok(lua);
  const [input] = raidInputs(withOfficers(handCases[0] ?? generateScenario(0)));
  assert.ok(input);
  const events = [1, 2, 3, 4, 5].map((sequence) => ({ sequence, acknowledgedAt: sequence <= 2 ? 10 : undefined }));
  const day30 = 30 * 86400;

  for (const age of [0, day30 - 1, day30]) {
    assert.deepEqual(runRetention(lua, input, 50, age), retainedEvents(events, 10 + age).map(({ sequence }) => sequence));
  }

  assert.deepEqual(runRetention(lua, input, 3, 0), events.map(({ sequence }) => sequence));
});

test("Bot and addon follow the loot policy or reproduce a reviewed difference", async (t) => {
  const seed = selected?.match(/^seed-(\d+)$/u)?.[1];

  const candidates = seed === undefined
    ? selected ? handCases : [...Array.from({ length: scenarioCount }, (_, index) => generateScenario(index)), ...handCases]
    : [generateScenario(Number(seed))];

  const scenarios = candidates.flatMap((scenario) => !selected || scenario.id === selected ? [withOfficers(scenario)] : []);

  const coverage = new Map<string, number>();

  const notApplicable = new Map([
    ["uploader: local JSON lines archive belongs to the Go uploader", 1],
    ["D1: point-in-time restore belongs to the hosted service", 1],
  ]);

  const seen = new Map<string, number>();
  const first = new Map<string, { readonly scenario: Scenario; readonly difference: CheckedDifference }>();
  const fingerprint = createHash("sha256");
  const unknowns: CheckedDifference[] = [];
  let firstUnknown: { readonly scenario: Scenario; readonly difference: CheckedDifference } | undefined;

  assert.ok(scenarios.length > 0, "LOOT_SIM_REPLAY must name an available seed or hand case.");

  for (let start = 0; start < scenarios.length; start += 6) {
    const slice = scenarios.slice(start, start + 6).flatMap(raidInputs);
    const addon = lua ? runAddon(lua, slice) : [];

    for (const [index, input] of slice.entries()) {
      const server = await runBot(input);
      const local = addon[index];
      const results = [compare(input, "bot", server)];

      if (local) {
        const chained = await runBot(input, local.outbox);
        results.push(compare(input, "addon", local), compare(input, "outbox", chained));
      } else count(notApplicable, "addon Lua 5.1 unavailable. Use nix develop .#addon");

      for (const result of results) {
        for (const [reason, total] of result.notApplicable) count(notApplicable, reason, total);

        for (const difference of result.differences) {
          const checked = classify(input.scenario.id, difference);

          fingerprint.update(encode(checked));
          count(seen, checked.finding);

          if (!first.has(checked.finding)) first.set(checked.finding, { scenario: input.scenario, difference: checked });

          if (checked.finding === "unclassified") {
            unknowns.push(checked);
            firstUnknown ??= { scenario: input.scenario, difference: checked };
          }
        }
      }

      const group = input.scenario.id.startsWith("seed-") ? `generated ${input.raid.id}` : caseId(input.scenario.id, input.raid.id);
      count(coverage, group);
    }
  }

  for (const [label, total] of coverage) t.diagnostic(`Compared ${total} raid inputs for ${label}.`);

  for (const [reason, total] of notApplicable) t.diagnostic(`not_applicable ${total}. ${reason}.`);

  for (const [id, total] of seen) t.diagnostic(`${id} differs in ${total} observations.`);
  const digest = fingerprint.digest("hex");
  t.diagnostic(`Difference fingerprint ${digest}.`);

  if (process.env.LOOT_SIM_SHOW_REPLAYS === "1") {
    for (const item of first.values()) t.diagnostic(await explain(item.scenario, item.difference));
  }

  if (firstUnknown) {
    for (const diff of unknowns.slice(0, 50)) t.diagnostic(encode(diff));
    assert.fail(await explain(firstUnknown.scenario, firstUnknown.difference));
  }

  if (!selected && scenarioCount >= 6) {
    for (const { id, finding } of knownDefects) {
      if (id === "addon-outbox-cap" || (!lua && id.startsWith("addon-"))) continue;
      assert.ok(seen.has(id), `The reviewed difference ${id} did not occur. ${finding}`);
    }
  }

  const exact = reviewedRunHashes.get(scenarioCount);

  if (exact && lua && !selected) assert.equal(digest, exact, "A reviewed result changed. Run with LOOT_SIM_SHOW_REPLAYS=1.");
});
