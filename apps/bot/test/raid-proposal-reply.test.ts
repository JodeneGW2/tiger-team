import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { BOT_ID, fixtureId } from "../corpus/world.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import { fakePi } from "./bot-loop-fixture.ts";
import { Stack } from "./agent-live/stack.ts";
import { guardProposalReply, readProposalReply } from "../src/raid-proposal-reply.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const OFFICER = fixtureId("member.m02");

const MEMBER = fixtureId("member.m07");

const OFFICERS = fixtureId("channel.officers-chat");

const GENERAL = fixtureId("channel.general");

const NOW = "2026-12-10T19:00:00.000Z";

const TWENTY = 1;

const TEN = 2;

const promptOf = looseStruct({ repliedProposal: Schema.optional(looseStruct({ proposalId: Schema.String, status: Schema.String, raid: looseStruct({ id: Schema.Finite, size: Schema.Finite, label: Schema.String }) })) });

const discord = (stack: { readonly transport: typeof fetch }) => withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit());

function twoRaids(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const pi = fakePi([]);
  const stack = new Stack({ service: pi.service, gateway: { stats: new Map() } }, 1);

  t.after(() => stack.close());
  stack.now = NOW;
  Object.assign(stack.env, { DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: OFFICERS });
  stack.setRaids("one_raid");
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) SELECT ?, starts_at, ends_at, instance, title, 10, status FROM raids WHERE id = ?").run(TEN, TWENTY);
  stack.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT ?, member_id, character_id, state, updated_at FROM signups WHERE raid_id = ?").run(TEN, TWENTY);

  return { stack, pi };
}

async function postProposal(stack: Stack, raid: number): Promise<string> {
  const draft = (effectTools(stack.env, raidOfficerTools(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { requester: OFFICER, requestId: `draft-${raid}`, channelId: OFFICERS, now: NOW }))).find(tool => tool.definition.function.name === "draft_raid");

  assert.ok(draft);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String }))(JSON.parse(await runPure(draft.run(JSON.stringify({ action: "roster", raid }))))).outcome, "drafted");
  await stack.drain();
  const receipt = String(stack.database.prepare("SELECT result_ref FROM jobs WHERE id LIKE ?").get(`raid-command:roster-proposal:rp${raid}%`)?.["result_ref"]);

  assert.match(receipt, new RegExp(`^${OFFICERS}:\\d+$`, "u"));

  return receipt.slice(OFFICERS.length + 1);
}

test("an officer's reply to the 10-player proposal names that raid in the prompt, not the 20-player raid at the same time", async t => {
  const { stack, pi } = twoRaids(t);
  const card = await postProposal(stack, TEN);

  await postProposal(stack, TWENTY);
  await stack.mention(OFFICERS, OFFICER, "move Fenwick to healer for this one", { reference: card });
  const replied = Schema.decodeUnknownSync(promptOf)(JSON.parse(pi.started.at(-1)?.prompt ?? "{}")).repliedProposal;

  assert.equal(replied?.raid.id, TEN);
  assert.equal(replied?.raid.size, 10);
  assert.equal(replied?.status, "draft");
  assert.equal(replied?.proposalId, String(stack.database.prepare("SELECT id FROM raid_roster_proposals WHERE raid_id = ?").get(TEN)?.["id"]));
});

test("a message that is not a reply to a proposal card gets no proposal reference", async t => {
  const { stack, pi } = twoRaids(t);

  await postProposal(stack, TEN);
  await stack.mention(OFFICERS, OFFICER, "move Fenwick to healer");
  assert.equal(Schema.decodeUnknownSync(promptOf)(JSON.parse(pi.started.at(-1)?.prompt ?? "{}")).repliedProposal, undefined);
});

test("a roster write for the other raid is refused on a reply to a proposal card, and the raid of the card passes", async t => {
  const { stack } = twoRaids(t);
  const card = await postProposal(stack, TEN);
  const reply = (await stack.mention(OFFICERS, OFFICER, "move Fenwick to healer", { reference: card })).messageId;
  const plain = (await stack.mention(OFFICERS, OFFICER, "draft the roster")).messageId;
  const context = { requester: OFFICER, requestId: reply, now: NOW };
  const refusal = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await run(stack.env, guardProposalReply(context, TWENTY)) ?? "{}")).error;

  assert.match(refusal, /proposal of raid 2 \(.*10 players\)\. The call is for raid 1\. Use raid 2\..*Nothing was changed\.$/u);
  assert.equal(await run(stack.env, guardProposalReply(context, TEN)), null);
  assert.equal(await run(stack.env, guardProposalReply({ ...context, requestId: plain }, TWENTY)), null);
  assert.equal(await run(stack.env, guardProposalReply({ ...context, requester: MEMBER }, TWENTY)), null);
});

test("an old card keeps its raid and says that it is old", async t => {
  const { stack } = twoRaids(t);
  const card = await postProposal(stack, TEN);
  const context = { requester: OFFICER, requestId: (await stack.mention(OFFICERS, OFFICER, "is this still good?", { reference: card })).messageId, now: NOW };
  const status = async (at = NOW) => (await run(stack.env, readProposalReply(stack.env, discord(stack), { ...context, now: at })))?.status;

  assert.equal(await status(), "draft");
  assert.equal(await status("2026-12-11T19:00:00.000Z"), "expired");
  stack.database.prepare("UPDATE raid_roster_proposals SET status = 'superseded' WHERE raid_id = ?").run(TEN);
  assert.equal(await status(), "superseded");
  assert.equal((await run(stack.env, readProposalReply(stack.env, discord(stack), context)))?.raid.id, TEN);
  assert.match(await run(stack.env, guardProposalReply(context, TWENTY)) ?? "", /Use raid 2\./u);
});

test("the proposal reference is for a serving officer in an officers channel only", async t => {
  const { stack, pi } = twoRaids(t);
  const card = await postProposal(stack, TEN);
  const context = { requester: OFFICER, requestId: (await stack.mention(OFFICERS, OFFICER, "who is on this?", { reference: card })).messageId, now: NOW };

  assert.equal((await run(stack.env, readProposalReply(stack.env, discord(stack), context)))?.raid.id, TEN);

  const cardChannel = stack.sim.channels.find(channel => channel.id === OFFICERS);
  assert.ok(cardChannel);
  cardChannel.permission_overwrites.push({ id: MEMBER, type: 1, allow: String(1n << 10n), deny: "0" });
  assert.equal(await run(stack.env, readProposalReply(stack.env, discord(stack), context)), null, "a member can read the channel of the card");
  cardChannel.permission_overwrites.pop();
  stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.equal(await run(stack.env, readProposalReply(stack.env, discord(stack), context)), null);

  await stack.mention(GENERAL, MEMBER, "what is this?", { reference: card });
  assert.doesNotMatch(pi.started.at(-1)?.prompt ?? "", /repliedProposal/u);
});

test("a reply to a plain post of the bot shows that post as the reply target, and another bot's post stays out", async t => {
  const { stack, pi } = twoRaids(t);
  const target = looseStruct({ recentChannelMessages: looseStruct({ replyTarget: Schema.optional(looseStruct({ author: Schema.String, text: Schema.String, mention: Schema.optional(Schema.String) })) }) });
  const replyTarget = () => Schema.decodeUnknownSync(target)(JSON.parse(pi.started.at(-1)?.prompt ?? "{}")).recentChannelMessages.replyTarget;

  await stack.mention(GENERAL, MEMBER, "what time then?", { reference: stack.sim.say(GENERAL, BOT_ID, "Thursday's raid moved to 9 pm.") });
  assert.equal(replyTarget()?.author, "you (the bot)");
  assert.equal(replyTarget()?.text, "Thursday's raid moved to 9 pm.");
  assert.equal(replyTarget()?.mention, undefined);

  stack.sim.members.push({ ...stack.sim.members[0] ?? assert.fail("no member"), id: "700900000000000077", bot: true });
  await stack.mention(GENERAL, MEMBER, "and this?", { reference: stack.sim.say(GENERAL, "700900000000000077", "Patch notes are out.") });
  assert.equal(replyTarget(), undefined);
});

test("the roster tool cannot draft the other raid on a direct reply, even with an explicit raid ID", async t => {
  const { stack } = twoRaids(t);
  const card = await postProposal(stack, TEN);
  const reply = await stack.mention(OFFICERS, OFFICER, "change this lineup", { reference: card });
  const tool = (effectTools(stack.env, raidOfficerTools(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { requester: OFFICER, requestId: reply.messageId, channelId: OFFICERS, now: NOW }))).find(item => item.definition.function.name === "draft_raid");

  assert.ok(tool);
  assert.match(await runPure(tool.run(JSON.stringify({ action: "roster", raid: TWENTY }))), /Nothing was changed/u);
  assert.deepEqual(stack.database.prepare("SELECT raid_id FROM raid_roster_proposals").all().map(row => row["raid_id"]), [TEN]);
});
