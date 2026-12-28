import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { RUN_TOKEN_SECONDS, signRunToken, type RunClaims } from "@tiger/core/run-token";
import { BOT_ID, GUILD_ID, fixtureId } from "../corpus/world.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { runPersistentRequest } from "../src/bot-requests.ts";
import { DEFAULT_RUN_BUDGET } from "../src/bot-run-state.ts";
import { EventStore } from "../src/events-store.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { run, runPrepared } from "./run-effect.ts";

const decodeToolBody = Schema.decodeUnknownSync(looseStruct({ text: Schema.optional(Schema.String), error: Schema.optional(Schema.String), isError: Schema.optional(Schema.Boolean) }));

const decodeRows = Schema.decodeUnknownSync(Schema.Array(looseStruct({ call_id: Schema.String })));

const decodeOutcome = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String }));

const OFFICER = fixtureId("member.m02");

const OTHER = fixtureId("member.m07");

const GENERAL = fixtureId("channel.general");

const ANSWER = "Done, it is on the schedule.";

const INCIDENT_SUMMARY = "Zorblax took the second blade by mistake.";

function eventNamespace(): EventNamespace {
  const stores = new Map<string, EventStore>();

  return {
    getByName(id) {
      let store = stores.get(id);

      if (store === undefined) {
        store = new EventStore(sqliteEventSql(new DatabaseSync(":memory:")));
        stores.set(id, store);
      }

      const active = store;

      return {
        peekCreate: async (eventId, input, creatorId, seriesId) => active.peekCreate(eventId, input, creatorId, seriesId),
        create: async (eventId, input, creatorId, now, seriesId) => active.create(eventId, input, creatorId, now, seriesId),
        read: async () => active.read(),
        signup: async (...args) => active.signup(...args),
        edit: async (...args) => active.edit(...args),
        transition: async (...args) => active.transition(...args),
        remove: async () => ({ removed: true }),
        wake: async () => undefined,
      };
    },
  };
}

async function open(author: string, channel: string) {
  const stack = quietStack();
  stack.setRaids("base");
  Object.assign(stack.env, { EVENT_OBJECT: eventNamespace() });
  stack.sim.channels.push({ id: "702000000000000050", name: "lfg", type: 0, parent_id: null, position: 50, topic: null, permission_overwrites: [] });
  const id = stack.sim.say(channel, author, "hello");
  await stack.hook(id, channel, author, "hello", null, false);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const claims: RunClaims = { v: 1, requester: author, guild: GUILD_ID, channel, dm: false, run: id, exp: Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS };

  const call = async (family: string, tool: string, args: Readonly<Record<string, string | number | readonly string[]>>) => {
    const token = await signRunToken(RUN_TOKEN_SECRET, claims);
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify(args) }) }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
    const body = decodeToolBody(await response.json());

    return { status: response.status, text: body.text ?? body.error ?? "", isError: body.isError ?? true };
  };

  return { stack, id, call };
}

const rowKinds = (ctx: Awaited<ReturnType<typeof open>>) => decodeRows(ctx.stack.database.prepare("SELECT call_id FROM agent_run_words WHERE request_id = ? AND kind = 'private'").all(ctx.id)).map(row => row.call_id.split(":")[0]);

async function deliver(runCtx: Awaited<ReturnType<typeof open>>, text: string) {
  runCtx.stack.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = ? WHERE message_id = ?").run(text, runCtx.id);
  await run(runCtx.stack.env, runPersistentRequest(runCtx.stack.env, withDiscordGlobalLimit(runCtx.stack.transport, createDiscordGlobalLimit()), runCtx.id, { start: Date.now(), budget: DEFAULT_RUN_BUDGET, around: work => work }));
  const dm = runCtx.stack.sim.openDm(OFFICER);
  const sent = runCtx.stack.sim.messages.filter(message => message.author === BOT_ID);

  return { inChannel: sent.filter(message => message.channel_id === GENERAL).map(message => message.content), inDirect: sent.filter(message => message.channel_id === dm).map(message => message.content) };
}

test("a reply that only confirms an event write is posted in the public channel", async t => {
  const run = await open(OFFICER, GENERAL);
  t.after(() => run.stack.close());

  const made = await run.call("write", "create_run", { kind: "dungeon", title: "Deadmines", date: "2027-01-05", time: "20:00" });
  assert.equal(made.isError, false, made.text);
  assert.equal(decodeOutcome(JSON.parse(made.text)).outcome, "created");

  assert.deepEqual(rowKinds(run), ["write-member"], "the event write left only a confirmation row");

  const delivered = await deliver(run, ANSWER);

  assert.ok(delivered.inChannel.some(content => content.endsWith(ANSWER)), "the confirmation is in the channel");
  assert.deepEqual(delivered.inDirect, [], "nothing goes to direct messages");
});

test("an officer write that only confirms leaves only a confirmation row in a public channel, and its reply is posted", async t => {
  const run = await open(OFFICER, GENERAL);
  t.after(() => run.stack.close());

  const saved = await run.call("write", "set_class_seats", { role: "tank", classes: ["Warrior"] });
  assert.equal(saved.isError, false, saved.text);
  assert.deepEqual(rowKinds(run), ["write-officer"]);

  const delivered = await deliver(run, ANSWER);

  assert.ok(delivered.inChannel.some(content => content.endsWith(ANSWER)), "the confirmation is in the channel");
});

test("a write that returns a stored incident summary is refused in a public channel before it saves anything", async t => {
  const run = await open(OFFICER, GENERAL);
  t.after(() => run.stack.close());

  const refused = await run.call("write", "manage_loot_incident", { action: "record", kind: "wrong_delivery", item: "Fixture Blade", summary: INCIDENT_SUMMARY, raid: 1, toMemberId: OTHER });

  assert.equal(refused.status, 403);
  assert.match(refused.text, /Ask me in an officers channel or a DM/u);
  assert.equal(run.stack.database.prepare("SELECT count(*) AS n FROM loot_incidents WHERE summary = ?").get(INCIDENT_SUMMARY)?.["n"], 0);
});

test("only writes that return no stored records are marked as confirmation-only", () => {
  const confirming = Object.entries(AGENT_TOOLS).filter(([, access]) => "confirmation" in access && access.confirmation === true).map(([name]) => name).sort();

  assert.deepEqual(confirming, [
    "assign_boss_duty", "cancel_raid_series", "cancel_run", "create_run", "delete_run", "draft_boss_strategy", "edit_run", "link_raid_log", "post_events_launcher", "post_funnel_report",
    "profession_reminder", "publish_run", "record_loot_award", "reschedule_run", "set_class_seats", "set_member_crew", "set_member_rank", "set_raid_groups", "start_loot_season",
  ]);
});
