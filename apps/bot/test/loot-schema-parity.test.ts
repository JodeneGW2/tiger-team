import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { strictFields } from "../src/capabilities/contract.ts";
import { effectParameters } from "../src/capabilities/effect-parameters.ts";
import {
  bisListContract, GUIDE_SECTION_IDS, lootAddonDownloadsContract, lootGuideContract, lootHistoryContract, lootItemContract, lootStandingsContract, myAttendanceContract,
  myLootContract, myLootIncidentsContract, prizedLootListContract,
} from "../src/capabilities/loot-contracts.ts";

const LOOT_CONTRACTS = [
  myLootContract,
  lootItemContract,
  lootStandingsContract,
  lootHistoryContract,
  prizedLootListContract,
  lootGuideContract,
  lootAddonDownloadsContract,
  bisListContract,
  myAttendanceContract,
  myLootIncidentsContract,
] as const;

const EMPTY_PARAMETERS = '{"type":"object","properties":{},"additionalProperties":false}';

const EXPECTED_PARAMETERS = new Map<string, string>([
  ["my_loot", EMPTY_PARAMETERS],
  ["loot_item", '{"type":"object","properties":{"item":{"type":"string","maxLength":100,"description":"The item name, for example Fixture Blade."}},"required":["item"],"additionalProperties":false}'],
  ["loot_standings", '{"type":"object","properties":{"ledger":{"type":"string","enum":["ordinary","prized","offspec"],"description":"The list. Default ordinary."}},"additionalProperties":false}'],
  ["loot_history", '{"type":"object","properties":{"member":{"type":"string","maxLength":100,"description":"The winner: a main character name or a display name."},"item":{"type":"string","maxLength":100,"description":"An item name."},"limit":{"type":"integer","minimum":1,"maximum":40,"description":"How many rows. Default 10 (1 to 20) without scope; default 15 (1 to 40) with scope guild."},"scope":{"type":"string","enum":["guild"],"description":"Set to guild for guild-wide loot awards and Quartermaster drops. Leave out for the season\'s awards."},"query":{"type":"string","description":"With scope guild only: a name, item, boss or a few words to narrow the result."},"days":{"type":"integer","minimum":1,"maximum":365,"description":"With scope guild only: the window, in days. Default 90."}},"additionalProperties":false}'],
  ["prized_loot_list", EMPTY_PARAMETERS],
  ["loot_guide", '{"type":"object","properties":{"section":{"type":"string","enum":["raiders","loot-masters","officers","updates","privacy","faq"],"description":"Guide section: raiders, loot-masters, officers, updates, privacy, or faq."},"query":{"type":"string","maxLength":120,"description":"Keywords to search across the loot guide sections and topics."}},"additionalProperties":false}'],
  ["loot_addon_downloads", EMPTY_PARAMETERS],
  ["bis_list", '{"type":"object","properties":{"spec":{"type":"string","maxLength":40,"description":"The spec, for example holy, fury or beast mastery. Leave out for the caller\'s main."},"class":{"type":"string","maxLength":20,"description":"The class, for example priest. Needed only when the spec fits two classes and the member named one."}},"additionalProperties":false}'],
  ["my_attendance", '{"type":"object","properties":{"limit":{"type":"integer","minimum":1,"maximum":30,"description":"How many raids to list. Default 10."}},"additionalProperties":false}'],
  ["my_loot_incidents", EMPTY_PARAMETERS],
]);

test("each loot contract keeps its exact parameter JSON and key order", () => {
  assert.equal(LOOT_CONTRACTS.length, EXPECTED_PARAMETERS.size);

  for (const contract of LOOT_CONTRACTS) {
    const expected = EXPECTED_PARAMETERS.get(contract.name);
    assert.ok(expected !== undefined, contract.name);
    assert.equal(JSON.stringify(contract.parameters), expected, contract.name);

    if (contract !== lootHistoryContract) {
      assert.equal(JSON.stringify(effectParameters(contract.input, contract.decodeOptions)), expected, `${contract.name} projection`);
    }

    assert.equal(JSON.stringify(toolDefinition(contract).function.parameters), expected, `${contract.name} definition`);
  }
});

test("loot input schemas preserve defaults, bounds, trimming, strictness, and encode checks", () => {
  const decodeItem = Schema.decodeUnknownResult(lootItemContract.input);
  const encodeItem = Schema.encodeResult(lootItemContract.input);

  assert.deepEqual(decodeItem({ item: "  Fixture Blade  " }, lootItemContract.decodeOptions), Schema.decodeUnknownResult(lootItemContract.input)({ item: "Fixture Blade" }));
  assert.ok(Result.isSuccess(decodeItem({ item: `  ${"x".repeat(100)}  ` }, lootItemContract.decodeOptions)));
  assert.ok(Result.isFailure(decodeItem({ item: "x".repeat(101) }, lootItemContract.decodeOptions)));
  assert.ok(Result.isFailure(decodeItem({ item: "" }, lootItemContract.decodeOptions)));
  assert.ok(Result.isFailure(decodeItem({ item: "   " }, lootItemContract.decodeOptions)));
  assert.ok(Result.isFailure(decodeItem({}, lootItemContract.decodeOptions)));
  assert.ok(Result.isFailure(decodeItem({ item: "x", extra: 1 }, lootItemContract.decodeOptions)));
  assert.ok(Result.isSuccess(encodeItem({ item: "Fixture Blade" })));
  assert.ok(Result.isFailure(encodeItem({ item: "  Fixture Blade  " })));

  const decodeStandings = Schema.decodeUnknownSync(lootStandingsContract.input);
  assert.deepEqual(decodeStandings({}, lootStandingsContract.decodeOptions), { ledger: "ordinary" });
  assert.deepEqual(decodeStandings({ ledger: "prized" }, lootStandingsContract.decodeOptions), { ledger: "prized" });
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootStandingsContract.input)({ ledger: undefined }, lootStandingsContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootStandingsContract.input)({ ledger: "invalid" }, lootStandingsContract.decodeOptions)));

  const decodeHistory = Schema.decodeUnknownSync(lootHistoryContract.input);
  assert.deepEqual(decodeHistory({}, lootHistoryContract.decodeOptions), { limit: 10 });
  assert.deepEqual(decodeHistory({ member: "  Garrick ", item: " Blade ", limit: 20 }, lootHistoryContract.decodeOptions), { member: "Garrick", item: "Blade", limit: 20 });
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ member: "x".repeat(101) }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ limit: 0 }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ limit: 21 }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ limit: 1.5 }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ days: 7 }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ query: "Blade" }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ scope: "season" }, lootHistoryContract.decodeOptions)));
  assert.deepEqual(decodeHistory({ scope: "guild" }, lootHistoryContract.decodeOptions), { scope: "guild", days: 90, limit: 15 });
  assert.deepEqual(decodeHistory({ scope: "guild", query: "  Blade ", days: 365, limit: 40 }, lootHistoryContract.decodeOptions), { scope: "guild", query: "Blade", days: 365, limit: 40 });
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ scope: "guild", member: "Garrick" }, lootHistoryContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ scope: "guild", limit: 41 }, lootHistoryContract.decodeOptions)));

  const decodeGuide = Schema.decodeUnknownSync(lootGuideContract.input);
  assert.deepEqual(decodeGuide({}, lootGuideContract.decodeOptions), {});

  for (const section of GUIDE_SECTION_IDS) assert.deepEqual(decodeGuide({ section }, lootGuideContract.decodeOptions), { section });
  assert.deepEqual(decodeGuide({ query: "  claim " }, lootGuideContract.decodeOptions), { query: "claim" });
  assert.ok(Result.isSuccess(Schema.decodeUnknownResult(lootGuideContract.input)({ query: "x".repeat(120) }, lootGuideContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootGuideContract.input)({ query: "x".repeat(121) }, lootGuideContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootGuideContract.input)({ section: "unknown" }, lootGuideContract.decodeOptions)));

  const decodeBis = Schema.decodeUnknownSync(bisListContract.input);
  assert.deepEqual(decodeBis({}, bisListContract.decodeOptions), {});
  assert.deepEqual(decodeBis({ spec: " holy ", class: " priest " }, bisListContract.decodeOptions), { spec: "holy", class: "priest" });
  assert.ok(Result.isSuccess(Schema.decodeUnknownResult(bisListContract.input)({ spec: "x".repeat(40), class: "x".repeat(20) }, bisListContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(bisListContract.input)({ spec: "x".repeat(41) }, bisListContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(bisListContract.input)({ class: "x".repeat(21) }, bisListContract.decodeOptions)));

  const decodeAttendance = Schema.decodeUnknownSync(myAttendanceContract.input);
  assert.deepEqual(decodeAttendance({}, myAttendanceContract.decodeOptions), { limit: 10 });
  assert.deepEqual(decodeAttendance({ limit: 30 }, myAttendanceContract.decodeOptions), { limit: 30 });
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(myAttendanceContract.input)({ limit: 0 }, myAttendanceContract.decodeOptions)));
  assert.ok(Result.isFailure(Schema.decodeUnknownResult(myAttendanceContract.input)({ limit: 31 }, myAttendanceContract.decodeOptions)));

  for (const contract of [myLootContract, prizedLootListContract, lootAddonDownloadsContract, myLootIncidentsContract]) {
    assert.deepEqual(Schema.decodeUnknownSync(contract.input)({}, contract.decodeOptions), {}, contract.name);
    assert.ok(Result.isFailure(Schema.decodeUnknownResult(contract.input)({ extra: true }, contract.decodeOptions)), contract.name);
  }
});

test("effectParameters derives bounds, enums, annotated defaults, descriptions, optionality, strictness, empty properties, and defs", () => {
  const trimmedName = Schema.String.pipe(
    Schema.decodeTo(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(24)), SchemaTransformation.trim()),
  );

  assert.equal(Schema.is(trimmedName)("x"), false);
  assert.equal(Schema.is(trimmedName)("🌱"), true);

  const probe = Schema.Struct({
    name: trimmedName.annotate({ description: "Required trimmed name." }),
    code: Schema.String.check(Schema.isPattern(/^[a-z]+$/u)).annotate({ description: "Lowercase code." }),
    mode: Schema.Literals(["fast", "full"]).annotate({ description: "Execution mode.", default: "fast" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed<"fast">("fast"))),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(50)).annotate({ description: "Optional note." })),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({ description: "Row limit.", default: 10 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
  });

  assert.equal(
    JSON.stringify(effectParameters(probe, strictFields)),
    '{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":24,"description":"Required trimmed name."},"code":{"type":"string","pattern":"^[a-z]+$","description":"Lowercase code."},"mode":{"type":"string","enum":["fast","full"],"description":"Execution mode.","default":"fast"},"note":{"type":"string","maxLength":50,"description":"Optional note."},"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Row limit.","default":10}},"required":["name","code"],"additionalProperties":false}',
  );

  const open = effectParameters(Schema.Struct({ tag: Schema.String }));
  assert.equal(JSON.stringify(open), '{"type":"object","properties":{"tag":{"type":"string"}},"required":["tag"],"additionalProperties":true}');

  const empty = effectParameters(Schema.Record(Schema.String, Schema.Never), strictFields);
  assert.equal(JSON.stringify(empty), EMPTY_PARAMETERS);

  const entry = Schema.Struct({ label: Schema.String }).annotate({ identifier: "ProbeEntry" });
  const withDefs = effectParameters(Schema.Struct({ entry }), strictFields);
  assert.ok("$defs" in withDefs, "identified nested schemas keep $defs");
  assert.deepEqual(withDefs.$defs, { ProbeEntry: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } });
  assert.equal(Object.keys(withDefs).at(-1), "$defs");

  assert.throws(() => effectParameters(Schema.String), /object Effect schema/u);
  assert.throws(() => effectParameters(Schema.Struct({})), /object Effect schema/u);
  assert.throws(() => effectParameters(Schema.Struct({ value: Schema.String }).pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transform({ decode: ({ value }) => value, encode: value => ({ value }) })))), /object Effect schema/u);
});
