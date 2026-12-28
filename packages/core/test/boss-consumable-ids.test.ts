import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "../src/schema.ts";
import {
  bossStrategySchema, GAME_ID_MAX, makeBossStrategy, parseStoredStrategy, parseStrategyEditText, renderBossStrategy, strategyBodySchema, strategyToEditText,
  withConsumableIds, type BossStrategy, type ConsumableId, type StrategyJson,
} from "../src/boss-strategy.ts";

const GREATER = "Greater Nature Protection Potion";

const decodeBossStrategy = Schema.decodeUnknownOption(bossStrategySchema, strictFields);

const decodeStrategyBody = Schema.decodeUnknownOption(strategyBodySchema, strictFields);

const NATURE = { name: GREATER, item_id: 13458, aura_spell_id: 17546 } satisfies ConsumableId;

const body = {
  phases: [{ name: "Phase 1", lines: ["{skull} tanks the boss."] }],
  cooldowns: [],
  pull_check: { buffs: [], consumables: [GREATER, "Flask of the Titans"], resistances: [] },
};

function plan(): BossStrategy {
  const made = makeBossStrategy("Kael'thas", body);

  assert.ok(made.ok, made.ok ? "" : made.error);

  return made.strategy;
}

const withIds = (ids: readonly ConsumableId[]): BossStrategy => withConsumableIds(plan(), ids);

test("a strategy keeps the game IDs of a consumable, and the Discord text and the edit text hide them", () => {
  const strategy = withIds([NATURE, { name: "Flask of the Titans", item_id: 13510 }]);

  assert.deepEqual(strategy.pull_check.consumable_ids, [NATURE, { name: "Flask of the Titans", item_id: 13510 }]);
  assert.equal(Option.isSome(decodeBossStrategy(strategy)), true);

  for (const text of [renderBossStrategy(strategy), strategyToEditText(strategy)]) assert.doesNotMatch(text, /13458|17546|13510|item_id|consumable_ids/u);
});

test("a strategy with no IDs stays valid and has no ID key", () => {
  const strategy = plan();

  assert.equal("consumable_ids" in strategy.pull_check, false);
  assert.equal(withConsumableIds(strategy, []).pull_check.consumable_ids, undefined);
  const stored = parseStoredStrategy({ v: 1, boss: "Old Boss", night: "wednesday", ...body });

  assert.ok(stored.ok);
  assert.equal("consumable_ids" in stored.strategy.pull_check, false);
});

test("an ID list must name each consumable exactly and at most once, with IDs from 1 to 2147483647", () => {
  const refused = (ids: readonly unknown[]): boolean => Option.isNone(decodeBossStrategy({ ...plan(), pull_check: { ...plan().pull_check, consumable_ids: ids } }));

  assert.equal(refused([NATURE]), false);
  assert.equal(refused([{ name: "greater nature protection potion", item_id: 13458 }]), true, "another spelling is another name");
  assert.equal(refused([{ name: "Unlisted Potion", item_id: 5 }]), true, "a name that is not a consumable");
  assert.equal(refused([NATURE, { name: GREATER, item_id: 13459 }]), true, "a name twice");

  for (const item_id of [0, -1, 1.5, GAME_ID_MAX + 1, "13458"]) assert.equal(refused([{ name: GREATER, item_id }]), true, String(item_id));
  assert.equal(refused([{ name: GREATER, item_id: GAME_ID_MAX, aura_spell_id: GAME_ID_MAX }]), false);

  for (const aura_spell_id of [0, 1.5, GAME_ID_MAX + 1]) assert.equal(refused([{ name: GREATER, item_id: 1, aura_spell_id }]), true, `aura ${aura_spell_id}`);
  assert.equal(refused([{ name: GREATER, item_id: 1, extra: true }]), true, "no other field");
});

test("a stored row whose IDs do not match its names is refused, and a row with matching IDs is read", () => {
  const row = (ids: StrategyJson) => parseStoredStrategy({ v: 1, boss: "Boss", ...body, pull_check: { ...body.pull_check, consumable_ids: ids } });

  assert.equal(row([NATURE]).ok, true);
  assert.equal(row([{ name: "Other", item_id: 1 }]).ok, false);
});

test("the agent cannot give game IDs", () => {
  const input = { ...body, pull_check: { ...body.pull_check, consumable_ids: [NATURE] } };

  assert.equal(Option.isSome(decodeStrategyBody(body)), true);
  assert.equal(Option.isSome(decodeStrategyBody(input)), false);
});

test("withConsumableIds drops earlier IDs, a name that is not a consumable, a repeated name and an invalid ID", () => {
  const first = withIds([NATURE]);
  const renamed = withConsumableIds({ ...first, pull_check: { ...first.pull_check, consumables: ["Nature Protection Potion"] } }, []);

  assert.equal("consumable_ids" in renamed.pull_check, false, "the earlier list is gone");
  const strategy = withIds([NATURE, { name: GREATER, item_id: 99 }, { name: "Unlisted", item_id: 5 }, { name: "Flask of the Titans", item_id: 0 }]);

  assert.deepEqual(strategy.pull_check.consumable_ids, [NATURE]);
});

function replaceOnce(text: string, target: string, replacement: string): string {
  assert.equal(text.split(target).length, 2);

  return text.replace(target, replacement);
}

test("an edit keeps the IDs of a consumable whose name is the same, and drops the others", () => {
  const known = [NATURE, { name: "Flask of the Titans", item_id: 13510 }];
  const text = strategyToEditText(plan());
  const same = parseStrategyEditText(`${text}\nBUFF: Fortitude`, "Kael'thas", known);

  assert.ok(same.ok);
  assert.deepEqual(same.strategy.pull_check.consumable_ids, known);

  const renamed = parseStrategyEditText(replaceOnce(text, `CONSUMABLE: ${GREATER}`, "CONSUMABLE: Nature Protection Potion"), "Kael'thas", known);

  assert.ok(renamed.ok);
  assert.deepEqual(renamed.strategy.pull_check.consumable_ids, [known[1]], "the old ID does not move to the new item");

  const respelled = parseStrategyEditText(replaceOnce(text, `CONSUMABLE: ${GREATER}`, `CONSUMABLE: ${GREATER.toLowerCase()}`), "Kael'thas", [NATURE]);

  assert.ok(respelled.ok);
  assert.equal("consumable_ids" in respelled.strategy.pull_check, false);

  const removed = parseStrategyEditText(replaceOnce(text, `CONSUMABLE: ${GREATER}\n`, ""), "Kael'thas", [NATURE]);

  assert.ok(removed.ok);
  assert.equal("consumable_ids" in removed.strategy.pull_check, false);
});

test("an edit with spaces around a consumable name keeps its ID, and an edit with no known IDs has none", () => {
  const spaced = parseStrategyEditText(replaceOnce(strategyToEditText(plan()), `CONSUMABLE: ${GREATER}`, `CONSUMABLE:   ${GREATER}  `), "Kael'thas", [NATURE]);

  assert.ok(spaced.ok);
  assert.deepEqual(spaced.strategy.pull_check.consumable_ids, [NATURE]);
  const none = parseStrategyEditText(strategyToEditText(plan()), "Kael'thas");

  assert.ok(none.ok);
  assert.equal("consumable_ids" in none.strategy.pull_check, false);
});

test("an edit text that tries to carry an ID is refused", () => {
  const result = parseStrategyEditText(`${strategyToEditText(plan())}\nCONSUMABLE_ID: ${GREATER} | 13458`, "Kael'thas");

  assert.equal(result.ok, false);
});
