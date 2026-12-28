import { reportCard } from "../src/discord-report.ts";
import { CHANNEL, loopFixture } from "./bot-loop-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAnswerControl, decodeAnswer, discordAnswer, savedPlan } from "../src/discord-answer.ts";
import { runPrepared } from "./run-effect.ts";
import * as Schema from "effect/Schema";
import { commandComponentSchema, normalizeCommandComponent } from "../src/command-dispatch.ts";

const decodeCommandComponent = Schema.decodeUnknownSync(commandComponentSchema);

const secret = "synthetic-test";

const app = "123456789123456789";

test("plain chat, mentions, macros, empty sections and oversized cards keep the text delivery path", async () => {
  for (const text of ["Nice!", "# Hi\n## To\n<@123>", "# Plan\n## Prep\n```code```", "# Title\n## Empty\n", "# Title\n## Tasks\n- [ ] " + "x".repeat(101), "# Plan\n## A\n" + "x".repeat(1025)]) {
    assert.deepEqual(decodeAnswer(text), { text });
  }
});

interface SourceMessage { flags?: number; embeds: { fields: { name: string; value: string }[] }[] }

async function click(message: SourceMessage, id: string, values: string[] = [], author = app, db?: ReturnType<typeof loopFixture>["d1"]) {
  const input = normalizeCommandComponent(decodeCommandComponent({
    id: app, type: 3, application_id: app, channel_id: CHANNEL, user: { id: app, username: "test" }, token: "synthetic",
    data: { custom_id: id, values }, message: { ...message, id: app, author: { id: author } },
  }));

  assert.ok(input);

  if (db !== undefined) return (await runPrepared(db, prepareAnswerControl(input, app, secret))).json();
  const temp = openMigratedDatabase();

  try {
    return (await runPrepared(temp.d1, prepareAnswerControl(input, app, secret))).json();
  } finally {
    temp.database.close();
  }
}

test("each reader gets a fresh checklist and can change only their private response", async () => {
  const decoded = decodeAnswer(JSON.stringify({ discord: { title: "Night", blocks: [
    { type: "Checklist", props: { title: "Prep", items: ["Repair", "Pack food"] } },
    { type: "Draft", props: { title: "Announcement", text: "Meet here.\nBring friends." } },
  ] }, fallback: "Meet here." }));

  const card = await discordAnswer(decoded.text, secret, decoded.plan ?? null);
  const [list, draft] = card?.components[0]?.components ?? [];

  assert.ok(card && list && draft);
  const first = await click(card, list.custom_id);

  assert.equal(first.data.flags, 64);
  const tick = first.data.components[0].components[0].custom_id;
  const done = await click(first.data, tick, ["1"]);

  assert.equal(done.type, 7);
  assert.equal((await click(first.data, tick, ["0", "1"])).data.content, "**All 2 done.**");
  assert.equal(done.data.embeds[0].fields[0].value, "☐ Repair\n☑ Pack food");
  assert.equal((await click({ ...done.data, flags: 64 }, tick)).data.content, "**0 of 2 done**");
  assert.deepEqual(await click(card, list.custom_id), first);
  assert.equal((await click(card, tick)).type, 4);
  assert.equal((await click(card, list.custom_id, [], "123456789123456780")).data.components, undefined);
  assert.equal((await click(card, list.custom_id.replace(":list:", ":draft:"))).data.components, undefined);
  assert.deepEqual(await click(card, draft.custom_id), { type: 4, data: { content: "Meet here.\nBring friends.", flags: 64, allowed_mentions: { parse: [] } } });
});

test("a quote stays plain and notices never remove a checklist or become part of a draft", async () => {
  const quote = "# Guide\n## Quote\n> A quote";

  assert.deepEqual(decodeAnswer(quote), { text: quote });

  for (const block of [{ type: "Checklist", props: { title: "Prep", items: ["Repair"] } }, { type: "Draft", props: { title: "Invite", text: "Meet here." } }]) {
    const { text, plan } = decodeAnswer(JSON.stringify({ discord: { title: "Night", blocks: [block] }, fallback: "Plan" }));
    const saved = savedPlan(JSON.stringify(plan));
    const card = await discordAnswer(text + "\n\nMemory notice.", secret, saved);

    assert.equal(card?.components.length, 1);
    assert.equal(card?.content, "**Night**\nMemory notice.");
    assert.doesNotMatch(JSON.stringify(card?.embeds[0]?.fields), /Memory notice/u);
    assert.equal(await discordAnswer("Edited answer", secret, saved), null);
  }
});

test("invalid blocks, repeated controls and mentions return the plain answer", () => {
  const draft = { type: "Draft", props: { title: "Invite", text: "Meet here." } };

  for (const blocks of [[draft, draft], [{ type: "Send", props: {} }], [{ ...draft, props: { ...draft.props, text: "@everyone" } }], [{ ...draft, custom_id: "post" }]]) {
    assert.deepEqual(decodeAnswer(JSON.stringify({ discord: { title: "Night", blocks }, fallback: "Meet here." })), { text: "Meet here." });
  }
});

test("a details button reads only the answer for this message and channel", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();

  const { text, plan } = decodeAnswer(JSON.stringify({ fallback: "Bring food.", discord: { title: "Plan", blocks: [
    { type: "Details", props: { title: "Supplies", text: "Bring food." } },
    { type: "Section", props: { title: "Meet", text: "At the entrance." } },
  ] } }));

  assert.ok(plan);
  const card = await discordAnswer(text, secret, plan);
  const button = card?.components[0]?.components[0];

  assert.ok(card && button);
  assert.doesNotMatch(JSON.stringify(card), /Bring food/u);
  f.database.prepare("UPDATE bot_requests SET reply_id = ?, reason = 'answer', answer_card = ?").run(app, JSON.stringify(plan));
  const opened = await click(card, button.custom_id, [], app, f.d1);

  assert.equal(opened.data.flags, 64);
  assert.equal(opened.data.embeds[0].description, "Bring food.");
  f.database.prepare("UPDATE bot_requests SET channel_id = ?").run(app);
  assert.equal((await click(card, button.custom_id, [], app, f.d1)).data.embeds, undefined);
});

test("four full comparisons fit with the recommendation first and controls in a stable order", async () => {
  const options = Array.from({ length: 4 }, () => ({ label: "L".repeat(50), benefit: "B".repeat(80), drawback: "D".repeat(80) }));

  const { text, plan } = decodeAnswer(JSON.stringify({ discord: { title: "Night", blocks: [
    { type: "Comparison", props: { title: "Options", options } },
    { type: "Details", props: { title: "Directions", text: "Meet outside." } },
    { type: "Draft", props: { title: "Invite", text: "Join us." } },
    { type: "Recommendation", props: { title: "Pick", text: "Take five." } },
    { type: "Checklist", props: { title: "Prep", items: ["Repair"] } },
  ] }, fallback: "Take five." }));

  assert.ok(plan);
  const card = await discordAnswer(text, secret, plan);
  const embed = card?.embeds[0];

  assert.ok(embed);
  assert.equal(embed.description, "Take five.");
  assert.ok((embed.fields[0]?.value.length ?? Infinity) <= 1024);
  assert.match(embed.fields[1]?.name ?? "", /not posted/u);
  assert.deepEqual(card?.components[0]?.components.map(button => button.label), ["My checklist", "Draft to copy", "More details"]);
});

test("an answer introduces the card once, stays in history and keeps notices outside the card", async () => {
  const answer = "Run two groups so nobody has to wait.";

  const discord = { title: "Dungeon night", blocks: [
    { type: "Agenda", props: { title: "Schedule", rows: [{ label: "8 pm", value: "Meet outside" }] } },
    { type: "Checklist", props: { title: "Before you go", items: ["Repair", "Pack food"] } },
  ] };

  const decoded = decodeAnswer(JSON.stringify({ answer, discord }));
  assert.ok(decoded.plan);
  assert.ok(decoded.text.startsWith(answer + "\n\n# Dungeon night"));
  const card = await discordAnswer(decoded.text + "\n\nMemory notice.", secret, savedPlan(JSON.stringify(decoded.plan)));
  assert.equal(card?.content, answer + "\n\nMemory notice.");
  assert.equal(card?.embeds[0]?.title, discord.title);
  assert.equal(card?.embeds[0]?.fields.length, 2);
  assert.ok(!JSON.stringify(card?.embeds).includes(answer));
  assert.equal(card?.components[0]?.components[0]?.label, "My checklist");
  assert.deepEqual(decodeAnswer(JSON.stringify({ answer, discord: { ...discord, blocks: [] } })), { text: answer });
  assert.equal(decodeAnswer(JSON.stringify({ answer: "@everyone", discord })).plan, undefined);
});

test("a canvas mixes reports with native blocks but cannot set trusted values, links or controls", () => {
  const chart = { type: "Report", report: { kind: "DataTable", title: "Gear", columns: ["Slot", "Item"], rows: [["Head", "Hood"]] } };
  const list = { type: "Checklist", props: { title: "Prep", items: ["Repair"] } };
  const decode = (sections: unknown[]) => decodeAnswer(JSON.stringify({ answer: "Use the hood.", discord: { title: "Gear", kind: "Canvas", sections } }));
  assert.equal(decode([list, chart]).canvas?.sections[1]?.type, "Report");

  for (const sections of [[list], [list, list, chart], [chart, chart, chart, chart], [list, { ...chart, report: { ...chart.report, source: "ah_price" } }],
    [chart, { type: "Section", props: { title: "Extra", text: "https://invented.example/" } }], [chart, { type: "Button", props: {} }]]) {
    assert.deepEqual(decode(sections), { text: "Use the hood." });
  }
});

test("private checklist, draft and details follow their sections after a chart", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();

  const canvas = {
    kind: "Canvas" as const, title: "Plan", answer: "Check stock.",
    sections: [
      { type: "Report" as const, report: { source: "custom" as const, kind: "DataTable" as const, title: "Prices", subtitle: "", stats: [],
        columns: [{ label: "Item", format: "text" as const }, { label: "Cost", format: "copper" as const }], rows: [{ cells: ["Herb", 100] }] } },
      { type: "Details" as const, props: { title: "Context", text: "Only one listing." } },
      { type: "Checklist" as const, props: { title: "Prep", items: ["Buy herbs"] } },
      { type: "Draft" as const, props: { title: "Ask", text: "Any spare herbs?" } },
    ],
  };

  f.database.prepare("UPDATE bot_requests SET reply_id = ?, reason = 'answer', answer_card = ?").run(app, JSON.stringify(canvas));
  const card = await reportCard(canvas, app, secret, undefined, "");
  const [details, list, draft] = card?.components[1]?.components ?? [];
  assert.ok(card && details && "custom_id" in details && list && "custom_id" in list && draft && "custom_id" in draft);
  const original = { embeds: card.embeds.map(embed => ({ fields: embed.fields })) };
  assert.equal((await click(original, details.custom_id, [], app, f.d1)).data.embeds[0].description, "Only one listing.");
  const checklist = await click(original, list.custom_id);
  assert.equal(checklist.data.flags, 64);
  assert.equal(checklist.data.components[0].components[0].options[0].label, "Buy herbs");
  assert.equal((await click(original, draft.custom_id)).data.content, "Any spare herbs?");
});
