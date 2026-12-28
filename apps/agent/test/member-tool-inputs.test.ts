import assert from "node:assert/strict";
import { test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { publicSearchTool, PublicWebSearch, recordedGuideSearch } from "../../bot/src/capabilities/public-search.ts";
import { createPollAction, Polls } from "../../bot/src/capabilities/poll.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { toolDefinition } from "../../bot/src/capabilities/agent.ts";
import { joinRunAction } from "../../bot/src/capabilities/event-actions.ts";
import { chatTool } from "../../bot/src/capabilities/chat-tool.ts";
import { RequestTime } from "../../bot/src/capabilities/contract.ts";
import { guildFacts, GuildFactsRecords, type Arguments as GuildFactsArguments } from "../../bot/src/capabilities/guild-facts.ts";
import { runFake } from "./run-effect.ts";

function unexpected(): never {
  return assert.fail("Unexpected guild read");
}

test("Pi passes padded poll text within published schema bounds to the bot for trimming and enforces max lengths", async () => {
  const question = "Q".repeat(298);
  const answer = "A".repeat(53);
  const posts: { readonly question: string; readonly answers: readonly string[]; readonly durationHours: number; readonly multiselect: boolean }[] = [];

  const poll = chatTool(createPollAction, Context.make(Polls, {
    canSend: () => Effect.succeed(true),
    leaks: () => [],
    post: value => Effect.sync(() => {
      posts.push(value);

      return { messageId: "poll" };
    }),
  }));

  const tool = poll.definition.function;

  for (const args of [
    { question: ` ${question} `, answers: [answer, "No"] },
    { question, answers: [` ${answer} `, "No"] },
  ]) {
    const parsed = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: args });
    await runFake(poll.run(JSON.stringify(parsed)));
  }

  assert.throws(() => validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: { question: "Q".repeat(301), answers: ["Yes", "No"] } }), /at most 300/u);
  assert.throws(() => validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: { question: "Ok", answers: ["A".repeat(56), "No"] } }), /at most 55/u);

  const posted = { question, answers: [answer, "No"], durationHours: 24, multiselect: false };
  assert.deepEqual(posts, [posted, posted]);
});

test("Pi passes a padded guild query to the bot for trimming before the length check", async () => {
  const query = "Q".repeat(120);
  const reads: GuildFactsArguments[] = [];

  const services = Context.make(GuildFactsRecords, {
    caller: () => Effect.succeed({ rank: "raider", lead: 0 }),
    roster: unexpected, members: unexpected,
    raids: input => {
      reads.push(input);

      return Effect.succeed({ totals: { raidsHeld: 0, raidsUpcoming: 0, raidsCancelled: 0, firstRaid: null, latestRaid: null }, upcoming: [], past: [], bosses: [] });
    },
  }).pipe(Context.add(RequestTime, { now: "2026-12-16T12:00:00Z" }));

  const facts = chatTool(guildFacts, services);
  const tool = facts.definition.function;
  const args = { topic: "raids", query: query + " " };
  const parsed = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: args });

  await runFake(facts.run(JSON.stringify(parsed)));
  assert.deepEqual(reads, [{ topic: "raids", query, limit: 15 }]);
});

test("Pi and public search accept a long query", async () => {
  const search = publicSearchTool(callId => Context.make(PublicWebSearch, { callId, fallback: "", leaks: () => [], slot: () => Effect.succeed(1), search: ({ query }) => Effect.succeed({ items: [{ title: "Guide", url: "https://example.org/guide", description: query }] }) }));
  const tool = search.definition.function;
  const args = { query: "x".repeat(241) };

  assert.deepEqual(tool.parameters, recordedGuideSearch.definition.function.parameters);
  const parsed = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: args });

  assert.deepEqual(JSON.parse(await runFake(search.run(JSON.stringify(parsed)))), { items: [{ title: "Guide", url: "https://example.org/guide", description: args.query, handle: "web1-1" }] });
});

test("Pi forwards both event and character choices to join_run", () => {
  const tool = toolDefinition(joinRunAction.contract).function;
  const eventId = "abcdef0123456789";

  for (const args of [
    { eventId }, { eventId, option: "Healer" }, { eventId, withdraw: true },
    { raid: 1, state: "in" }, { raid: 1, state: "in", characterId: 2 }, { raid: 1, state: "out" },
  ]) {
    const parsed = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "test", arguments: args });
    assert.deepEqual(parsed, args);
  }
});
