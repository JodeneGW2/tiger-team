import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataReport, ReportCanvas } from "@tiger/ui/data-report";
import { deferCommandReply } from "../src/command-context.ts";
import { memberReport, reportCard, prepareReportPage } from "../src/discord-report.ts";
import * as Schema from "effect/Schema";
import { commandComponentSchema, normalizeCommandComponent } from "../src/command-dispatch.ts";
import { CHANNEL, MEMBER, NOW, REQUEST, loopFixture } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPrepared } from "./run-effect.ts";

const decodeCommandComponent = Schema.decodeUnknownSync(commandComponentSchema);

test("Discord report pages start privately, update only the private copy and reject unrelated controls", async t => {
  const f = loopFixture();
  t.after(f.close);
  const reply = "800000000000000011";

  const report: DataReport = { title: "Prices", subtitle: "Today", kind: "ComparisonTable", source: "ah_price", stats: [],
    columns: [{ label: "Item", format: "text" }, { label: "Price", format: "copper" }],
    rows: Array.from({ length: 6 }, (_, i) => ({ cells: ["Item " + i, i + 100], detail: "From the latest scan" })) };

  f.database.prepare(`INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reason, answer_card, reply_id)
    VALUES (?, ?, 'member', ?, 'prices', ?, ?, 'answer', ?, ?)`).run(REQUEST, MEMBER, CHANNEL, NOW, NOW.slice(0, 10), JSON.stringify(report), reply);

  const card = await reportCard(report, REQUEST, f.env.FORM_SECRET, "https://tiger.test", "");
  assert.ok(card);
  const button = card.components[0]?.components[0];
  assert.ok(button && "custom_id" in button);
  assert.match(JSON.stringify(card.components), /events\/report\?id=/u);
  assert.doesNotMatch(card.embeds[0]?.description ?? "", /Item 5/u);

  const click = async (custom: string, flags = 0, id = reply, channel = CHANNEL) => {
    const input = normalizeCommandComponent(decodeCommandComponent({
      id: REQUEST, type: 3, application_id: f.env.DISCORD_APPLICATION_ID, channel_id: channel, user: { id: MEMBER, username: "test" }, token: "synthetic",
      data: { custom_id: custom }, message: { flags, id, author: { id: f.env.DISCORD_APPLICATION_ID } },
    }));

    assert.ok(input);

    return (await runPrepared(f.env, prepareReportPage(input, { env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } }))).json();
  };

  const page = await click(button.custom_id);
  assert.equal(page.data.flags, 64);
  assert.match(page.data.embeds[0].description, /latest scan/u);
  const next = await click(page.data.components[0].components[0].custom_id, 64, MEMBER);
  assert.equal(next.type, 7);
  const tasks: Promise<void>[] = [];
  let patch = "";

  const ack = deferCommandReply({ token: "synthetic" }, {
    env: f.env, now: NOW, context: { waitUntil(task) { tasks.push(task); } },
    transport: withDiscordGlobalLimit(async (_, init) => {
      patch = String(init?.body);

      return Response.json({});
    }, createDiscordGlobalLimit()),
  }, async () => Response.json(next), { update: true });

  assert.deepEqual(await ack.json(), { type: 6 });
  await Promise.all(tasks);
  assert.match(patch, /Item 5.*Previous/u);
  assert.match(next.data.embeds[0].description, /Item 5/u);
  assert.equal(next.data.components[0].components[0].label, "Previous");

  const canvas: ReportCanvas = { kind: "Canvas", title: "Market", answer: "Check current stock.", sections: [
    { type: "Report", report },
    { type: "Recommendation", props: { title: "Plan", text: "Buy the herbs." } },
    { type: "Report", report: { ...report, title: "Other sellers" } },
  ] };

  f.database.prepare("UPDATE bot_requests SET answer_card = ? WHERE message_id = ?").run(JSON.stringify(canvas), REQUEST);
  const dashboard = await reportCard(canvas, REQUEST, f.env.FORM_SECRET, undefined, "");
  const second = dashboard?.components[0]?.components[1];
  assert.ok(second && "custom_id" in second);
  assert.ok(second.custom_id.length <= 100);
  const sellers = await click(second.custom_id);
  assert.equal(sellers.data.embeds[0].title, "Other sellers");
  const later = await click(sellers.data.components[0].components[0].custom_id, 64, MEMBER);
  assert.equal(later.data.embeds[0].title, "Other sellers");
  assert.match(later.data.embeds[0].description, /Item 5/u);
  assert.match((await click(button.custom_id)).data.content, /unavailable/u);
  assert.match((await click(second.custom_id.replace("_1_0:", "_0_0:"))).data.content, /unavailable/u);
  const long = "A".repeat(153) + " finish";

  const wide = { ...report, columns: Array.from({ length: 6 }, (_, i) => ({ label: "Column " + i, format: "text" })),
    rows: Array.from({ length: 3 }, (_, i) => ({ cells: ["Name " + i, long, long, long, long, long], detail: "Check this row" })) };

  f.database.prepare("UPDATE bot_requests SET answer_card = ? WHERE message_id = ?").run(JSON.stringify(wide), REQUEST);
  const first = await click(button.custom_id);
  assert.ok(first.data.embeds[0].description.length < 4096);
  assert.match(first.data.embeds[0].description, /Column 5 A+ finish/u);
  const more = await click(first.data.components[0].components[0].custom_id, 64, MEMBER);
  assert.match(more.data.embeds[0].description, /Name 1/u);
  const last = await click(more.data.components[0].components[1].custom_id, 64, MEMBER);
  assert.match(last.data.embeds[0].description, /Name 2/u);
  assert.match((await click(button.custom_id, 0, MEMBER)).data.content, /unavailable/u);
  assert.match((await click(button.custom_id, 0, reply, MEMBER)).data.content, /unavailable/u);
  assert.match((await click(button.custom_id.replace("_0:", "_1:"))).data.content, /unavailable/u);
});

test("short stat reports expose every row and trend previews start at the latest point", async () => {
  const report: DataReport = { title: "Bosses", subtitle: "Today", kind: "StatGrid", source: "raid_log_summary", stats: [],
    columns: [{ label: "Boss", format: "text" }, { label: "Pulls", format: "number" }],
    rows: [{ cells: ["First", 1] }, { cells: ["Last", 3] }] };

  const card = await reportCard(report, REQUEST, "synthetic", undefined, "");
  assert.equal(await reportCard({ ...report, answer: "a".repeat(1500) }, REQUEST, "synthetic", undefined, "b".repeat(400)), null);
  assert.ok(card);
  assert.match(JSON.stringify(card.components), /Browse rows/u);
  const trend = await reportCard({ ...report, kind: "TrendChart" }, REQUEST, "synthetic", undefined, "");
  assert.match(trend?.embeds[0]?.description ?? "", /Last.*First/su);
});

test("a raid report in a later section requires active membership for the saved canvas", async t => {
  const f = loopFixture();
  t.after(f.close);

  const report = { source: "custom", kind: "DataTable", title: "Results", subtitle: "", stats: [],
    columns: [{ label: "Boss", format: "text" }, { label: "Pulls", format: "number" }], rows: [{ cells: ["First", 1] }] };

  const layout = { kind: "Canvas", title: "Progress", answer: "Check the pulls.", sections: [
    { type: "Report", report }, { type: "Report", report: { ...report, source: "raid_log_summary" } },
  ] };

  f.startRequest();
  f.database.prepare("UPDATE bot_requests SET reply_id = ?, reason = 'answer', answer_card = ?").run("800000000000000011", JSON.stringify(layout));
  assert.deepEqual(await runEffect(f.d1, memberReport(REQUEST, MEMBER)), layout);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.equal(await runEffect(f.d1, memberReport(REQUEST, MEMBER)), null);
});
