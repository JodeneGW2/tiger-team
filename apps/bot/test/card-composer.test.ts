import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { reportCanvas, type ReportSource } from "@tiger/ui/data-report";
import type { DiscordPlan } from "@tiger/ui/discord-cards";
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeReply } from "../src/card-composer.ts";
import { resolveReply } from "../src/agent-request.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { buildDataReport, projectReport } from "../src/report-data.ts";
import { run, run as runEffect, runPure } from "./run-effect.ts";
import { CARD_RULES } from "../src/agent-prompt.ts";
import { decodeAnswer } from "../src/discord-answer.ts";
import { customReport } from "../src/custom-report.ts";
import { fakePi, loopFixture, MEMBER, REQUEST } from "./bot-loop-fixture.ts";

const decodeCustomReport = Schema.decodeUnknownSync(customReport, strictFields);

const decodeCustomReportOption = Schema.decodeUnknownOption(customReport, strictFields);

const decodeReportCanvas = Schema.decodeUnknownSync(reportCanvas, strictFields);

const url = "https://www.wowhead.com/forever/item=123";

const forum = "https://example.org/forum/route";

const draft = `[Wowhead](${url}) lists the item. The [forum](${forum}) route is a suggestion.`;

const table = { title: "Sources", kind: "DataTable", columns: ["Source", "Claim"], rows: [["Wowhead", "Item details"], ["Forum", "Suggested route"]] };

const input = { id: REQUEST, actor: MEMBER, kind: "member chat" as const, question: "What do the sources say?", text: JSON.stringify({ compose: draft }) };

test("only the composition pass uses private Opus without any tools or channel history", async t => {
  const f = loopFixture();
  t.after(f.close);
  const card = JSON.stringify({ answer: draft, discord: table });
  const pi = fakePi([], card);
  const env = { DB: f.d1, PI_AGENT: pi.service };
  const deadline = Date.now() + 60_000;
  assert.deepEqual(await runEffect(env, composeReply(env, { ...input, text: "Just one sentence.", deadline })), { text: "Just one sentence." });
  assert.deepEqual(await runEffect(env, composeReply(env, { ...input, deadline: Date.now() })), { text: draft });
  assert.equal(pi.started.length, 0);
  assert.deepEqual(await runEffect(env, composeReply(env, { ...input, deadline })), decodeAnswer(card));
  const run = pi.started[0];
  assert.ok(run);
  assert.equal(run.model, "claude-opus-5-6");
  assert.equal(run.privateModelOnly, true);
  assert.equal(run.requestId, "card-" + REQUEST);
  assert.deepEqual(run.tools, []);
  assert.equal(run.toolApi, undefined);
  assert.match(run.prompt, /wowhead.*forum/u);
  assert.match(run.system, /for any topic/u);

  const reply = await runPure(resolveReply(decodeAnswer(card), () => Effect.sync(() => assert.fail("A custom card has no tool source"))));
  assert.match(reply.visible, /Wowhead.*forum.*Item details.*Suggested route/su);
});

test("a failed composition, dropped citation, substituted link or changed source preserves the original text", async t => {
  const f = loopFixture();
  t.after(f.close);

  for (const result of [JSON.stringify({ fallback: draft, discord: { source: "ah_price", kind: "DataTable" } }), "bad json", '{"plain":true}', JSON.stringify({ answer: "No sources", discord: table }),
    JSON.stringify({ answer: draft.replace("example.org", "different.org"), discord: table }),
    JSON.stringify({ answer: draft, discord: { source: "ah_price", kind: "DataTable" } })]) {
    const pi = fakePi([], result);
    assert.deepEqual(await runEffect(f.d1, composeReply({ PI_AGENT: pi.service }, { ...input, deadline: Date.now() + 60_000 })), { text: draft });
  }
});

test("the card writer's examples all decode as supported replies", () => {
  const examples = CARD_RULES.match(/\{"answer":.*?\}\}(?=\.| Use)/gu) ?? [];
  assert.equal(examples.length, 4);

  for (const raw of examples) {
    const decoded = decodeAnswer(raw);
    assert.ok(decoded.custom || decoded.plan || decoded.report || decoded.canvas);

    if (decoded.canvas) assert.deepEqual(decoded.canvas.sections.map(section => section.type === "Report" ? section.report.kind : section.type), ["ComparisonTable", "Breakdown"]);
  }
});

test("custom layouts use real units, sort rankings and reject bad cells or privileged controls", () => {
  for (const kind of ["DataTable", "ComparisonTable", "Leaderboard", "ProgressBar", "TrendChart", "Breakdown", "StatGrid"]) {
    const result = decodeCustomReport({ ...table, kind, columns: ["Week", { label: "Done", format: "percent" }], rows: [["A", 25], ["B", 75]] });
    assert.equal(result.kind, kind);
    assert.equal(result.source, "custom");
    assert.equal(result.rows[0]?.cells[1], kind === "Leaderboard" ? 75 : 25);

    if (kind === "StatGrid") assert.equal(result.stats[1]?.value, "75%");
  }

  assert.equal(decodeCustomReport({ ...table, kind: "TrendChart" }).kind, "DataTable");

  for (const extra of [{ source: "raid_log_fight" }, { buttons: ["Send"] }, { rows: [["Only one"]] }, { rows: [["A", "@everyone"]] },
    { rows: [["A", url]] }, { columns: ["Item", { label: "Count", format: "number" }] }]) {
    assert.equal(Option.isSome(decodeCustomReportOption({ ...table, ...extra })), false);
  }
});

test("first-pass cards and JSON in a fallback cannot create a layout", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], '{"plain":true}');
  const env = { DB: f.d1, PI_AGENT: pi.service };
  const card = JSON.stringify({ answer: draft, discord: table });

  for (const text of [card, JSON.stringify({ compose: card })]) {
    const reply = await run(env, composeReply(env, { ...input, text, deadline: Date.now() + 60_000 }));
    const resolved = await runPure(resolveReply(reply, () => Effect.sync(() => assert.fail("No tool report"))));
    assert.equal(resolved.layout, undefined);
    assert.equal(resolved.visible, text === card ? draft : card);
  }
});

test("only the original links can appear in a composed answer or its blocks", async t => {
  const f = loopFixture();
  t.after(f.close);
  const wiki = "https://example.org/wiki/Onyxia_(tactics)/official";
  const compose = "See " + wiki + ".";
  const answer = "Use [the guide](" + wiki + ").";

  const run = (copy: string, discord: DiscordPlan | typeof table) => runEffect(f.d1, composeReply({ PI_AGENT: fakePi([], JSON.stringify({ answer: copy, discord })).service },
    { ...input, text: JSON.stringify({ compose }), deadline: Date.now() + 60_000 }));

  assert.deepEqual(await run(answer.replace("official", "other"), table), { text: compose });
  assert.deepEqual(await run(answer + "https://example.org/extra", table), { text: compose });
  assert.deepEqual(await run(answer + " HTTPS://example.org/extra", table), { text: compose });
  assert.deepEqual(await run(answer, { title: "Guide", blocks: [
    { type: "Section", props: { title: "Steps", text: "Start here." } },
    { type: "Details", props: { title: "Notes", text: "https://example.org/extra" } },
  ] }), { text: compose });
  assert.ok((await run(answer, table)).custom);
});

test("unknown handoff fields keep the draft and null means no built-in source", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: draft, discord: table }));

  const run = (fields: { source?: string | null; extra?: boolean }) => runEffect(f.d1, composeReply({ PI_AGENT: pi.service },
    { ...input, text: JSON.stringify({ compose: draft, ...fields }), deadline: Date.now() + 60_000 }));

  for (const extra of [{ source: "web_search" }, { source: "custom" }, { extra: true }]) {
    assert.deepEqual(await run(extra), { text: draft });
  }

  assert.equal(pi.started.length, 0);
  assert.ok((await run({ source: null })).custom);
});

test("answers with long citations and surrounding whitespace keep the card", () => {
  const answer = "Start here. " + Array.from({ length: 6 }, (_, i) => "[Guide](https://example.org/" + i + "/" + "a".repeat(100) + ")").join(" ");
  const raw = JSON.stringify({ answer, discord: table });
  assert.ok(decodeAnswer(raw).custom);
  assert.ok(decodeAnswer("\n```json\n" + raw + "\n```\n").custom);
});

test("long stat labels and values stay complete in a table and a blank subtitle is valid", () => {
  const rows = [["A".repeat(64), "B".repeat(130)]];
  const result = decodeCustomReport({ ...table, subtitle: "", kind: "StatGrid", rows });
  assert.equal(result.kind, "DataTable");
  assert.deepEqual(result.rows[0]?.cells, rows[0]);
});

test("a first-pass plan keeps readable steps without buttons", async t => {
  const f = loopFixture();
  t.after(f.close);

  const text = JSON.stringify({ answer: "Prepare first.", discord: { title: "Night", blocks: [
    { type: "Checklist", props: { title: "Prep", items: ["Repair"] } },
  ] } });

  const reply = await runEffect(f.d1, composeReply({ PI_AGENT: fakePi([]).service }, { ...input, text, deadline: Date.now() }));
  assert.equal(reply.plan, undefined);
  assert.match(reply.text, /Prepare first.*Repair/su);
});

test("ordinary lists reach Opus unless the member requests plain text", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: draft, discord: table }));
  const text = draft + "\n- Item\n- Route\n- Advice";
  const run = (question: string) => runEffect(f.d1, composeReply({ PI_AGENT: pi.service }, { ...input, question, text, deadline: Date.now() + 60_000 }));

  assert.deepEqual(await run("Text only please"), { text });
  assert.equal(pi.started.length, 0);
  assert.ok((await run("What do these guides say?")).custom);
});

const reportReads = new Map([["craft_cost" as const, [{ result: JSON.stringify({
  status: "ok", recipe: "Test", count: 1, syncedAt: "2026-12-01T01:00:00Z", reagentCost: 100,
  reagents: [{ item: "Herb", total: 1, unitPrice: 100, cost: 100, enoughForSale: true }],
  complete: true, unpriced: [], finished: null, savesByCrafting: null,
}) }]]]);

test("an empty evaluation stays empty even after a report read", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: "Unexpected", discord: { source: "craft_cost", kind: "Breakdown" } }));
  const reply = await runEffect(f.d1, composeReply({ PI_AGENT: pi.service }, { ...input, kind: "eval", text: "", reportReads, deadline: Date.now() + 60_000 }));
  assert.deepEqual(reply, { text: "" });
  assert.equal(pi.started.length, 0);
});

test("an explicit null source keeps a custom card after a report read", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: draft, discord: table }));
  const text = JSON.stringify({ compose: draft, source: null });
  const reply = await runEffect(f.d1, composeReply({ PI_AGENT: pi.service }, { ...input, text, reportReads, deadline: Date.now() + 60_000 }));
  assert.ok(reply.custom);
  assert.doesNotMatch(pi.started[0]?.prompt ?? "", /craft_cost/u);
});

test("incidental prices do not override guide comparisons or turn a single fact into a report", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: draft, discord: table }));
  const env = { DB: f.d1, PI_AGENT: pi.service };
  const request = { ...input, reportReads, text: draft, deadline: Date.now() + 60_000 };
  const single = "A tonic costs 1 silver.";
  assert.deepEqual(await run(env, composeReply(env, { ...request, text: single })), { text: single });
  assert.equal(pi.started.length, 0);
  assert.ok((await run(env, composeReply(env, { ...request, suggestCard: true }))).custom);
  assert.match(pi.started[0]?.prompt ?? "", /suggestedSource/u);
  const explicit = JSON.stringify({ compose: draft, source: "craft_cost" });
  assert.deepEqual(await run(env, composeReply(env, { ...request, text: explicit })), { text: draft });
});

test("the card decision respects format requests and keeps mentions in the original reply", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], JSON.stringify({ answer: draft, discord: table }));

  const run = (question: string, text = draft) => runEffect(f.d1, composeReply({ PI_AGENT: pi.service },
    { ...input, question, text, suggestCard: true, deadline: Date.now() + 60_000 }));

  for (const question of ["Just text please", "Compare without a table", "No charts please", "Plain text only"]) {
    assert.deepEqual(await run(question), { text: draft });
  }

  const names = "- <@123>\n- <@456>\n- <@789>";
  assert.deepEqual(await run("Who signed up?", names), { text: names });
  assert.equal(pi.started.length, 0);

  for (const question of ["I have no cards for this deck. Compare options.", "Why is there no chart for herbs?"]) {
    assert.ok((await run(question)).custom);
  }
});

test("layouts with hidden measures or invalid shares keep the original table", () => {
  const percent = { label: "Share", format: "percent" };

  for (const kind of ["Breakdown", "ProgressBar"]) {
    assert.equal(decodeCustomReport({ ...table, kind, columns: ["Name", percent], rows: [["A", 130]] }).kind, "DataTable");
  }

  for (const kind of ["StatGrid", "TrendChart"]) {
    assert.equal(decodeCustomReport({ ...table, kind, columns: ["Day", percent, percent, percent, percent],
      rows: [["A", 1, 2, 3, 4], ["B", 1, 2, 3, 4]] }).kind, "DataTable");
  }
});

const price = { status: "ok", itemId: 1, name: "Lotus", minPrice: 12300, medianPrice: 13500, quantity: 14, listings: 6, syncedAt: "2026-12-07T15:00:00.000Z", history: null };

const craft = reportReads.get("craft_cost")?.[0]?.result ?? "";

const built = { type: "Report", report: { source: "craft_cost", kind: "Breakdown" } };

const prices = { type: "Report", report: { source: "ah_price", kind: "StatGrid" } };

const own = { type: "Report", report: { kind: "DataTable", title: "Options", columns: ["Option", "Note"], rows: [["Craft", "Cheaper"], ["Buy", "Faster"]] } };

const prep = { type: "Checklist", props: { title: "Before you craft", items: ["Buy the herb"] } };

const canvas = (sections: unknown[], answer = draft) => JSON.stringify({ answer, discord: { kind: "Canvas", title: "Flask plan", sections } });

const asked = (pi: ReturnType<typeof fakePi>): { availableSources?: { source: string; kinds: string[] }[] } =>
  JSON.parse(JSON.parse(pi.started[0]?.prompt ?? "[]")[0]?.content ?? "{}");

function seed(f: ReturnType<typeof loopFixture>, tool: string, result: string, request = REQUEST) {
  f.database.prepare("INSERT INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at) VALUES (?, 0, ?, ?, '{}', ?, '2026-12-10T15:00:00.000Z')")
    .run(request, `${tool}-${Math.random()}`, tool, result);
}

const compose = (f: ReturnType<typeof loopFixture>, model: string, extra: Partial<Parameters<typeof composeReply>[1]> = {}) => {
  const pi = fakePi([], model);

  return { pi, run: () => runEffect(f.d1, composeReply({ PI_AGENT: pi.service }, { ...input, text: draft, suggestCard: true, deadline: Date.now() + 60_000, ...extra })) };
};

test("a canvas mixes a built-in report, the model's own table and blocks, and delivery matches evaluation", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);
  const sections = [built, own, prep];
  const evaluation = compose(f, canvas(sections), { kind: "eval", reportReads });
  const delivery = compose(f, canvas(sections));
  const [graded, sent] = [await evaluation.run(), await delivery.run()];
  assert.deepEqual(graded, sent);
  assert.equal(sent.canvas?.sections.length, 3);
  assert.equal(sent.fallback, draft);

  for (const pi of [evaluation.pi, delivery.pi]) {
    const sources = asked(pi).availableSources;
    assert.deepEqual(sources?.map(item => item.source), ["craft_cost"]);
    assert.ok(sources?.[0]?.kinds.includes("Breakdown"));
  }

  const evalReads: ReadonlyMap<ReportSource, readonly { result: string }[]> = reportReads;
  const reads = await runPure(resolveReply(graded, (source, kind) => Effect.succeed(projectReport(evalReads.get(source) ?? [], source, kind))));
  const saved = await runPure(resolveReply(sent, (source, kind) => Effect.promise(() => run(f.d1, buildDataReport(REQUEST, source, kind)))));
  assert.deepEqual(saved, reads);
  const layout = decodeReportCanvas(saved.layout);
  assert.deepEqual(layout.sections.map(item => item.type), ["Report", "Report", "Checklist"]);
  assert.deepEqual(layout.sections.flatMap(item => item.type === "Report" ? [item.report.source] : []), ["craft_cost", "custom"]);
  assert.match(saved.visible, /Herb/u);
  assert.match(saved.visible, /Craft.*Cheaper/su);
});

test("a canvas can use only a source that a successful result of this request supports", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);
  seed(f, "ah_price", JSON.stringify({ status: "error", message: "Not found." }));
  seed(f, "ah_price", JSON.stringify(price), "900000000000000002");
  const tried = compose(f, canvas([built, prices, own]));
  assert.deepEqual(await tried.run(), { text: draft });
  assert.deepEqual(asked(tried.pi).availableSources?.map(item => item.source), ["craft_cost"]);

  const unsupported = { type: "Report", report: { source: "craft_cost", kind: "TrendChart" } };
  assert.deepEqual(await compose(f, canvas([unsupported, own])).run(), { text: draft });
  const bare = compose(f, canvas([built, own]));
  assert.ok((await bare.run()).canvas);

  const nothing = loopFixture();
  t.after(nothing.close);
  assert.deepEqual(await compose(nothing, canvas([built, own])).run(), { text: draft });
  const noRead = compose(nothing, canvas([own, prep]));
  assert.ok((await noRead.run()).canvas);
  assert.equal(asked(noRead.pi).availableSources, undefined);
  assert.match(noRead.pi.started[0]?.prompt ?? "", /draft/u);
});

test("a required source stays in the card, alone or in a canvas, with other sources only as extras", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);
  seed(f, "ah_price", JSON.stringify(price));
  const text = JSON.stringify({ compose: draft, source: "craft_cost" });

  for (const [sections, kept] of [[[own, prep], false], [[prices, own], false], [[built, own], true], [[prices, built, own], true]] as const) {
    const reply = await compose(f, canvas([...sections]), { text }).run();
    assert.equal(Boolean(reply.canvas), kept);

    if (!kept) assert.deepEqual(reply, { text: draft });
  }

  assert.deepEqual(await compose(f, JSON.stringify({ answer: draft, discord: table }), { text }).run(), { text: draft });
  assert.ok((await compose(f, JSON.stringify({ answer: draft, discord: { source: "craft_cost", kind: "Breakdown" } }), { text }).run()).report);
  assert.deepEqual(await compose(f, JSON.stringify({ answer: draft, discord: { source: "ah_price", kind: "StatGrid" } }), { text }).run(), { text: draft });
});

test("authored rows never become a verified report", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);
  const forged = { type: "Report", report: { ...own.report, source: "craft_cost" } };
  assert.deepEqual(await compose(f, canvas([built, forged])).run(), { text: draft });
  const reply = await compose(f, canvas([built, own])).run();
  const sources = reply.canvas?.sections.flatMap(item => item.type === "Report" ? ["rows" in item.report ? item.report.source : "request"] : []);
  assert.deepEqual(sources, ["request", "custom"]);
});

test("a single report may use any source that this request read, and nothing else", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);
  seed(f, "ah_price", JSON.stringify(price));
  assert.ok((await compose(f, JSON.stringify({ answer: draft, discord: { source: "ah_price", kind: "StatGrid" } })).run()).report);
  assert.deepEqual(await compose(f, JSON.stringify({ answer: draft, discord: { source: "raid_log_pull", kind: "StatGrid" } })).run(), { text: draft });
});

test("a canvas that fails any check or section gives the researched plain text", async t => {
  const f = loopFixture();
  t.after(f.close);
  seed(f, "craft_cost", craft);

  assert.deepEqual(await compose(f, canvas([built, own], "No sources")).run(), { text: draft });
  assert.deepEqual(await compose(f, canvas([built, own], draft.replace("example.org", "different.org"))).run(), { text: draft });
  assert.deepEqual(await compose(f, canvas([built, { type: "Details", props: { title: "More", text: "https://example.org/extra" } }])).run(), { text: draft });
  assert.deepEqual(await compose(f, canvas([built, prep, { ...prep }])).run(), { text: draft });
  assert.deepEqual(await compose(f, canvas([own, own, own, own])).run(), { text: draft });

  const reply = await compose(f, canvas([built, own])).run();
  const missing = await runPure(resolveReply(reply, () => Effect.succeed(null)));
  assert.deepEqual(missing, { visible: draft, layout: null });
  const throwing = await runPure(resolveReply(reply, () => Effect.fail(new D1Failed({ operation: "report.read", cause: new Error("The read failed.") }))));
  assert.deepEqual(throwing, missing);
  assert.equal((await runPure(resolveReply(decodeAnswer(canvas([built, own])), () => Effect.succeed(null)))).visible.startsWith("I couldn’t verify"), true);
});
