import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { verifyCommandId } from "../src/command-context.ts";
import { markDmChannel, readDirectPreload } from "../src/bot-dm.ts";
import { runPersistentRequest } from "../src/bot-requests.ts";
import { DEFAULT_RUN_BUDGET } from "../src/bot-run-state.ts";
import { surveyTools } from "../src/agent-surveys.ts";
import { surveyDmReply } from "../src/survey-dm-reply.ts";
import { BOT, CHANNEL, MEMBER, NOW, OFFICER, OTHER, REQUEST, loopFixture } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const decodeCard = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Unknown) }));

const decodeButtons = Schema.decodeUnknownSync(Schema.Struct({ components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })) }));

const reference = "800000000000000091";

const row = { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, reference_id: reference, request_text: "Send it!", created_at: NOW };

async function setup(extra = 0) {
  const f = loopFixture();

  f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(MEMBER);
  await runEffect(f.d1, markDmChannel(CHANNEL, MEMBER, NOW));

  for (let i = 0; i < extra; i += 1) f.database.prepare("INSERT INTO members (id, display_name, joined_at) VALUES (?, ?, ?)").run(String(500000000000000000n + BigInt(i)), `Guild member number ${i} of Amber`, NOW);

  const posts: unknown[] = [];

  const record: typeof fetch = async (_url, init) => {
    posts.push(JSON.parse(String(init?.body)));

    return Response.json({ id: reference });
  };

  const [tool] = effectTools(f.env, surveyTools(f.env, withDiscordGlobalLimit(record, createDiscordGlobalLimit()), { requester: MEMBER, channelId: CHANNEL, requestId: REQUEST, now: NOW }));

  assert.ok(tool);
  await runPure(tool.run(JSON.stringify({ action: "preview", campaign: "monthly", version: 1 }), { id: "preview" }));
  const message = { id: reference, channel_id: CHANNEL, timestamp: NOW, author: { id: BOT, bot: true }, ...decodeCard(posts[0]) };
  const transport: typeof fetch = async (url, init) => String(url).endsWith(`/channels/${CHANNEL}/messages/${reference}`) ? Response.json(message) : f.transport(url, init);
  const count = () => f.database.prepare("SELECT COUNT(*) AS total FROM jobs WHERE id LIKE 'survey-invite:%'").get()?.["total"];

  return { ...f, message, transport, count };
}

test("a GM reply to the signed DM preview sends once through the normal request runner", async t => {
  const f = await setup();

  t.after(f.close);
  assert.match(f.message.content, /reply to this message with “send it”/iu);
  f.state.content = row.request_text;
  f.startRequest(REQUEST, MEMBER, reference);
  const run = () => runEffect(f.env, runPersistentRequest(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, { start: Date.now(), budget: DEFAULT_RUN_BUDGET, around: work => work }));

  await run();
  await run();
  assert.equal(f.count(), 3);
  assert.equal(f.state.posts.length, 1);
  assert.match(String(f.state.posts[0]?.body["content"]), /Approved for 3/u);
  assert.equal(f.textInputs.length, 0);
});

test("a generic yes, unrelated reply, wrong DM, non-GM or stale recipient list cannot send", async t => {
  const f = await setup();

  t.after(f.close);

  for (const edit of [{ request_text: "yes" }, { request_text: "don't send it" }, { reference_id: null }, { requester_id: OFFICER }, { channel_id: OTHER }]) {
    assert.equal(await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { ...row, ...edit })), null);
  }

  for (const edit of [{ author: { id: OTHER } }, { id: OTHER }, { channel_id: OTHER }, { components: [] }]) {
    assert.equal(await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(async () => Response.json({ ...f.message, ...edit }), createDiscordGlobalLimit()), row)), null);
  }

  f.database.prepare("UPDATE members SET survey_optout = 1 WHERE id = ?").run(OTHER);
  assert.match(await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row)) ?? "", /Nothing was sent/u);
  assert.equal(f.count(), 0);
  const revised = f.state.posts[0]?.body;

  assert.match(String(revised?.["content"]), /send it/u);
  const id = "800000000000000093";
  const approved = await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(async () => Response.json({ ...f.message, ...revised, id }), createDiscordGlobalLimit()), { ...row, reference_id: id }));

  assert.match(approved ?? "", /Approved for 2/u);
  assert.equal(f.count(), 2);
});

test("a changed draft returns a signed way to see the current card", async t => {
  const f = await setup();

  t.after(f.close);
  f.database.prepare("UPDATE survey_campaigns SET version = version + 1").run();
  await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row));
  const button = decodeButtons(f.state.posts[0]?.body).components[0]?.components[0];

  assert.ok(button);
  assert.equal((await verifyCommandId(button.custom_id, f.env.FORM_SECRET))?.action, "view");
  assert.equal(f.count(), 0);
});

test("next page after a draft edit points to the survey message without promising a preview", async t => {
  const f = await setup(50);

  t.after(f.close);
  f.database.prepare("UPDATE survey_campaigns SET version = version + 1").run();
  const result = await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { ...row, request_text: "next page" }));

  assert.match(String(f.state.posts[0]?.body["content"]), /out of date/u);
  assert.match(result ?? "", /survey message above/u);
  assert.equal(f.count(), 0);
});

test("ordinary replies to either preview page keep names out of DM context, even after a GM change", async t => {
  const f = await setup(50);

  t.after(f.close);
  await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { ...row, request_text: "next page" }));
  const last = f.state.posts[0]?.body;

  assert.ok(last);

  for (const rank of ["gm", "member"]) {
    f.database.prepare("UPDATE members SET rank = ? WHERE id = ?").run(rank, MEMBER);

    for (const card of [f.message, { ...f.message, ...last }]) {
      const item = { ...card, content: "Private Recipient" };
      const context = await runPure(readDirectPreload(f.env, withDiscordGlobalLimit(async (url: string | URL | Request): Promise<Response> => Response.json(String(url).includes("?before=") ? [item] : item), createDiscordGlobalLimit()), CHANNEL, REQUEST, MEMBER, reference, "GM"));

      assert.ok("replyTarget" in context);
      assert.match(context.replyTarget?.content ?? "", /Private survey controls/u);
      assert.doesNotMatch(JSON.stringify(context), /Private Recipient/u);
    }
  }
});

test("the GM can read every page and approve the actual DM preview without a button", async t => {
  const f = await setup(50);

  t.after(f.close);
  assert.match(f.message.content, /next page/iu);
  assert.equal(await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row)), null);
  assert.match(await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { ...row, request_text: "Next page" })) ?? "", /No invitations/u);
  assert.equal(f.count(), 0);
  const last = f.state.posts[0]?.body;

  assert.match(String(last?.["content"]), /Page 2 of 2[\s\S]*send it/u);
  const finalId = "800000000000000092";
  const approved = await runEffect(f.env, surveyDmReply(f.env, withDiscordGlobalLimit(async () => Response.json({ ...f.message, ...last, id: finalId }), createDiscordGlobalLimit()), { ...row, reference_id: finalId }));

  assert.match(approved ?? "", /Approved for 53 members/u);
  assert.equal(f.count(), 25);
});
