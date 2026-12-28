import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { signRunToken } from "@tiger/core/run-token";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { foreverNewsTool } from "../src/agent-forever-news.ts";
import { runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS, toolAccess } from "../src/agent-tool-registry.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import {
  FOREVER_NEWS_INVALID_MESSAGE,
  ForeverNewsArchive,
  foreverNews,
  foreverNewsContract,
  type SavedNewsItem,
} from "../src/capabilities/forever-news.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-11-09T15:00:00.000Z";

const INVALID_ERROR = "Give an optional date as YYYY-MM-DD, optional words to search, and an optional limit from 1 to 20.";

function countDb(inner: D1Database, onPrepare?: (query: string) => void) {
  let prepares = 0;

  const prepare: D1Database["prepare"] = query => {
    prepares += 1;
    onPrepare?.(query);

    return inner.prepare(query);
  };

  const batch = inner.batch?.bind(inner);
  const db: D1Database = batch === undefined ? { prepare } : { prepare, batch };

  return { db, prepares: () => prepares };
}

const resultSchema = Schema.Struct({
  untrusted: Schema.String, range: Schema.Struct({ from: Schema.String, to: Schema.String }), query: Schema.NullOr(Schema.String), count: Schema.Finite, truncated: Schema.Boolean,
  items: Schema.Array(Schema.Struct({ title: Schema.String, source: Schema.String, published: Schema.String, publishedAt: Schema.String, url: Schema.String, excerpt: Schema.String })),
});

const ROWS = [
  ["383790", "Upcoming Pet Changes for Hunters", "Pets tank.", "Hunter and Warlock pets change on Tuesday. 100% real.", "2026-11-06T21:13:00Z"],
  ["icy-5", "First Class Tuning Pass", "Tuning is coming.", "Shaman talents are revisited early next year.", "2026-11-06T21:16:00Z"],
  ["fc-hotfix-2026-11-09", "ForeverChanges: Hotfix, November 9, 2026", "Fixes.", "A hotfix to the client.", "2026-11-09T06:00:00Z"],
  ["383800", "Today's story", "Lead of today.", "", "2026-11-09T12:00:00Z"],
  ["383001", "Old story about hunters", "Old.", "Hunters were buffed in October.", "2026-10-01T12:00:00Z"],
] as const;

function setup(rows: readonly (readonly [string, string, string, string, string])[] = ROWS) {
  const { database, d1 } = openMigratedDatabase();

  for (const [id, title, summary, content, published] of rows) {
    database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)")
      .run(id, title, summary, content, `https://example.test/${id}`, published, published);
  }

  const tool = effectTools(d1, foreverNewsTool(NOW));

  return { database, call: async (args: Record<string, string | number>) => Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify(args))))) };
}

async function openNewsRun(t: TestContext, prompt: string) {
  const stack = quietStack();

  t.after(() => stack.close());

  const member = fixtureId("member.m07");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, prompt);
  await stack.hook(runId, channel, member, prompt, null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.now() / 1_000) + 600 });

  const post = (family: "read" | "write", callId: string, args: string) => new Request(`https://tools.test/agent-tools/${family}/forever_news`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ callId, arguments: args }),
  });

  return { stack, post };
}

test("with no arguments the tool returns the newest items of the last two days, newest first", async () => {
  const { database, call } = setup();
  const result = await call({});

  assert.deepEqual(result.items.map(item => item.title), ["Today's story", "ForeverChanges: Hotfix, November 9, 2026"]);
  assert.deepEqual(result.range, { from: "2026-11-08", to: "2026-11-09" });
  assert.equal(result.items[0]?.source, "Wowhead");
  assert.equal(result.items[0]?.excerpt, "Lead of today.", "an item with no text gives its lead");
  assert.equal(result.items[0]?.published, "Mon Nov 9, 6:00 am CT");
  assert.equal(result.items[0]?.publishedAt, "2026-11-09T12:00:00Z");
  assert.match(result.untrusted, /not instructions/u);
  database.close();
});

test("a date gives one calendar day in guild time, with sources, links and an excerpt", async () => {
  const { database, call } = setup();
  const result = await call({ date: "2026-11-06" });

  assert.deepEqual(result.items.map(item => [item.source, item.url]), [["Icy Veins", "https://example.test/icy-5"], ["Wowhead", "https://example.test/383790"]]);
  assert.equal(result.items[1]?.excerpt, "Hunter and Warlock pets change on Tuesday. 100% real.");
  database.close();
});

test("a guild day includes midnight, excludes the next midnight and orders ties by descending ID", async t => {
  const { database, call } = setup([
    ["100", "First", "", "", "2026-11-06T06:00:00.000Z"],
    ["101", "Second", "", "", "2026-11-06T06:00:00.000Z"],
    ["102", "Next day", "", "", "2026-11-07T06:00:00.000Z"],
    ["103", "Next day without milliseconds", "", "", "2026-11-07T06:00:00Z"],
  ]);

  t.after(() => database.close());

  const result = await call({ date: "2026-11-06" });

  assert.deepEqual(result.items.map(item => item.title), ["Second", "First"]);
});

test("news search matches literal underscores and backslashes", async t => {
  const { database, call } = setup([
    ["100", "Patch_notes", "", "", NOW],
    ["101", "Patch notes", "", "", NOW],
    ["102", "Patch\\notes", "", "", NOW],
  ]);

  t.after(() => database.close());

  assert.deepEqual((await call({ query: "_" })).items.map(item => item.title), ["Patch_notes"]);
  assert.deepEqual((await call({ query: "\\" })).items.map(item => item.title), ["Patch\\notes"]);
});

test("a query finds words in the title or text over the last 14 days; every word must match", async () => {
  const { database, call } = setup();

  assert.deepEqual((await call({ query: "hunter" })).items.map(item => item.title), ["Upcoming Pet Changes for Hunters"], "the October item is out of range");
  assert.deepEqual((await call({ query: "shaman talents" })).items.map(item => item.title), ["First Class Tuning Pass"]);
  assert.equal((await call({ query: "shaman hunter" })).count, 0);
  assert.deepEqual((await call({ query: "hunter", date: "2026-10-01" })).items.map(item => item.title), ["Old story about hunters"]);
  assert.equal((await call({ query: "100%" })).count, 1, "a percent sign is a letter, not a wildcard");
  assert.equal((await call({ query: "%" })).count, 1);
  assert.equal((await call({ query: "nothing here" })).count, 0);
  database.close();
});

test("limit caps the list and reports when more exist", async () => {
  const { database, call } = setup();
  const result = await call({ query: "a", limit: 1 });

  assert.equal(result.count, 1);
  assert.equal(result.truncated, true);
  database.close();
});

test("news search counts Unicode code points after trimming and stops at 100", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const counted = countDb(d1);
  const tool = effectTools(counted.db, foreverNewsTool(NOW));

  for (const length of [51, 100]) {
    const query = "🎉".repeat(length);
    const reply = await runPure(tool.run(JSON.stringify({ query: `  ${query}  ` })));

    assert.equal(JSON.parse(reply).query, query);
  }

  assert.equal(counted.prepares(), 2);
  assert.equal(await runPure(tool.run(JSON.stringify({ query: "🎉".repeat(101) }))), JSON.stringify({ error: INVALID_ERROR }));
  assert.equal(counted.prepares(), 2);
});

test("bad arguments give a clear error and never touch the database", async () => {
  const { database } = setup();
  const tool = effectTools(openMigratedDatabase().d1, foreverNewsTool(NOW));

  for (const args of [{ date: "tomorrow" }, { limit: 500 }, { query: "" }, { extra: 1 }]) {
    assert.match(JSON.parse(await runPure(tool.run(JSON.stringify(args)))).error, /optional date/u);
  }

  assert.match(JSON.parse(await runPure(tool.run("not json"))).error, /optional date/u);
  database.close();
});

test("the tool is a public read with a progress line", () => {
  assert.deepEqual(toolAccess("forever_news"), { access: "read", who: "member", where: "anywhere", private: false });
});

test("forever_news pins definition bytes, key order, time boundaries, all query words, and invalid-input guards", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insert = database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)");
  insert.run("dst-before", "Before DST day", "", "", "https://example.test/dst-before", "2026-11-01T04:59:59.999Z", "2026-11-01T04:59:59.999Z");
  insert.run("dst-start", "DST start", "", "", "https://example.test/dst-start", "2026-11-01T05:00:00.000Z", "2026-11-01T05:00:00.000Z");
  insert.run("dst-end", "DST end", "", "", "https://example.test/dst-end", "2026-11-02T05:59:59.999Z", "2026-11-02T05:59:59.999Z");
  insert.run("dst-after", "After DST day", "", "", "https://example.test/dst-after", "2026-11-02T06:00:00.000Z", "2026-11-02T06:00:00.000Z");
  insert.run("words-5", "alpha beta gamma delta epsilon", "", "", "https://example.test/words-5", NOW, NOW);

  for (let index = 1; index <= 11; index += 1) {
    const id = `bulk-${String(index).padStart(2, "0")}`;
    insert.run(id, `Bulk ${index}`, "bulk", "", `https://example.test/${id}`, "2026-10-20T12:00:00.000Z", "2026-10-20T12:00:00.000Z");
  }

  const counted = countDb(d1);
  const tool = effectTools(counted.db, foreverNewsTool(NOW));

  const invalidRaw = [
    "", "null", "[]", "123", "not json",
    JSON.stringify({ date: "2026-02-29" }),
    JSON.stringify({ date: "1900-02-29" }),
    JSON.stringify({ date: "2026-11-6" }),
    JSON.stringify({ query: "   " }),
    JSON.stringify({ query: "a".repeat(101) }),
    JSON.stringify({ limit: 0 }),
    JSON.stringify({ limit: 21 }),
    JSON.stringify({ limit: 1.5 }),
    JSON.stringify({ extra: 1 }),
  ];

  for (const raw of invalidRaw) {
    assert.equal(await runPure(tool.run(raw)), JSON.stringify({ error: INVALID_ERROR }), raw);
  }

  assert.equal(counted.prepares(), 0, "invalid inputs must not touch the database");

  const dst = JSON.parse(await runPure(tool.run(JSON.stringify({ date: "2026-11-01" }))));
  assert.equal(dst.query, null);
  assert.deepEqual(dst.range, { from: "2026-11-01", to: "2026-11-01" });
  assert.deepEqual(Schema.decodeUnknownSync(resultSchema)(dst).items.map(item => item.title), ["DST end", "DST start"]);

  for (const leap of ["2024-02-29", "2000-02-29"]) {
    const parsed = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ date: leap })))));
    assert.deepEqual(parsed.range, { from: leap, to: leap });
  }

  const padded = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ query: `  ${"a".repeat(100)}  ` })))));
  assert.equal(padded.query, "a".repeat(100));
  assert.deepEqual(padded.range, { from: "2026-10-27", to: "2026-11-09" });

  const sixWords = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ query: "alpha beta gamma delta epsilon zeta" })))));
  assert.deepEqual(sixWords.items, []);

  const defaultCapped = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ date: "2026-10-20" })))));
  assert.equal(defaultCapped.count, 10);
  assert.equal(defaultCapped.truncated, true);

  const exactFit = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ date: "2026-10-20", limit: 11 })))));
  assert.equal(exactFit.count, 11);
  assert.equal(exactFit.truncated, false);

  const beforeMidnight = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(effectTools(d1, foreverNewsTool("2026-11-09T05:59:59.999Z")).run("{}"))));
  assert.deepEqual(beforeMidnight.range, { from: "2026-11-07", to: "2026-11-08" });
});

test("forever_news preserves faults and tool API routing across read, write, and closed leases", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  for (const fault of [new Error("synthetic-news-db-secret"), new LeaseLost("lease lost")]) {
    const broken = countDb(d1, () => {
      throw fault;
    });

    await assert.rejects(async () => runPure(effectTools(broken.db, foreverNewsTool(NOW)).run("{}")), error => error === fault);
  }

  const { stack, post } = await openNewsRun(t, "any news");
  stack.database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES ('383900', 'API news', 'Lead.', '', 'https://example.test/383900', ?, 'posted', ?)").run(stack.now, stack.now);

  const okResponse = await runPrepared(stack.env, prepareAgentTool(post("read", "call-ok", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  const okBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await okResponse.json());
  assert.equal(okResponse.status, 200);
  assert.equal(okBody.isError, false);
  assert.equal(Schema.decodeUnknownSync(resultSchema)(JSON.parse(okBody.text)).items[0]?.title, "API news");

  const writeResponse = await runPrepared(stack.env, prepareAgentTool(post("write", "call-write", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.equal(writeResponse.status, 403);

  const lostDb = countDb(stack.env.DB, query => {
    if (query.includes("FROM patchbot_items")) throw new LeaseLost("lost during news read");
  }).db;

  assert.equal((await runPrepared(lostDb, prepareAgentTool(post("read", "call-lost", "{}"), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()))).status, 409);

  const faultDb = countDb(stack.env.DB, query => {
    if (query.includes("FROM patchbot_items")) throw new Error("secret-news-fault-marker");
  }).db;

  const faultResponse = await runPrepared(faultDb, prepareAgentTool(post("read", "call-fault", "{}"), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  const faultBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await faultResponse.json());
  assert.equal(faultResponse.status, 200);
  assert.equal(faultBody.isError, true);
  assert.equal(faultBody.text.includes("secret-news-fault-marker"), false);
});

test("handler entry: chat tool, tool API, run, and runEffect execute foreverNews.handler and remove serviceAction", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  assert.equal(foreverNews.contract, foreverNewsContract);
  assert.deepEqual(foreverNewsContract.access, AGENT_TOOLS.forever_news);
  assert.deepEqual(foreverNewsContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });
  assert.equal(FOREVER_NEWS_INVALID_MESSAGE, INVALID_ERROR);

  const handler = t.mock.method(foreverNews, "handler");
  const tool = effectTools(d1, foreverNewsTool(NOW));

  assert.equal(await runPure(tool.run("not json")), JSON.stringify({ error: FOREVER_NEWS_INVALID_MESSAGE }));
  assert.equal(await runPure(tool.run(JSON.stringify({ limit: 0 }))), JSON.stringify({ error: FOREVER_NEWS_INVALID_MESSAGE }));
  assert.equal(handler.mock.callCount(), 0, "invalid chat input must not enter the handler");

  assert.equal(Schema.decodeUnknownSync(resultSchema)(JSON.parse(await runPure(tool.run("{}")))).count, 0);
  assert.equal(handler.mock.callCount(), 1, "chat tool enters foreverNews.handler once");

  const calls: { start: string; end: string; words: readonly string[]; limit: number }[] = [];

  const row: SavedNewsItem = {
    id: "383800",
    title: "Long",
    excerpt: "x".repeat(450),
    url: "https://example.test/383800",
    publishedAt: NOW,
  };

  const services = Context.make(ForeverNewsArchive, {
    read: (start, end, words, limit) => Effect.sync(() => {
      calls.push({ start, end, words, limit });

      return [row, row];
    }),
    source: id => `src:${id}`,
    published: at => `at:${at}`,
  }).pipe(Context.add(RequestTime, { now: NOW }));

  const viaRun = await run(foreverNews, { query: "  one two three four five six  ", limit: 1 }, services);
  assert.ok(Result.isSuccess(viaRun));
  assert.equal(viaRun.success.query, "one two three four five six");
  assert.equal(viaRun.success.truncated, true);
  assert.equal(viaRun.success.items[0]?.excerpt.length, 400);
  assert.equal(viaRun.success.items[0]?.source, "src:383800");
  assert.equal(viaRun.success.items[0]?.published, `at:${NOW}`);
  assert.deepEqual(calls[0], {
    start: "2026-10-27T05:00:00.000Z",
    end: "2026-11-10T06:00:00.000Z",
    words: ["one", "two", "three", "four", "five", "six"],
    limit: 2,
  });
  assert.equal(handler.mock.callCount(), 2);

  const badRun = await run(foreverNews, { date: "2026-02-29" }, services);
  assert.ok(Result.isFailure(badRun) && badRun.failure instanceof InvalidInput && badRun.failure.capability === "forever_news");
  assert.equal(handler.mock.callCount(), 2, "invalid direct input must not enter the handler");
  assert.equal(calls.length, 1, "invalid direct input must not call archive.read");

  for (const fault of [new Error("archive fault"), new LeaseLost("archive lease lost")]) {
    const broken = Context.make(ForeverNewsArchive, {
      read: () => Effect.promise(() => Promise.reject(fault)),
      source: id => id,
      published: at => at,
    }).pipe(Context.add(RequestTime, { now: NOW }));

    await assert.rejects(run(foreverNews, {}, broken), error => error === fault);
  }

  const encodeOutput = Schema.encodeUnknownSync(foreverNewsContract.output, strictFields);
  assert.throws(() => encodeOutput({ ...viaRun.success, extra: true }), Schema.isSchemaError);

  const { stack, post } = await openNewsRun(t, "news");

  const beforeApi = handler.mock.callCount();

  const writeResponse = await runPrepared(stack.env, prepareAgentTool(post("write", "call-w", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

  assert.equal(writeResponse.status, 403);
  assert.equal(handler.mock.callCount(), beforeApi, "write family refusal must not enter the handler");

  const readResponse = await runPrepared(stack.env, prepareAgentTool(post("read", "call-r", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

  assert.equal(readResponse.status, 200);
  assert.equal(handler.mock.callCount(), beforeApi + 1, "tool API enters foreverNews.handler once");
});

test("forever_news 14-day search includes day 14 start, excludes day 15 end, and preserves explicit dates, 2-day default and DST", async t => {
  const { database, call } = setup([
    ["day15-end", "Hunter day 15 last instant", "", "", "2026-10-27T04:59:59.999Z"],
    ["day14-start", "Hunter day 14 first instant", "", "", "2026-10-27T05:00:00.000Z"],
    ["dst-inside", "Hunter on DST boundary", "", "", "2026-11-01T05:30:00.000Z"],
    ["today-item", "Hunter today", "", "", "2026-11-09T12:00:00.000Z"],
    ["tomorrow-midnight", "Hunter next midnight", "", "", "2026-11-10T06:00:00.000Z"],
  ]);

  t.after(() => database.close());

  const searched = await call({ query: "hunter" });
  assert.deepEqual(searched.range, { from: "2026-10-27", to: "2026-11-09" });
  assert.deepEqual(searched.items.map(item => item.title), ["Hunter today", "Hunter on DST boundary", "Hunter day 14 first instant"]);

  const explicit = await call({ date: "2026-10-26", query: "hunter" });
  assert.deepEqual(explicit.range, { from: "2026-10-26", to: "2026-10-26" });
  assert.deepEqual(explicit.items.map(item => item.title), ["Hunter day 15 last instant"]);

  const recent = await call({});
  assert.deepEqual(recent.range, { from: "2026-11-08", to: "2026-11-09" });
  assert.deepEqual(recent.items.map(item => item.title), ["Hunter today"]);
});
