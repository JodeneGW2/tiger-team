import assert from "node:assert/strict";
import { test } from "node:test";
import type { ForeverMatch } from "../src/game-lookup.ts";
import { checkMacro, createForeverLookupCache, foreverLookup, macroTool } from "../src/wow-macro.ts";
import { runPure } from "./run-effect.ts";

const SHIELD = "#showtooltip\n/cast [@mouseover,help,nodead][help,nodead][@player] Power Word: Shield";

const spell = (name: string): ForeverMatch => ({ kind: "spell", id: 1, name, summary: undefined, category: "Abilities / Priest", rank: "Rank 1" });

const lookupOf = (names: readonly string[], down = false) => async (name: string): Promise<readonly ForeverMatch[] | null> => down ? null : names.flatMap(known => known.toLowerCase() === name.toLowerCase() ? [spell(known)] : []);

test("tooltip checks each conditional clause", async () => {
  const lookup = lookupOf(["Renew", "Flash Heal"]);
  const report = await checkMacro("#showtooltip [mod] Renew; [nomod] Flash Heal", lookup);
  assert.equal(report.ok, true);
  const invalid = await checkMacro("#showtooltip Renew; [bogus] Flash Heal", lookup);
  assert.match(invalid.issues[0]?.message ?? "", /not a macro option/u);
});

test("tooltip accepts slots and numeric item and spell IDs", async () => {
  for (const value of ["13", "item:123", "spell:123"]) {
    const report = await checkMacro(`#showtooltip ${value}\n/use ${value}`, lookupOf([]));
    assert.equal(report.ok, true, value);
    assert.deepEqual(report.names, []);
  }
});

test("a tooltip and a cast keep the toggle prefix in the macro only", async () => {
  const report = await checkMacro("#showtooltip !Auto Shot\n/cast !Auto Shot", lookupOf(["Auto Shot"]));
  assert.equal(report.ok, true);
  assert.equal(report.names[0]?.name, "Auto Shot");
  assert.match(report.codeBlock ?? "", /#showtooltip !Auto Shot\n\/cast !Auto Shot/u);
});

test("a lookup outage is a warning, never an error: the macro still has its code block", async () => {
  const report = await checkMacro("#showtooltip\n/cast [@mouseover,help,nodead] Pain Suppression\n/use Healing Potion", lookupOf([], true));

  assert.equal(report.ok, true);
  assert.ok(report.codeBlock?.startsWith("```"));
  assert.deepEqual(report.issues.map(issue => issue.severity), ["warning"], "the spell of the local list passes, the item gets one warning");
  assert.match(report.issues[0]?.message ?? "", /Healing Potion.*not verified.*not an error/u);
  assert.equal(report.names.find(name => name.name === "Pain Suppression")?.source, "local list");
});

test("a common macro passes with no network and no issue", async () => {
  const report = await checkMacro(SHIELD, lookupOf([], true));

  assert.equal(report.ok, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.codeBlock, `\`\`\`\n${SHIELD}\n\`\`\``);
});

test("only an answer of the lookup proves a spell missing", async () => {
  const missing = await checkMacro("#showtooltip\n/cast Mind Blast Supreme", lookupOf(["Power Word: Shield"]));

  assert.equal(missing.ok, false);
  assert.match(missing.issues[0]?.message ?? "", /is not a spell or item in WoW Forever/u);
  assert.equal(missing.codeBlock, undefined);

  const unknownDuringOutage = await checkMacro("#showtooltip\n/cast Mind Blast Supreme", lookupOf([], true));

  assert.equal(unknownDuringOutage.ok, true, "an outage does not prove a name missing");
});

test("a typo offers only the close names", async () => {
  const report = await checkMacro("#showtooltip\n/cast Mind Blats", async () => [spell("Mind Blast"), spell("Mind Flay"), spell("Smite")]);

  assert.equal(report.ok, false);
  assert.deepEqual(report.names[0]?.suggestions, ["Mind Blast"]);
  assert.match(report.issues[0]?.message ?? "", /Did you mean: Mind Blast\?$/u);
});

test("real problems stay errors: length, a missing API, broken syntax", async () => {
  const long = await checkMacro(`#showtooltip\n/cast Power Word: Shield\n/run ${"x".repeat(300)}`, lookupOf([], true));
  const api = await checkMacro('#showtooltip\n/run if GetSpellCooldown("Power Word: Shield")==0 then print("ready") end', lookupOf([], true));

  assert.equal(long.ok, false);
  assert.match(long.issues.map(issue => issue.message).join("\n"), /limit is 255/u);
  assert.equal(api.ok, false);
  assert.match(api.issues.map(issue => issue.message).join("\n"), /GetSpellCooldown is missing on the Forever client/u);
});

test("a rank cannot be confirmed during an outage and gets a warning", async () => {
  const report = await checkMacro("#showtooltip\n/cast Power Word: Shield(Rank 3)", lookupOf([], true));

  assert.equal(report.ok, true);
  assert.match(report.issues.map(issue => issue.message).join("\n"), /could not confirm rank 3/u);
});

test("the lookup keeps an answer of Wowhead and does not keep a failure", async () => {
  const cache = createForeverLookupCache();
  let calls = 0;
  let down = true;

  const transport: typeof fetch = async () => {
    calls += 1;

    return down ? new Response(null, { status: 403 }) : Response.json({ results: [{ type: 6, id: 17, name: "Renew", rank: "Rank 1", pinBreadcrumb: ["Abilities", "Priest"] }] });
  };

  const lookup = foreverLookup(transport, cache);

  assert.equal(await lookup("Renew"), null);
  down = false;
  assert.equal((await lookup("Renew"))?.[0]?.name, "Renew", "the failure was not kept");
  const used = calls;
  assert.equal((await foreverLookup(transport, cache)("renew"))?.[0]?.name, "Renew");
  assert.equal(calls, used, "a new lookup sharing the cache reads the kept answer");
  down = true;
  assert.equal((await foreverLookup(transport, cache)("Renew"))?.[0]?.name, "Renew", "an outage after an answer does not hide it");
});

test("macro checks retain their report and reject bad input before lookup", async () => {
  const lookup = lookupOf([], true);
  const tool = macroTool(lookup);
  const macro = "/use Healing Potion";

  for (const raw of ["{}", "not json", '{"macro":""}', '{"macro":"x","extra":1}', JSON.stringify({ macro: "🎉".repeat(4001) })]) {
    assert.equal(await runPure(tool.run(raw)), '{"error":"Give the macro text in the macro field."}');
  }

  const expected = { source: "WoW Forever client rules and the Wowhead Forever database", ...await checkMacro(macro, lookup) };
  assert.equal(await runPure(tool.run(JSON.stringify({ macro }))), JSON.stringify(expected));
  const long = await runPure(tool.run(JSON.stringify({ macro: "🎉".repeat(4000) })));
  assert.equal(JSON.parse(long).characters, 4000);
  assert.equal(JSON.parse(long).ok, false);
});

test("macro lookup treats malformed Wowhead responses as unavailable without caching and keeps valid empty arrays as misses", async () => {
  const malformedCases: readonly [string, () => Response][] = [
    ["missing results", () => Response.json({})],
    ["wrong array type", () => Response.json({ results: "bad" })],
    ["malformed item", () => Response.json({ results: [{ type: "bad", id: 17, name: "Renew" }] })],
    ["invalid JSON", () => new Response("not json", { status: 200 })],
  ];

  for (const [label, makeResponse] of malformedCases) {
    const cache = createForeverLookupCache();
    let recovered = false;

    const transport: typeof fetch = async () => recovered
      ? Response.json({ results: [{ type: 6, id: 17, name: "Renew", rank: "Rank 1", pinBreadcrumb: ["Abilities", "Priest"] }] })
      : makeResponse();

    const lookup = foreverLookup(transport, cache);
    assert.equal(await lookup("Renew"), null, label);
    assert.equal(cache.answered.size, 0, `${label}: macro cache stays empty`);
    assert.equal(cache.lookup.answers.size, 0, `${label}: URL cache stays empty`);

    const warned = await checkMacro("#showtooltip\n/use Mystery Trinket", lookup);
    assert.equal(warned.ok, true, `${label}: malformed response is a warning, not an error`);
    assert.match(warned.issues[0]?.message ?? "", /not verified.*unavailable/u, label);

    recovered = true;
    const retried = await foreverLookup(transport, cache)("Renew");
    assert.equal(retried?.[0]?.name, "Renew", `${label}: retry after malformed response succeeds`);
    assert.equal(cache.answered.size, 1, `${label}: valid response populates macro cache`);
    assert.equal(cache.lookup.answers.size, 1, `${label}: valid response populates URL cache`);
  }

  const emptyCache = createForeverLookupCache();
  let emptyCalls = 0;

  const emptyLookup = foreverLookup(async () => {
    emptyCalls += 1;

    return Response.json({ results: [] });
  }, emptyCache);

  const missReport = await checkMacro("#showtooltip\n/cast NonexistentSpell", emptyLookup);
  assert.equal(missReport.ok, false);
  assert.match(missReport.issues[0]?.message ?? "", /is not a spell or item in WoW Forever/u);
  assert.equal(emptyCalls, 1);
  assert.equal(emptyCache.answered.size, 1);
  assert.equal(emptyCache.lookup.answers.size, 1);

  const cachedEmpty = await foreverLookup(async () => new Response(null, { status: 503 }), emptyCache)("NonexistentSpell");
  assert.deepEqual(cachedEmpty, []);
});
