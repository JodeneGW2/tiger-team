import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import * as Effect from "effect/Effect";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { AgentRequestStore } from "../src/stores/agent-request-store.ts";
import { syncRequestSearch } from "../src/bot-history.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { CHANNEL, MEMBER, NOW, REQUEST, loopFixture, type LoopFixture } from "./bot-loop-fixture.ts";
import { boundTools } from "./bound-tools.ts";
import { run } from "./run-effect.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const decodeMacros = Schema.decodeUnknownSync(looseStruct({ macros: Schema.Array(looseStruct({ text: Schema.String })) }));

const near = (n: number) => String(BigInt(REQUEST) - BigInt(n) * 1_000_000n);

const FAILURE_TEXT = "That request did not go through. Ask the GM to check it.";

const minutesBefore = (count: number) => new Date(Date.parse(NOW) - count * 60_000).toISOString();

function seed(f: LoopFixture) {
  const insert = f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Member', ?, ?, ?, ?, ?, 'answer', ?, ?)");
  const posted = f.database.prepare("INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at) VALUES (?, ?, ?, 'posted', ?, NULL, ?)");

  const rows = [
    { id: near(3), state: "failed", request: "wibblefrotz failed", stored: "SECRET-FAILED-ANSWER\n/cast Failedmacro", shown: FAILURE_TEXT },
    { id: near(2), state: "capped", request: "wibblefrotz capped", stored: "SECRET-CAPPED-ANSWER\n/cast Cappedmacro", shown: "That's my reply limit for today. Catch me tomorrow." },
    { id: near(1), state: "gated", request: "wibblefrotz fine", stored: "VISIBLE-ANSWER\n/cast Fine", shown: "VISIBLE-ANSWER\n/cast Fine" },
  ];

  for (const [index, item] of rows.entries()) {
    const at = minutesBefore(30 - index);
    insert.run(item.id, MEMBER, CHANNEL, item.request, at, at.slice(0, 10), item.state, near(10 + index), item.stored);
    posted.run(near(10 + index), CHANNEL, f.env.DISCORD_APPLICATION_ID, item.shown, at);
  }

  const pending = minutesBefore(5);
  insert.run(near(4), MEMBER, CHANNEL, "wibblefrotz pending", pending, pending.slice(0, 10), "gated", null, "SECRET-PENDING-ANSWER\n/cast Pendingmacro");
}

async function tool(f: LoopFixture, name: string) {
  const row = { message_id: REQUEST, channel_id: CHANNEL, requester_id: MEMBER, request_text: "again", created_at: NOW, reference_id: null };
  const parts = { holds: rolesOf("member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "again" };
  const found = boundTools(f.env, await run(f.env, toolbox(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row, parts))).find(item => item.definition.function.name === name);
  assert.ok(found, name);

  return found;
}

const FORBIDDEN = /SECRET-(FAILED|CAPPED|PENDING)-ANSWER|Failedmacro|Cappedmacro|Pendingmacro/u;

test("earlier_answers shows the posted text of a failed or capped row, never its stored answer", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  seed(f);
  const text = await (await tool(f, "earlier_answers")).run("{}");

  assert.doesNotMatch(text, FORBIDDEN);
  assert.match(text, /VISIBLE-ANSWER/u);
  assert.ok(text.includes(FAILURE_TEXT), "the failed row shows the failure reply that was posted");
});

test("conversation turns, request search and macros never read the stored answer of a failed, capped or undelivered row", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  seed(f);
  await run(f.env, syncRequestSearch(NOW));
  const conversation = await tool(f, "conversation");
  const turns = await conversation.run("{}");
  const found = await conversation.run(JSON.stringify({ query: "wibblefrotz" }));
  const macros = await conversation.run(JSON.stringify({ scope: "macros" }));

  assert.doesNotMatch(turns, FORBIDDEN);
  assert.doesNotMatch(found, FORBIDDEN);
  assert.doesNotMatch(macros, FORBIDDEN);
  assert.match(turns, /VISIBLE-ANSWER/u);
  assert.match(found, /wibblefrotz fine/u);
  assert.match(macros, /Fine/u);
  assert.equal(decodeMacros(JSON.parse(macros)).macros.length, 1);
});

test("the earlier replies that go into the prompt never carry the stored answer of a failed or capped row", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  seed(f);
  const since = new Date(Date.parse(NOW) - 30 * 86_400_000).toISOString();
  const replies = await run(f.env, Effect.flatMap(AgentRequestStore, store => store.readRecentReplies(CHANNEL, since, NOW, 10)));
  const all = replies.map(reply => reply.text).join("\n");

  assert.doesNotMatch(all, FORBIDDEN);
  assert.match(all, /VISIBLE-ANSWER/u);
  assert.ok(all.includes(FAILURE_TEXT));
});
