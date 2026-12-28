import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import type { ModelConfig } from "@tiger/core/application";
import type { PiBotService } from "@tiger/core/pi-bot";
import type { CommandComponentInput } from "../src/command-context.ts";
import { prepareNewsComponent, newsButtonId, NEWS_ROLE_NAME, NEWS_ROLE_SETTING } from "../src/forever-news-role.ts";
import { askModel, newsSummaryDue } from "../src/forever-news-run.ts";
import * as Effect from "effect/Effect";
import { runPatchbot, type PatchbotRunEnv } from "../src/patchbot-jobs.ts";
import { cannedSummary, CLASS_ROLES, dayItems, NEWS_ROLE } from "./forever-news-fixture.ts";
import { feed, feedItem, patchbotFixture, PATCHBOT_CHANNEL } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const GUILD = "800000000000000001";

const SECRET = "test-form-secret-at-least-32-characters";

const NOON = "2026-11-06T22:00:00.000Z";

const AFTER_SIX = "2026-11-07T00:00:00.000Z";

const NEXT_SLOT = "2026-11-07T00:05:00.000Z";

type Fixture = ReturnType<typeof patchbotFixture>;

interface Guild {
  roles: { id: string; name: string }[];
  active: { id: string; name: string; parent_id: string }[];
  members: Map<string, Set<string>>;
  calls: string[];
  failSummary: number | null;
  summaryPosts: number;
  dead: Map<string, number>;
  threadsRefused: boolean;
}

interface Model {
  calls: number;
  answer: () => object | Error;
}

function setup(t: TestContext, options: { readonly roles?: Guild["roles"]; readonly model?: Model | null; readonly pi?: PiBotService } = {}) {
  const at = patchbotFixture();
  t.after(() => at.close());
  const guild: Guild = { roles: options.roles ?? [{ id: NEWS_ROLE, name: NEWS_ROLE_NAME }], active: [], members: new Map(), calls: [], failSummary: null, summaryPosts: 0, dead: new Map(), threadsRefused: false };
  const model: Model = options.model === null ? { calls: 0, answer: () => new Error("no model") } : options.model ?? { calls: 0, answer: () => ({ response: cannedSummary(summaryItems()) }) };

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.replace("/api/v10", "");
    guild.calls.push(`${request.method} ${path}`);
    const deadStatus = guild.dead.get(/^\/channels\/(\d+)\/messages$/u.exec(path)?.[1] ?? "");

    if (deadStatus !== undefined) return Response.json({ message: "no", code: deadStatus === 400 ? 50_083 : 10_003 }, { status: deadStatus });

    if (guild.threadsRefused && path === `/channels/${PATCHBOT_CHANNEL}/threads`) return Response.json({ message: "no", code: 50_013 }, { status: 403 });
    const member = new RegExp(`^/guilds/${GUILD}/members/(\\d+)(?:/roles/(\\d+))?$`, "u").exec(path);

    if (path === `/guilds/${GUILD}/roles` && request.method === "GET") return Response.json(guild.roles);

    if (path === `/guilds/${GUILD}/threads/active`) return Response.json({ threads: guild.active });

    if (member?.[1] !== undefined) {
      const held = guild.members.get(member[1]) ?? new Set<string>();
      guild.members.set(member[1], held);

      if (member[2] === undefined) return Response.json({ roles: [...held] });

      if (request.method === "PUT") held.add(member[2]);
      else held.delete(member[2]);

      return new Response(null, { status: 204 });
    }

    if (request.method === "POST" && path === `/channels/${PATCHBOT_CHANNEL}/messages` && !(await request.clone().text()).includes('"embeds"')) {
      guild.summaryPosts++;

      if (guild.summaryPosts === guild.failSummary) return new Response("{}", { status: 403 });
    }

    return at.transport(request);
  };

  const modelConfig: ModelConfig | undefined = options.model === null ? undefined : {
    ai: { async run() {
      model.calls++;
      const answer = model.answer();

      if (answer instanceof Error) throw answer;

      return answer;
    } },
    gateway: "test", textModel: "@cf/test/text",
  };

  const env: WithDb<PatchbotRunEnv> = {
    ...at.env, ...(options.pi && { PI_AGENT: options.pi }), DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, DISCORD_CLASS_ROLE_IDS: JSON.stringify(CLASS_ROLES), modelConfig,
  };

  return { at, guild, model, env, transport, run: (now: string) => run(env, runPatchbot(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))) };
}

function summaryItems() {
  return dayItems().filter(item => item.published_at < "2026-11-07T00:00:00.000Z");
}

function insertItem(at: Fixture, item: { id: string; title: string; summary?: string; content?: string; url?: string; published_at: string }, state = "pending"): void {
  at.database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(item.id, item.title, item.summary ?? "", item.content ?? "", item.url ?? `https://www.wowhead.com/news=${item.id}/x`, item.published_at, state, item.published_at);
}

function insertFixtureItems(at: Fixture): void {
  for (const item of dayItems()) insertItem(at, item);
}

const decodeMessage = Schema.decodeUnknownSync(Schema.Struct({
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.String }))),
  components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) }))),
  allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String), roles: Schema.optional(Schema.Array(Schema.String)) }),
}));

const decodeEphemeralReply = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(4), data: Schema.Struct({ content: Schema.String, flags: Schema.Literal(64) }) }));

const decodeDataContent = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }));

function messages(at: Fixture) {
  return at.messages().map(row => ({ channel: String(row["path"]).split("/")[4] ?? "", ...decodeMessage(JSON.parse(String(row["body"]))) }));
}

function summaries(at: Fixture) {
  return messages(at).filter(message => message.channel === PATCHBOT_CHANNEL && message.embeds === undefined);
}

async function startNewsDay(fixture: ReturnType<typeof setup>) {
  await fixture.at.setFeed(feed());
  insertFixtureItems(fixture.at);
  await fixture.run(NOON);
}

test("the first item of a news day opens one public thread; later items and a retry use it", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  insertItem(at.at, { id: "1", title: "First news", published_at: "2026-11-06T15:00:00Z" });
  insertItem(at.at, { id: "2", title: "Second news", published_at: "2026-11-06T16:00:00Z" });
  await at.run(NOON);

  const threads = at.at.threads();
  assert.equal(threads.length, 1);
  assert.deepEqual(JSON.parse(String(threads[0]?.["body"])), { name: "Forever news · Fri Nov 6", type: 11, auto_archive_duration: 1440 });
  const [thread] = at.at.threadIds();
  assert.deepEqual(messages(at.at).map(message => message.channel), [thread, thread]);

  insertItem(at.at, { id: "3", title: "Third news", published_at: "2026-11-07T01:00:00Z" });
  insertItem(at.at, { id: "4", title: "Fourth news", published_at: "2026-11-06T17:00:00Z" });
  await at.run("2026-11-07T01:30:00.000Z");
  assert.equal(at.at.threads().length, 2);
  assert.equal(JSON.parse(String(at.at.threads()[1]?.["body"])).name, "Forever news · Sat Nov 7");
  assert.equal(messages(at.at).filter(message => message.channel === thread).length, 3);
  assert.deepEqual(at.at.database.prepare("SELECT day, thread_id FROM forever_news_days ORDER BY day").all().map(row => row["day"]), ["2026-11-06", "2026-11-07"]);
});

test("a thread that was opened but not saved is found by its name and not opened again", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  at.guild.active.push({ id: "930000000000000001", name: "Forever news · Fri Nov 6", parent_id: PATCHBOT_CHANNEL });
  at.guild.active.push({ id: "930000000000000002", name: "Forever news · Fri Nov 6", parent_id: "300000000000000099" });
  insertItem(at.at, { id: "1", title: "First news", published_at: "2026-11-06T15:00:00Z" });
  await at.run(NOON);

  assert.equal(at.at.threads().length, 0);
  assert.equal(at.at.database.prepare("SELECT thread_id FROM forever_news_days").get()?.["thread_id"], "930000000000000001");
  assert.equal(at.guild.calls.includes("POST /channels/930000000000000001/messages"), true);
});

test("urgent news posts in the channel with @here; other news stays in the thread and cannot ping anyone", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  insertItem(at.at, { id: "1", title: "Server maintenance tonight", published_at: "2026-11-06T15:00:00Z" });
  insertItem(at.at, { id: "2", title: "WoW Forever Patch Notes 1.61", published_at: "2026-11-06T15:10:00Z" });
  insertItem(at.at, { id: "3", title: "Daily hotfixes are live", summary: "Small fixes.", published_at: "2026-11-06T15:20:00Z" });
  insertItem(at.at, { id: "4", title: "A news about gold", published_at: "2026-11-06T15:30:00Z" });
  await at.run(NOON);

  const [thread] = at.at.threadIds();
  const sent = messages(at.at);
  const urgent = sent.filter(message => message.channel === PATCHBOT_CHANNEL);
  const quiet = sent.filter(message => message.channel === thread);

  assert.equal(urgent.length, 2);
  assert.ok(urgent.every(message => message.content?.startsWith("@here") && message.allowed_mentions.parse.join() === "everyone"));
  assert.equal(quiet.length, 2);
  assert.ok(quiet.every(message => !message.content?.includes("@here") && message.allowed_mentions.parse.length === 0));
  assert.equal(at.at.threads().length, 1, "urgent news opens no thread");

  at.at.database.prepare("UPDATE patchbot_items SET state = 'pending', result_ref = NULL WHERE id IN ('1', '3')").run();
  await at.run("2026-11-06T22:30:00.000Z");
  assert.equal(messages(at.at).length, 4);
  assert.equal(at.at.database.prepare("SELECT state FROM patchbot_items WHERE id = '1'").get()?.["state"], "posted");
});

test("the summary goes out once after 6 pm Central, in the channel, with the role, the class pings and the thread link", async t => {
  const at = setup(t);
  await startNewsDay(at);
  const [thread] = at.at.threadIds();

  assert.equal(summaries(at.at).length, 0, "nothing before the day closes");
  await at.run(AFTER_SIX);
  const [summary, ...others] = summaries(at.at);

  assert.equal(others.length, 0);
  assert.equal(at.model.calls, 1);
  assert.ok(summary?.content?.startsWith(`<@&${NEWS_ROLE}>\n## Forever news · Fri Nov 6\n`));
  assert.match(summary?.content ?? "", new RegExp(`Everything from today: <#${thread}>`, "u"));
  assert.deepEqual(summary?.allowed_mentions.parse, []);
  assert.deepEqual(summary?.allowed_mentions.roles, [NEWS_ROLE, CLASS_ROLES.hunter, CLASS_ROLES.warlock, CLASS_ROLES.shaman]);
  assert.equal(summary?.components?.[0]?.components[0]?.label, "Get the daily news ping");
  assert.equal(summary?.components?.[0]?.components[0]?.custom_id, await newsButtonId(SECRET));

  await at.run(NEXT_SLOT);
  await at.run("2026-11-07T10:00:00.000Z");
  assert.equal(summaries(at.at).length, 1);
  assert.equal(at.model.calls, 1);
});

test("a summary that fails half way is posted again from the same text, and no message is posted twice", async t => {
  const big = { overview: "Busy day.", also: "", groups: [{ group: "Raids and dungeons", entries: Array.from({ length: 30 }, (_, index) => ({ text: `Raid detail ${index}: ${"loot for every raid size and every class. ".repeat(3)}`, points: [], source: 1 + (index % 20) })) }] };
  const at = setup(t, { model: { calls: 0, answer: () => ({ response: big }) } });
  await startNewsDay(at);
  at.guild.failSummary = 2;
  await assert.rejects(at.run(AFTER_SIX));
  assert.equal(summaries(at.at).length, 1);

  at.model.answer = () => ({ response: { ...big, overview: "A different day." } });
  await at.run(NEXT_SLOT);
  const sent = summaries(at.at);

  assert.ok(sent.length >= 3);
  assert.equal(at.model.calls, 1);
  assert.ok(sent.every((message, index) => message.content?.includes(`(${index + 1}/${sent.length})`) && message.content.includes("Forever news · Fri Nov 6")));
  assert.ok(sent.every(message => !message.content?.includes("A different day.")));
  assert.equal(new Set(sent.map(message => message.content)).size, sent.length);
  assert.equal(sent.filter(message => message.content?.includes(`<@&${NEWS_ROLE}>`)).length, 1);
});

test("when the model fails, answers badly or is not set, the day gets the headline list", async t => {
  const cases: readonly (readonly [string, Model | null])[] = [
    ["throws", { calls: 0, answer: () => new Error("model down") }],
    ["bad document", { calls: 0, answer: () => ({ response: "I cannot do that." }) }],
    ["wrong item", { calls: 0, answer: () => ({ response: { overview: "x", also: "", groups: [{ group: "Classes", entries: [{ text: "x", points: [], source: 99 }] }] } }) }],
    ["none", null],
  ];

  for (const [name, model] of cases) {
    const at = setup(t, { model });
    t.mock.method(console, "warn", () => {});
    await startNewsDay(at);
    await at.run(AFTER_SIX);

    if (model !== null) assert.equal(summaries(at.at).length, 0, name);
    await at.run("2026-11-07T00:30:00.000Z");
    const [summary] = summaries(at.at);
    assert.ok(summary?.content, name);

    assert.ok(summary.content.includes("headlines by source"), name);
    assert.ok(summary.content.includes("**Wowhead**") || summary.content.includes("**Icy Veins**"), name);
    assert.ok(summary.content.startsWith(`<@&${NEWS_ROLE}>\n## Forever news · Fri Nov 6`), name);
    assert.deepEqual(summary.allowed_mentions.roles, [NEWS_ROLE], name);
    t.mock.restoreAll();
  }
});

test("a day with no items gets no summary, and neither does a day with only history", async t => {
  const at = setup(t);
  await at.at.setFeed(feed());
  insertItem(at.at, { id: "icy-1", title: "Old", published_at: "2026-11-06T15:00:00Z" }, "skipped");
  await at.run(AFTER_SIX);
  assert.equal(messages(at.at).length, 0);
  assert.equal(at.model.calls, 0);
});

test("the role is found by its saved id, then by its exact name, and is never created", async t => {
  const warnings: string[] = [];
  const at = setup(t, { model: null, roles: [{ id: "900000000000000007", name: "Forever News (old)" }, { id: NEWS_ROLE, name: NEWS_ROLE_NAME }] });
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  await at.at.setFeed(feed());
  insertFixtureItems(at.at);
  at.at.database.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '900000000000000099', 'x')").run(NEWS_ROLE_SETTING);
  await at.run(NOON);
  await at.run(AFTER_SIX);

  assert.ok(summaries(at.at)[0]?.content?.startsWith(`<@&${NEWS_ROLE}>`));
  assert.equal(at.at.database.prepare("SELECT value FROM settings WHERE key = ?").get(NEWS_ROLE_SETTING)?.["value"], NEWS_ROLE);
  assert.equal(at.guild.calls.some(call => call.startsWith("POST /guilds") || call.startsWith("PATCH /guilds")), false, "no role is created or changed");
  assert.equal(warnings.some(line => line.includes("forever_news_role")), false);
});

test("a saved id that still exists wins over another role with the name", async t => {
  const at = setup(t, { model: null, roles: [{ id: "900000000000000007", name: "Kept" }, { id: NEWS_ROLE, name: NEWS_ROLE_NAME }] });
  await at.at.setFeed(feed());
  insertFixtureItems(at.at);
  at.at.database.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '900000000000000007', 'x')").run(NEWS_ROLE_SETTING);
  await at.run(NOON);
  await at.run(AFTER_SIX);

  assert.ok(summaries(at.at)[0]?.content?.startsWith("<@&900000000000000007>"));
});

test("with no Forever News role the summary has no role mention and no button, and one warning is logged", async t => {
  const warnings: string[] = [];
  const at = setup(t, { roles: [{ id: "900000000000000007", name: "Other" }] });
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  await startNewsDay(at);
  await at.run(AFTER_SIX);
  const [summary] = summaries(at.at);
  assert.ok(summary?.content);

  assert.ok(summary.content.startsWith("## Forever news · Fri Nov 6"));
  assert.equal(summary.components, undefined);
  assert.deepEqual(summary.allowed_mentions.roles, [CLASS_ROLES.hunter, CLASS_ROLES.warlock, CLASS_ROLES.shaman]);
  assert.equal(warnings.filter(line => line.includes('"forever_news_role"')).length, 1);
  assert.equal(at.guild.calls.some(call => call.startsWith("POST /guilds")), false, "the bot does not create the role");
});

function click(customId: string, actor = "700000000000000321"): CommandComponentInput {
  return { id: "1", type: 3, actorId: actor, token: "t", channelId: PATCHBOT_CHANNEL, customId, values: new Map(), selectedValues: [], messageId: null };
}

test("the news button gives the role, then takes it away, with a private reply", async t => {
  const at = setup(t);
  const context = { now: AFTER_SIX, transport: withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()), env: { DB: at.env.DB, DISCORD_BOT_TOKEN: "x", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET } };
  const id = await newsButtonId(SECRET);
  const reply = async (response: Response | null) => decodeEphemeralReply(await response?.json()).data.content;

  assert.match(await reply(await runPrepared(context.env, prepareNewsComponent(click(id), context))), /You're in/u);
  assert.deepEqual([...at.guild.members.get("700000000000000321") ?? []], [NEWS_ROLE]);
  assert.match(await reply(await runPrepared(context.env, prepareNewsComponent(click(id), context))), /No more daily news pings/u);
  assert.deepEqual([...at.guild.members.get("700000000000000321") ?? []], []);
  assert.deepEqual(at.guild.calls.filter(call => call.includes("/roles/")), [`PUT /guilds/${GUILD}/members/700000000000000321/roles/${NEWS_ROLE}`, `DELETE /guilds/${GUILD}/members/700000000000000321/roles/${NEWS_ROLE}`]);
});

test("the news button refuses a forged id and says so when the role does not exist", async t => {
  const at = setup(t, { roles: [] });
  const context = { now: AFTER_SIX, transport: withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()), env: { DB: at.env.DB, DISCORD_BOT_TOKEN: "x", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET } };
  const id = await newsButtonId(SECRET);

  assert.equal(await runPrepared(context.env, prepareNewsComponent(click(`${id.slice(0, -2)}xx`), context)), null);
  assert.equal(await runPrepared(context.env, prepareNewsComponent(click(await newsButtonId("another-secret-at-least-32-characters")), context)), null);
  const response = await runPrepared(context.env, prepareNewsComponent(click(id), context));

  assert.match(decodeDataContent(await response?.json()).data.content, /isn't set up yet/u);
  assert.equal(at.guild.calls.some(call => call.includes("/roles/")), false);
});

test("the Pi agent writes the summary first, and the Workers AI model takes over when Pi fails", async t => {
  const answer = JSON.stringify(cannedSummary(summaryItems()));
  const starts: string[] = [];

  const pi = (fail: boolean): PiBotService => ({
    startBot: async input => {
      starts.push(input.requestId);

      if (fail) throw new Error("Pi is down");

      return { status: "accepted" };
    },
    pollBot: async () => ({ status: "done", text: answer }),
    completeBotTool: async () => ({ status: "accepted" }),
    abortBot: async () => true,
  });

  const first = setup(t, { pi: pi(false) });
  await startNewsDay(first);
  await first.run(AFTER_SIX);

  assert.equal(starts.length, 1, "Pi wrote the summary");
  assert.equal(first.model.calls, 0, "the fallback model was not used");
  assert.ok(summaries(first.at)[0]?.content?.includes("## Forever news · Fri Nov 6"));
  assert.ok(!summaries(first.at)[0]?.content?.includes("headlines by source"));

  const second = setup(t, { pi: pi(true) });
  t.mock.method(console, "warn", () => {});
  await startNewsDay(second);
  await second.run(AFTER_SIX);

  assert.equal(second.model.calls, 1, "the Workers AI model wrote it after Pi failed");
  assert.ok(!summaries(second.at)[0]?.content?.includes("headlines by source"));
});

test("a Pi summary that passes its deadline is interrupted and keeps no work running", async t => {
  let polls = 0;

  const pi: PiBotService = {
    startBot: async () => ({ status: "accepted" }),
    pollBot: async () => {
      polls += 1;

      return { status: "running", calls: [] };
    },
    completeBotTool: async () => ({ status: "accepted" }),
    abortBot: async () => true,
  };

  const at = setup(t);
  const env = { ...at.env, PI_AGENT: pi };
  t.mock.method(console, "warn", () => {});

  const program = askModel(env, summaryItems(), { day: "2026-11-06", start: "2026-11-06T08:00:00.000Z", end: "2026-11-07T08:00:00.000Z" }, [], NOON, 150).pipe(
    Effect.flatMap(() => Effect.sync(() => polls)),
    Effect.flatMap(atReturn => Effect.sleep("1200 millis").pipe(Effect.andThen(Effect.sync(() => ({ atReturn, later: polls }))))),
  );

  const seen = await run(env, program);

  assert.ok(seen.atReturn > 0, "Pi was polled before the deadline");
  assert.equal(seen.later, seen.atReturn, "no poll runs after the deadline");
});

test("the summary is written at 5:50 pm, even in a feed slot that already ran, and posts at 6 pm", async t => {
  const at = setup(t);
  await startNewsDay(at);
  await at.run("2026-11-06T23:30:00.000Z");
  assert.equal(at.model.calls, 0, "the day is still open at 5:30 pm");

  await at.run("2026-11-06T23:50:00.000Z");
  assert.equal(at.model.calls, 1);
  assert.equal(summaries(at.at).length, 0, "nothing posts before 6 pm");

  await at.run("2026-11-06T23:55:00.000Z");
  assert.equal(at.model.calls, 1);
  assert.equal(summaries(at.at).length, 0);

  await at.run(AFTER_SIX);
  assert.equal(summaries(at.at).length, 1);
  assert.equal(at.model.calls, 1);
  await at.run(NEXT_SLOT);
  assert.equal(summaries(at.at).length, 1);
});

test("a failed early write is retried before posting", async t => {
  const at = setup(t, { model: { calls: 0, answer: () => ({ response: "invalid" }) } });
  t.mock.method(console, "warn", () => {});
  await startNewsDay(at);
  await at.run("2026-11-06T23:50:00.000Z");
  assert.equal(at.at.database.prepare("SELECT summary_parts FROM forever_news_days WHERE day = '2026-11-06'").get()?.["summary_parts"], null);
  assert.equal(await run(at.at.env.DB, newsSummaryDue("2026-11-06T23:55:00.000Z")), true);
  at.model.answer = () => ({ response: cannedSummary(summaryItems()) });
  await at.run("2026-11-06T23:55:00.000Z");
  await at.run(AFTER_SIX);
  assert.equal(at.model.calls, 2);
  assert.equal(summaries(at.at).length, 1);
  assert.ok(!summaries(at.at)[0]?.content?.includes("headlines by source"));
});

test("a write-up that is ready after 6 pm still posts instead of the headline list", async t => {
  const at = setup(t, { model: { calls: 0, answer: () => ({ response: "invalid" }) } });
  t.mock.method(console, "warn", () => {});
  await startNewsDay(at);
  await at.run("2026-11-06T23:50:00.000Z");
  await at.run("2026-11-06T23:55:00.000Z");
  await at.run(AFTER_SIX);
  assert.equal(summaries(at.at).length, 0, "nothing posts while the model can still retry");
  assert.equal(await run(at.at.env.DB, newsSummaryDue(NEXT_SLOT)), true);
  at.model.answer = () => ({ response: cannedSummary(summaryItems()) });
  await at.run(NEXT_SLOT);
  assert.equal(summaries(at.at).length, 1);
  assert.ok(!summaries(at.at)[0]?.content?.includes("headlines by source"));
});

test("continued model failure posts the fallback at 6:30 pm", async t => {
  const at = setup(t, { model: { calls: 0, answer: () => ({ response: "invalid" }) } });
  t.mock.method(console, "warn", () => {});
  await startNewsDay(at);
  await at.run("2026-11-06T23:50:00.000Z");
  await at.run("2026-11-06T23:55:00.000Z");
  await at.run(AFTER_SIX);
  await at.run("2026-11-07T00:25:00.000Z");
  assert.equal(summaries(at.at).length, 0);
  await at.run("2026-11-07T00:30:00.000Z");
  assert.equal(at.model.calls, 5);
  assert.ok(summaries(at.at)[0]?.content?.includes("headlines by source"));
  await at.run("2026-11-07T00:35:00.000Z");
  assert.equal(at.model.calls, 5);
});

test("an item first seen at the 5:50 pm tick stays in its own day, and the summary of that run includes it", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  insertItem(at.at, { id: "1", title: "Morning news", published_at: "2026-11-06T15:00:00Z" });
  await at.run(NOON);
  await at.at.setFeed(feed(feedItem(7777, "Forever", "Fri, 06 Nov 2026 23:40:00 +0000", "Late afternoon news")));
  await at.run("2026-11-06T23:50:00.000Z");

  assert.equal(at.at.database.prepare("SELECT state FROM patchbot_items WHERE id = '7777'").get()?.["state"], "posted");
  const own = String(at.at.database.prepare("SELECT thread_id FROM forever_news_days WHERE day = '2026-11-06'").get()?.["thread_id"]);

  assert.deepEqual(messages(at.at).filter(message => message.embeds?.[0]?.title === "Late afternoon news").map(message => message.channel), [own], "the late item went into the thread of its own day");
  await at.run(AFTER_SIX);
  const saved = String(at.at.database.prepare("SELECT summary_parts FROM forever_news_days WHERE day = '2026-11-06'").get()?.["summary_parts"]);

  assert.match(saved, /Late afternoon news/u, "the item was saved and posted before the summary was written");
  assert.match(saved, /Morning news/u);
  assert.ok(summaries(at.at).length > 0);
});

test("on the first deploy, days that were posted before the threads existed get no summary", async t => {
  const at = setup(t);
  await at.at.setFeed(feed());
  insertItem(at.at, { id: "1", title: "Old news", published_at: "2026-11-05T15:00:00Z" }, "posted");
  insertItem(at.at, { id: "2", title: "Newer old news", published_at: "2026-11-06T15:00:00Z" }, "posted");

  assert.equal(await run(at.at.env.DB, newsSummaryDue("2026-11-06T23:50:00.000Z")), false);
  await at.run("2026-11-06T23:50:00.000Z");
  await at.run(AFTER_SIX);
  assert.equal(summaries(at.at).length, 0);
  assert.equal(at.model.calls, 0);
});

test("a tracked day with no items is marked done, so the 5:50 pm polls stop", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  at.at.database.prepare("INSERT INTO forever_news_days (day, thread_id, thread_name, created_at) VALUES ('2026-11-06', '930000000000000001', 'x', ?)").run(NOON);

  assert.equal(await run(at.at.env.DB, newsSummaryDue("2026-11-06T23:50:00.000Z")), true);
  await at.run("2026-11-06T23:50:00.000Z");
  assert.notEqual(at.at.database.prepare("SELECT summary_done_at FROM forever_news_days WHERE day = '2026-11-06'").get()?.["summary_done_at"], null);
  assert.equal(await run(at.at.env.DB, newsSummaryDue("2026-11-06T23:55:00.000Z")), false);
  assert.equal(summaries(at.at).length, 0);
});

test("a day whose thread was deleted (404), locked (403) or archived (400) gets a new thread once, and the queue goes on", async t => {
  for (const status of [404, 403, 400]) {
    const at = setup(t, { model: null });
    await at.at.setFeed(feed());
    insertItem(at.at, { id: "1", title: "First news", published_at: "2026-11-06T15:00:00Z" });
    await at.run(NOON);
    const [first] = at.at.threadIds();

    at.guild.active.push({ id: first ?? "", name: "Forever news · Fri Nov 6", parent_id: PATCHBOT_CHANNEL });
    at.guild.dead.set(first ?? "", status);
    insertItem(at.at, { id: "2", title: "Second news", published_at: "2026-11-06T16:00:00Z" });
    await at.run("2026-11-06T22:30:00.000Z");

    const [, second] = at.at.threadIds();

    assert.equal(at.at.threads().length, 2, String(status));
    assert.notEqual(second, undefined);
    assert.notEqual(second, first);
    assert.equal(at.at.database.prepare("SELECT thread_id FROM forever_news_days WHERE day = '2026-11-06'").get()?.["thread_id"], second, String(status));
    assert.equal(at.at.database.prepare("SELECT state FROM patchbot_items WHERE id = '2'").get()?.["state"], "posted", String(status));
    assert.deepEqual(messages(at.at).filter(message => message.channel === second).map(message => message.embeds?.[0]?.title), ["Second news"], String(status));
  }
});

test("when the day thread cannot open, urgent news still posts in the channel", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  at.guild.threadsRefused = true;
  insertItem(at.at, { id: "1", title: "Servers down for emergency maintenance", published_at: "2026-11-06T15:00:00Z" });
  await at.run(NOON);

  assert.equal(at.at.database.prepare("SELECT state FROM patchbot_items WHERE id = '1'").get()?.["state"], "posted");
  assert.deepEqual(messages(at.at).filter(message => message.channel === PATCHBOT_CHANNEL).map(message => message.embeds?.[0]?.title), ["Servers down for emergency maintenance"]);
});

test("the summary waits for news of its day that is still in the queue, so a long queue is not left out", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());

  for (let index = 1; index <= 25; index++) insertItem(at.at, { id: String(index), title: `News ${index}`, published_at: `2026-11-06T${String(10 + Math.floor(index / 4)).padStart(2, "0")}:${String(index % 4 * 10).padStart(2, "0")}:00Z` });

  const parts = () => at.at.database.prepare("SELECT summary_parts FROM forever_news_days WHERE day = '2026-11-06'").get()?.["summary_parts"];

  await at.run("2026-11-06T23:50:00.000Z");
  assert.equal(parts(), null, "the summary waits while 5 items are pending");
  assert.equal(await run(at.at.env.DB, newsSummaryDue("2026-11-06T23:55:00.000Z")), true);

  await at.run("2026-11-06T23:55:00.000Z");
  assert.equal(at.at.database.prepare("SELECT COUNT(*) AS n FROM patchbot_items WHERE state = 'pending'").get()?.["n"], 0);
  await at.run(AFTER_SIX);
  assert.match(String(parts()), /News 25/u);
});

test("a quiet poll opens the thread of the current news day once, and the next day opens at 5:50 pm", async t => {
  const at = setup(t, { model: null });
  await at.at.setFeed(feed());
  await at.run(NOON);
  await at.run("2026-11-06T22:30:00.000Z");

  assert.equal(at.at.threads().length, 1);
  assert.notEqual(at.at.database.prepare("SELECT thread_id FROM forever_news_days WHERE day = '2026-11-06'").get()?.["thread_id"], null);
  assert.equal(messages(at.at).length, 0, "an empty thread posts no message");

  await at.run("2026-11-06T23:50:00.000Z");
  assert.equal(at.at.threads().length, 2);
  assert.notEqual(at.at.database.prepare("SELECT thread_id FROM forever_news_days WHERE day = '2026-11-07'").get()?.["thread_id"], null);
});
