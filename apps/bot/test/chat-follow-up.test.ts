import assert from "node:assert/strict";
import { test } from "node:test";
import { signRequestHook } from "@tiger/core/request-hooks";
import { prepareDiscordMention } from "../src/bot-requests.ts";
import { BOT, CHANNEL, MEMBER, NOW, REQUEST, loopFixture } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "./run-effect.ts";

type Extra = Partial<{ content: string; has_attachments: boolean; flags: number; message_reference: { message_id: string; channel_id: string } }>;

const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

test("plain guild chat never starts an answer, not even right after the bot answered the same member; an explicit reply does, with no ping and also silent", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  const replyId = "900000000000000002";
  f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', reply_id = ? WHERE message_id = ?").run(replyId, REQUEST);
  f.database.prepare("INSERT INTO bot_messages VALUES (?, ?, ?, 'posted', 'Send the patch notes.', ?, ?)").run(replyId, CHANNEL, BOT, REQUEST, at(1));

  async function send(id: string, minutes: number, extra: Extra = {}) {
    const body = JSON.stringify({ id, guild_id: f.env.DISCORD_GUILD_ID, channel_id: CHANNEL, content: "Also check this.", author: { id: MEMBER, username: "Member" }, mentions: [], ...extra });
    const timestamp = String(Date.parse(at(minutes)) / 1_000);
    const request = new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", body, headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(f.env.DISCORD_MENTION_HOOK_SECRET ?? "", timestamp, body) } });

    return runPrepared(f.env, prepareDiscordMention(request, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), at(minutes)));
  }

  const requests = () => f.count("SELECT COUNT(*) n FROM bot_requests");

  for (const [id, extra] of [["900000000000000003", {}], ["900000000000000004", { content: "", has_attachments: true }]] as const) {
    assert.deepEqual(await (await send(id, 2, extra)).json(), { ignored: true }, "plain chat right after the answer");
  }

  assert.equal(requests(), 1);
  assert.equal(f.count("SELECT COUNT(*) n FROM bot_runs"), 0);
  assert.equal(f.textInputs.length, 0, "no model call");
  assert.equal(f.state.paths.length, 0, "no Discord read");

  const reference = { message_reference: { message_id: replyId, channel_id: CHANNEL } };
  assert.deepEqual(await (await send("900000000000000005", 3, reference)).json(), { accepted: true }, "a reply with no ping");
  assert.deepEqual(await (await send("900000000000000006", 4, { ...reference, flags: 4_096 })).json(), { accepted: true }, "a silent reply");
  assert.equal(requests(), 3);
  assert.equal(f.count("SELECT COUNT(*) n FROM bot_requests WHERE reference_id = ?", replyId), 2);

  assert.deepEqual(await (await send("900000000000000007", 5)).json(), { ignored: true }, "plain chat after an answer to a reply");
  assert.equal(requests(), 3);
});
