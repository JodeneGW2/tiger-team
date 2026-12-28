import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DiscordHttpError } from "@tiger/core/discord";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { publishSurveyResults, SurveyForumPendingError, syncBountyForum, type SurveyForumEnv } from "../src/survey-forum.ts";
import { run, type WithDb } from "./run-effect.ts";

const NOW = "2026-12-12T18:00:00.000Z";

const LATER = "2026-12-12T18:05:00.000Z";

const GUILD = "700000000000000001";

const FORUM = "300000000000000012";

const OFFICER_ROLE = "200000000000000002";

const BOT = "100000000000000001";

const ALPHA = "300000000000000002";

const BRAVO = "300000000000000003";

const CHARLIE = "300000000000000004";

const TANK = "300000000000000005";

const HIDDEN_MARKER = / \u2060[\u200B\u200C]+$/u;

const bodySchema = Schema.Struct({
  content: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))), allowed_mentions: Schema.optional(Schema.Struct({ parse: Schema.Array(Schema.Never).check(Schema.isMaxLength(0)) })), flags: Schema.optional(Schema.Literal(4_096)),
  name: Schema.optional(Schema.String), message: Schema.optional(Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.Never).check(Schema.isMaxLength(0)) }), flags: Schema.Literal(4_096) })),
  archived: Schema.optional(Schema.Boolean), auto_archive_duration: Schema.optional(Schema.Finite),
});

const decodeBody = Schema.decodeUnknownSync(bodySchema);

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeThreadStateRow = Schema.decodeUnknownSync(Schema.Struct({ create_started: Schema.Finite, thread_id: Schema.NullOr(Schema.String) }));

const decodePageMessage = Schema.decodeUnknownSync(Schema.Struct({ message_id: Schema.NullOr(Schema.String) }));

const decodeAttemptRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ job_key: Schema.String, channel_id: Schema.String })));

const decodeCreateStartedRow = Schema.decodeUnknownSync(Schema.Struct({ create_started: Schema.Finite }));

interface Thread {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  archived: boolean;
  locked: boolean;
}

interface Message {
  readonly id: string;
  readonly author: { readonly id: string };
  content: string;
}

class Discord {
  overwrites = [{ id: GUILD, type: 0, allow: "0", deny: "1024" }, { id: OFFICER_ROLE, type: 0, allow: "1024", deny: "0" }, { id: BOT, type: 1, allow: "1024", deny: "0" }];
  forumGuild = GUILD;
  forumType = 15;
  forumFlags = 0;
  readonly threads = new Map<string, Thread>();
  readonly messages = new Map<string, Map<string, Message>>();
  readonly writes: { readonly path: string; readonly method: string; readonly body: typeof bodySchema.Type }[] = [];
  requests = 0;
  loseThreadReply = false;
  loseMessageReply = false;
  threadReplyStatus: { readonly status: number; readonly created: boolean } | null = null;
  messageReplyStatus: { readonly status: number; readonly created: boolean } | null = null;
  rateLimitAfterMessages: number | null = null;
  onWrite: (() => Promise<void>) | null = null;
  private serial = 800000000000000000n;

  private nextId(): string {
    this.serial += 1n;

    return String(this.serial);
  }

  private threadBody(thread: Thread) {
    return { id: thread.id, guild_id: GUILD, parent_id: FORUM, owner_id: thread.owner, name: thread.name, type: 11, thread_metadata: { archived: thread.archived, locked: thread.locked, archive_timestamp: NOW } };
  }

  messagesOf(threadId: string): Message[] {
    return [...this.messages.get(threadId)?.values() ?? []].sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));
  }

  pagesOf(threadId: string): string[] {
    return this.messagesOf(threadId).map(message => message.content.replace(HIDDEN_MARKER, ""));
  }

  threadNamed(prefix: string): Thread {
    const found = [...this.threads.values()].filter(thread => thread.name.startsWith(prefix));
    const [thread] = found;

    assert.ok(thread !== undefined && found.length === 1, `one thread starts with ${prefix}`);

    return thread;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    this.requests += 1;

    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    const reply = <Body>(body: Body, status = 200): Response => Response.json(body, { status });

    if (method !== "GET") {
      this.writes.push({ path, method, body: decodeBody(JSON.parse(decodeString(init?.body))) });

      const hook = this.onWrite;

      this.onWrite = null;
      await hook?.();
    }

    if (path === "/users/@me") return reply({ id: BOT });

    if (path === `/channels/${FORUM}`) return reply({ id: FORUM, guild_id: this.forumGuild, type: this.forumType, flags: this.forumFlags, permission_overwrites: this.overwrites });

    if (path === `/guilds/${GUILD}/threads/active`) return reply({ threads: [...this.threads.values()].flatMap(thread => thread.archived ? [] : [this.threadBody(thread)]) });

    if (path === `/channels/${FORUM}/threads/archived/public`) return reply({ threads: [...this.threads.values()].flatMap(thread => thread.archived ? [this.threadBody(thread)] : []), has_more: false });

    if (path === `/channels/${FORUM}/threads` && method === "POST") {
      if (this.threadReplyStatus !== null && !this.threadReplyStatus.created) {
        const { status } = this.threadReplyStatus;

        this.threadReplyStatus = null;

        return reply({}, status);
      }

      const body = decodeBody(JSON.parse(decodeString(init?.body)));
      const thread: Thread = { id: this.nextId(), name: decodeString(body.name), owner: BOT, archived: false, locked: false };

      this.threads.set(thread.id, thread);
      this.messages.set(thread.id, new Map([[thread.id, { id: thread.id, author: { id: BOT }, content: decodeString(body.message?.content) }]]));

      if (this.threadReplyStatus !== null) {
        const { status } = this.threadReplyStatus;

        this.threadReplyStatus = null;

        return reply({}, status);
      }

      if (this.loseThreadReply) {
        this.loseThreadReply = false;

        throw new Error("Lost accepted create reply");
      }

      return reply({ ...this.threadBody(thread), message: { id: thread.id } });
    }

    const threadMatch = /^\/channels\/(\d+)(\/messages(?:\/(\d+))?)?$/u.exec(path);
    const thread = threadMatch?.[1] === undefined ? undefined : this.threads.get(threadMatch[1]);

    if (thread === undefined && threadMatch !== null && method === "GET") return reply({ code: 10003 }, 404);

    if (thread === undefined || threadMatch === null) throw new Error(`Unexpected Discord route: ${method} ${path}`);

    if (threadMatch[2] === undefined) {
      if (method === "PATCH") thread.archived = false;

      return reply(this.threadBody(thread));
    }

    const messages = this.messages.get(thread.id) ?? new Map<string, Message>();

    if (threadMatch[3] === undefined && method === "GET") {
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const ordered = this.messagesOf(thread.id);

      if (after !== null) {
        const filtered = ordered.filter(item => BigInt(item.id) > BigInt(after)).slice(0, limit);

        return reply(filtered.reverse());
      }

      return reply(ordered.slice(-limit).reverse());
    }

    if (threadMatch[3] === undefined && method === "POST") {
      if (this.rateLimitAfterMessages !== null && messages.size >= this.rateLimitAfterMessages) return reply({ retry_after: 2 }, 429);

      if (this.messageReplyStatus !== null && !this.messageReplyStatus.created) {
        const { status } = this.messageReplyStatus;

        this.messageReplyStatus = null;

        return reply({}, status);
      }

      const message: Message = { id: this.nextId(), author: { id: BOT }, content: decodeString(decodeBody(JSON.parse(decodeString(init?.body))).content) };

      messages.set(message.id, message);

      if (this.messageReplyStatus !== null) {
        const { status } = this.messageReplyStatus;

        this.messageReplyStatus = null;

        return reply({}, status);
      }

      if (this.loseMessageReply) {
        this.loseMessageReply = false;

        throw new Error("Lost accepted message reply");
      }

      return reply(message);
    }

    const existing = messages.get(threadMatch[3] ?? "");

    if (existing === undefined) return reply({ code: 10008 }, 404);

    if (method === "PATCH") existing.content = decodeString(decodeBody(JSON.parse(decodeString(init?.body))).content);

    return reply(existing);
  };
}

function fixture(extra: Partial<SurveyForumEnv> = {}) {
  const { database, d1 } = openMigratedDatabase();
  const discord = new Discord();
  const env: WithDb<SurveyForumEnv> = { DB: d1, DISCORD_BOT_TOKEN: "test-token", DISCORD_GUILD_ID: GUILD, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE, raider: ALPHA }), DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM, ...extra };
  const member = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'trial', '[]', '2026-12-01T00:00:00Z', ?)");

  member.run(ALPHA, "Alpha", null);
  member.run(BRAVO, "Bravo", null);
  member.run(CHARLIE, "Charlie", null);
  member.run(TANK, "Tankone", null);

  const publish = (id = "2026-12", pages: readonly string[] = ["Totals page one"], title = "Monthly survey December", now = NOW) => run(env, publishSurveyResults(env, withDiscordGlobalLimit(discord.fetch, createDiscordGlobalLimit()), now, id, title, pages));
  const need = (memberId: string, label: string, slot = 1) => database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, ?, ?, ?, ?)").run(memberId, slot, label.toLowerCase(), label, NOW);
  const character = (memberId: string, name: string) => database.prepare("INSERT INTO bounty_profiles (member_id, character, updated_at) VALUES (?, ?, ?)").run(memberId, name, NOW);

  return { database, env, discord, publish, need, character };
}

type Fixture = ReturnType<typeof fixture>;

function attemptsOf(f: Fixture): readonly { readonly job_key: string; readonly channel_id: string }[] {
  return decodeAttemptRows(f.database.prepare("SELECT job_key, channel_id FROM post_once_attempts ORDER BY job_key").all());
}

function assertOnlyOwnThreads(f: Fixture): void {
  for (const write of f.discord.writes) {
    assert.ok(write.path === `/channels/${FORUM}/threads` || [...f.discord.threads.keys()].some(id => write.path === `/channels/${id}` || write.path.startsWith(`/channels/${id}/messages`)), `unrelated write ${write.method} ${write.path}`);
  }
}

test("with no forum set nothing is sent and nothing is stored", async () => {
  const f = fixture({ DISCORD_SURVEY_RESULTS_FORUM_ID: undefined });

  assert.equal(await f.publish(), false);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));
  assert.equal(f.discord.requests, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_forum_threads").get()?.["n"], 0);
});

test("a survey makes one silent thread with every page, and a repeat sends nothing", async () => {
  const f = fixture();

  assert.equal(await f.publish("2026-12", ["Page one totals", "Page two totals"]), true);

  const thread = f.discord.threadNamed("Monthly survey December");

  assert.match(thread.name, /survey:2026-12$/u);
  assert.deepEqual(f.discord.pagesOf(thread.id), ["Page one totals", "Page two totals"]);
  assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
  assert.deepEqual(f.discord.writes[0]?.body.message?.allowed_mentions, { parse: [] });
  assert.equal(f.discord.writes[0]?.body.message?.flags, 4_096);
  assert.ok(f.discord.writes.every(write => write.body.allowed_mentions === undefined || write.body.allowed_mentions.parse.length === 0));

  const before = f.discord.requests;

  assert.equal(await f.publish("2026-12", ["Page one totals", "Page two totals"]), true);
  assert.equal(f.discord.requests, before, "same pages cost no Discord call");
  assertOnlyOwnThreads(f);
});

test("each survey gets its own thread, and a changed result is edited in place", async () => {
  const f = fixture();

  await f.publish("2026-11", ["November totals"], "Monthly survey November");
  await f.publish("2026-12", ["December totals", "December detail"]);
  assert.equal(f.discord.threads.size, 2);

  await f.publish("2026-12", ["December totals corrected"]);

  const december = f.discord.threadNamed("Monthly survey December");

  assert.deepEqual(f.discord.pagesOf(december.id), ["December totals corrected", "This page is no longer used."]);
  assert.equal(f.discord.threads.size, 2);
  assertOnlyOwnThreads(f);
});

test("nothing is written to a forum that is not private, in another guild, or not a forum", async () => {
  const cases: readonly [string, (discord: Discord) => void][] = [
    ["everyone can see it", discord => { discord.overwrites = [{ id: OFFICER_ROLE, type: 0, allow: "1024", deny: "0" }]; }],
    ["everyone is allowed", discord => { discord.overwrites = [{ id: GUILD, type: 0, allow: "1024", deny: "1024" }]; }],
    ["a person other than the bot is shown it", discord => { discord.overwrites = [...discord.overwrites, { id: ALPHA, type: 1, allow: "1024", deny: "0" }]; }],
    ["a raider role has access", discord => { discord.overwrites.push({ id: ALPHA, type: 0, allow: "1024", deny: "0" }); }],
    ["another guild", discord => { discord.forumGuild = "999999999999999999"; }],
    ["a text channel", discord => { discord.forumType = 0; }],
    ["a tag is required", discord => { discord.forumFlags = 16; }],
  ];

  for (const [label, change] of cases) {
    const f = fixture();

    change(f.discord);
    await assert.rejects(f.publish(), /survey results forum/u, label);
    assert.equal(f.discord.writes.length, 0, label);
  }
});

test("a forum that was moved cannot take an existing post", async () => {
  const f = fixture();

  await f.publish();
  f.database.prepare("UPDATE survey_forum_threads SET forum_id = '300000000000000099'").run();
  await assert.rejects(f.publish("2026-12", ["Changed totals"]), /cannot move/u);
});

test("a refused create in an old forum lets the post start in the new forum", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  f.discord.threadReplyStatus = { status: 400, created: false };
  await assert.rejects(f.publish("2026-12", ["One"]), error => error instanceof DiscordHttpError && error.status === 400);
  f.database.prepare("UPDATE survey_forum_threads SET forum_id = '300000000000000099'").run();

  assert.equal(await f.publish("2026-12", ["One"]), true);
  assert.equal(f.discord.threads.size, 1);
});

test("a lost create reply finds the thread again instead of making a second one", async () => {
  const f = fixture();

  f.discord.loseThreadReply = true;
  await assert.rejects(f.publish("2026-12", ["One", "Two"]), /Lost accepted create reply/u);
  assert.equal(f.discord.threads.size, 1);

  assert.equal(await f.publish("2026-12", ["One", "Two"]), true);
  assert.equal(f.discord.threads.size, 1, "no duplicate thread");
  assert.deepEqual(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id), ["One", "Two"]);
});

test("an archived thread is opened again before it is edited", async () => {
  const f = fixture();

  await f.publish();
  f.discord.threadNamed("Monthly survey December").archived = true;
  await f.publish("2026-12", ["New totals"]);

  const thread = f.discord.threadNamed("Monthly survey December");

  assert.equal(thread.archived, false);
  assert.deepEqual(f.discord.pagesOf(thread.id), ["New totals"]);
});

test("a thread that someone else locked is left alone", async () => {
  const f = fixture();

  await f.publish();
  f.discord.threadNamed("Monthly survey December").locked = true;

  const writes = f.discord.writes.length;

  await assert.rejects(f.publish("2026-12", ["New totals"]), /changed or locked/u);
  assert.equal(f.discord.writes.length, writes);
});

test("a lost page reply finds the page again instead of posting it twice", async () => {
  const f = fixture();

  f.discord.loseMessageReply = true;
  await assert.rejects(f.publish("2026-12", ["One", "Two", "Three"]), /Lost accepted message reply/u);

  const threadId = f.discord.threadNamed("Monthly survey December").id;

  assert.deepEqual(attemptsOf(f), [{ job_key: "survey-forum:survey:2026-12:1", channel_id: threadId }]);
  assert.equal(await f.publish("2026-12", ["One", "Two", "Three"]), true);
  assert.deepEqual(f.discord.pagesOf(threadId), ["One", "Two", "Three"]);
  assert.deepEqual(attemptsOf(f), []);
});

test("an attempt with no message in the thread is cleared and the page is posted once on the next run", async () => {
  const f = fixture();

  f.discord.loseMessageReply = true;
  await assert.rejects(f.publish("2026-12", ["One", "Two"]), /Lost accepted message reply/u);

  const threadId = f.discord.threadNamed("Monthly survey December").id;

  const messages = f.discord.messages.get(threadId) ?? new Map<string, Message>();

  for (const id of [...messages.keys()].filter(key => key !== threadId)) messages.delete(id);
  await assert.rejects(f.publish("2026-12", ["One", "Two"]), /No matching bot-authored message/u);
  assert.deepEqual(attemptsOf(f), []);
  assert.equal(await f.publish("2026-12", ["One", "Two"]), true);
  assert.deepEqual(f.discord.pagesOf(threadId), ["One", "Two"]);
});

test("a repeat after a refused page posts that page once", async () => {
  const f = fixture();

  f.discord.rateLimitAfterMessages = 2;
  await assert.rejects(f.publish("2026-12", ["One", "Two", "Three"]), SurveyForumPendingError);
  f.discord.rateLimitAfterMessages = null;
  assert.equal(await f.publish("2026-12", ["One", "Two", "Three"]), true);
  assert.deepEqual(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id), ["One", "Two", "Three"]);
});

test("two runs at once make one thread and write each page once", async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.publish("2026-12", ["One", "Two"]), f.publish("2026-12", ["One", "Two"])]);

  const refused = results.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []);

  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(refused.length, 1);
  assert.match(refused.join(), /not finished/u);
  assert.equal(f.discord.threads.size, 1);
  assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);

  assert.equal(await f.publish("2026-12", ["One", "Two"]), true);
  assert.equal(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id).length, 2);
});

test("a run that lost its lease stops before its next write", async () => {
  const f = fixture();

  f.discord.onWrite = async () => {
    f.database.prepare("UPDATE survey_forum_threads SET claim_token = 'taken over'").run();
  };

  await assert.rejects(f.publish("2026-12", ["One", "Two"]), /lease was lost/u);
  assert.equal(f.discord.writes.length, 1);
});

test("a long survey of 61 pages is posted over several runs without a gap or a repeat", async () => {
  const f = fixture();
  const pages = Array.from({ length: 61 }, (_, index) => `Answers ${index}`.padEnd(1_850, "x"));
  let runs = 0;

  for (let done = false; !done;) {
    runs += 1;
    assert.ok(runs < 10, "progress every run");

    try {
      done = await f.publish("2026-12", pages);
    } catch (error) {
      assert.ok(error instanceof SurveyForumPendingError);
    }

    const posted = f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id);

    assert.deepEqual(posted, pages.slice(0, posted.length), "pages are in order");
  }

  assert.ok(runs > 1);
  assert.equal(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id).length, 61);
  assert.equal(f.discord.threads.size, 1);
});

test("a survey of 205 pages publishes completely across runs with lost receipt and 429 recovery and zero replay writes", async () => {
  const f = fixture();
  const pages = Array.from({ length: 205 }, (_, index) => `Page ${index + 1} content`);
  let runs = 0;
  let triggeredLostReceipt = false;
  let triggeredRateLimit = false;

  for (let done = false; !done;) {
    runs += 1;
    assert.ok(runs < 25, "progress every run");

    const existing = [...f.discord.threads.values()][0];
    const postedCount = existing === undefined ? 0 : f.discord.pagesOf(existing.id).length;

    if (!triggeredRateLimit && postedCount >= 196) {
      triggeredRateLimit = true;
      f.discord.rateLimitAfterMessages = 200;
    } else if (triggeredRateLimit && !triggeredLostReceipt && postedCount >= 200) {
      triggeredLostReceipt = true;
      f.discord.rateLimitAfterMessages = null;
      f.discord.loseMessageReply = true;
    }

    try {
      done = await f.publish("2026-12", pages);
    } catch (error) {
      if (!(error instanceof SurveyForumPendingError) && !(error instanceof Error && /Lost accepted message reply/iu.test(error.message))) throw error;
    }
  }

  assert.equal(triggeredLostReceipt, true);
  assert.equal(triggeredRateLimit, true);
  assert.equal(f.discord.threads.size, 1);
  const thread = f.discord.threadNamed("Monthly survey December");
  assert.deepEqual(f.discord.pagesOf(thread.id), pages);

  const writesBeforeReplay = f.discord.writes.length;
  assert.equal(await f.publish("2026-12", pages), true);
  assert.equal(f.discord.writes.length, writesBeforeReplay);
});

test("pages that are empty, too long, or a bad id are refused before any request", async () => {
  const f = fixture();

  await assert.rejects(f.publish("2026-12", []));
  await assert.rejects(f.publish("2026-12", [" "]));
  await assert.rejects(f.publish("2026-12", ["x".repeat(1_851)]));
  await assert.rejects(f.publish("../bad id", ["x"]));
  assert.equal(f.discord.requests, 0);
});

test("a title cannot ping or break the thread name", async () => {
  const f = fixture();

  await f.publish("2026-12", ["Totals"], "@everyone <@123> **December** ".repeat(8));

  const [thread] = [...f.discord.threads.values()];

  assert.ok(thread !== undefined && thread.name.length <= 100 && !thread.name.includes("@") && thread.name.endsWith("survey:2026-12"));
});

test("the Bounty Board makes no post until there is a goal", async () => {
  const f = fixture();

  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));
  assert.equal(f.discord.requests, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_forum_pages").get()?.["n"], 0);
});

test("the Bounty Board thread shows named recruits, waiting goals, matched groups and volunteers, and stays one post", async () => {
  const f = fixture();

  f.character(ALPHA, "Alphahunter");
  f.need(ALPHA, "BRD — Hand of Justice");
  f.need(BRAVO, "Key to the city");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));

  const thread = f.discord.threadNamed("Bounty Board");
  const first = f.discord.pagesOf(thread.id).join("\n");

  assert.match(first, /2 goals waiting · 0 runs matched/u);
  assert.match(first, /BRD — Hand of Justice: Alphahunter/u);
  assert.match(first, /Key to the city: Bravo/u);
  assert.ok(!first.includes(ALPHA), "no member ids");

  f.database.prepare("INSERT INTO bounty_runs (id, need_key, label, channel_id, created_at, updated_at) VALUES ('run000000001', 'key to the city', 'Stratholme — Key to the City', '820000000000000005', ?, ?)").run(NOW, NOW);
  f.need(CHARLIE, "Key to the city");
  f.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run000000001', ?, 'recruit', 'key to the city', ?), ('run000000001', ?, 'recruit', 'key to the city', ?)").run(BRAVO, NOW, CHARLIE, NOW);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));

  const second = f.discord.pagesOf(thread.id).join("\n");

  assert.match(second, /1 goal waiting · 1 run matched/u);
  assert.match(second, /Volunteers: tank in 0 of 1, healer in 0 of 1/u);
  assert.match(second, /Stratholme — Key to the City: Bravo, Charlie · Tank: open · Healer: open/u);
  assert.doesNotMatch(second, /Key to the city: Bravo/u);

  f.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run000000001', ?, 'tank', 'key to the city', ?)").run(TANK, NOW);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.match(f.discord.pagesOf(thread.id).join("\n"), /tank in 1 of 1, healer in 0 of 1[\s\S]*Tank: Tankone · Healer: open/u);

  assert.equal(f.discord.threads.size, 1);
  assert.equal(f.discord.messagesOf(thread.id).length, 1);
  assert.ok(f.discord.writes.every(write => write.body.allowed_mentions === undefined || write.body.allowed_mentions.parse.length === 0));
  assertOnlyOwnThreads(f);
});

test("an unchanged board only checks the thread, and a member who left is dropped", async () => {
  const f = fixture();

  f.need(ALPHA, "Hand of Justice");
  f.need(BRAVO, "Hand of Justice");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));

  const before = f.discord.requests;

  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.requests, before + 1);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(LATER, BRAVO);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));

  const text = f.discord.pagesOf(f.discord.threadNamed("Bounty Board").id).join("\n");

  assert.match(text, /Alpha/u);
  assert.doesNotMatch(text, /Bravo/u);
});

test("a board that cleared shows no old names, then goes quiet", async () => {
  const f = fixture();

  f.character(ALPHA, "Alphahunter");
  f.need(ALPHA, "Hand of Justice");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));

  f.database.prepare("DELETE FROM bounty_needs").run();
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));

  const thread = f.discord.threadNamed("Bounty Board");

  assert.deepEqual(f.discord.pagesOf(thread.id), ["**Bounty Board**\nNobody is waiting for a match right now. New goals show up here."]);

  const before = f.discord.requests;

  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.requests, before + 1);

  f.need(BRAVO, "Key to the city");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.threads.size, 1, "the same thread comes back to life");
  assert.match(f.discord.pagesOf(thread.id).join("\n"), /Bravo/u);
});

test("a long board stops at its page limit and keeps names out of cancelled runs", async () => {
  const f = fixture();

  f.database.prepare("INSERT INTO bounty_runs (id, need_key, label, channel_id, created_at, updated_at) VALUES ('run000000002', 'old', 'Old goal', '820000000000000005', ?, ?)").run(NOW, NOW);
  f.need(CHARLIE, "old");
  f.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run000000002', ?, 'recruit', 'old', ?)").run(CHARLIE, NOW);
  f.database.prepare("UPDATE bounty_runs SET state = 'cancelled', closed_at = ? WHERE id = 'run000000002'").run(NOW);
  f.database.prepare("UPDATE bounty_run_members SET ended_at = ? WHERE run_id = 'run000000002'").run(NOW);
  f.database.prepare("DELETE FROM bounty_needs WHERE member_id = ?").run(CHARLIE);

  const insert = f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'trial', '[]', '2026-12-01T00:00:00Z')");
  const need = f.database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, 1, ?, ?, ?)");

  for (let index = 0; index < 150; index += 1) {
    const id = `4000000000000${String(index).padStart(5, "0")}`;

    insert.run(id, `Recruit${index}`);
    need.run(id, `goal ${index}`, `Goal number ${index} with a long label`.padEnd(60, "x"), NOW);
  }

  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));

  const pages = f.discord.pagesOf(f.discord.threadNamed("Bounty Board").id);

  assert.ok(pages.length <= 10 && pages.length > 1);
  assert.ok(pages.every(page => page.length <= 1_900));
  assert.doesNotMatch(pages.join("\n"), /Charlie|Old goal/u);
});

test("two ticks at once make one Bounty Board thread", async () => {
  const f = fixture();

  f.need(ALPHA, "Hand of Justice");
  await Promise.all([run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW)), run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW))]);
  assert.equal(f.discord.threads.size, 1);
  assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
});

test("the Bounty Board and a survey keep separate threads in the same forum", async () => {
  const f = fixture();

  f.need(ALPHA, "Hand of Justice");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));
  await f.publish();
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.threads.size, 2);
  assert.deepEqual(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id), ["Totals page one"]);
});

test("a lost Bounty Board create reply finds its thread, even when the board is empty", async () => {
  const f = fixture();

  f.need(ALPHA, "Hand of Justice");
  f.discord.loseThreadReply = true;
  await assert.rejects(run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW)), /Lost accepted create reply/u);
  f.database.prepare("DELETE FROM bounty_needs").run();
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.threads.size, 1);
  assert.doesNotMatch(f.discord.pagesOf(f.discord.threadNamed("Bounty Board").id).join("\n"), /Alpha/u);
});

test("a deleted board is restored once even if the goals did not change", async () => {
  const f = fixture();

  f.need(ALPHA, "Hand of Justice");
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), NOW));
  const original = f.discord.threadNamed("Bounty Board");

  f.discord.threads.delete(original.id);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  const replacement = f.discord.threadNamed("Bounty Board");

  assert.notEqual(replacement.id, original.id);
  assert.match(f.discord.pagesOf(replacement.id).join(" "), /Alpha/u);
  await run(f.env, syncBountyForum(f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), LATER));
  assert.equal(f.discord.writes.length, 2);
});

for (const status of [408, 429] as const) {
  test(`ambiguous create status ${status} keeps the thread marker and avoids duplicates on retry`, async t => {
    const threadFixture = fixture();

    t.after(() => threadFixture.database.close());
    threadFixture.discord.threadReplyStatus = { status, created: true };
    await assert.rejects(threadFixture.publish("2026-12", ["One"]), error => error instanceof DiscordHttpError && error.status === status);
    assert.deepEqual(
      decodeThreadStateRow(threadFixture.database.prepare("SELECT create_started, thread_id FROM survey_forum_threads WHERE key = 'survey:2026-12'").get()),
      { create_started: 1, thread_id: null },
      `thread create_started stays 1 on ${status}`,
    );
    assert.equal(await threadFixture.publish("2026-12", ["One"]), true);
    assert.equal(threadFixture.discord.threads.size, 1, `no duplicate thread after ${status}`);

    const pageFixture = fixture();

    t.after(() => pageFixture.database.close());
    pageFixture.discord.messageReplyStatus = { status, created: true };
    await assert.rejects(
      pageFixture.publish("2026-12", ["One", "Two"]),
      status === 429 ? SurveyForumPendingError : error => error instanceof DiscordHttpError && error.status === status,
    );
    assert.equal(decodePageMessage(pageFixture.database.prepare("SELECT message_id FROM survey_forum_pages WHERE key = 'survey:2026-12' AND page = 1").get() ?? { message_id: null }).message_id, null);
    assert.equal(attemptsOf(pageFixture).length, status === 429 ? 0 : 1, `page attempt after ${status}`);
    assert.equal(await pageFixture.publish("2026-12", ["One", "Two"]), true);
    assert.deepEqual(pageFixture.discord.pagesOf(pageFixture.discord.threadNamed("Monthly survey December").id), ["One", "Two"], `no duplicate page after ${status}`);
  });
}

test("a definite 400 refusal clears the thread marker and the page attempt", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  f.discord.threadReplyStatus = { status: 400, created: false };
  await assert.rejects(f.publish("2026-12", ["One", "Two"]), error => error instanceof DiscordHttpError && error.status === 400);
  assert.equal(decodeCreateStartedRow(f.database.prepare("SELECT create_started FROM survey_forum_threads WHERE key = 'survey:2026-12'").get()).create_started, 0);

  f.discord.messageReplyStatus = { status: 400, created: false };
  await assert.rejects(f.publish("2026-12", ["One", "Two"]), error => error instanceof DiscordHttpError && error.status === 400);
  assert.deepEqual(attemptsOf(f), []);

  assert.equal(await f.publish("2026-12", ["One", "Two"]), true);
  assert.deepEqual(f.discord.pagesOf(f.discord.threadNamed("Monthly survey December").id), ["One", "Two"]);
});

test("unconfigured forums skip D1 and configured forums publish the survey and bounty", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const counted = countD1(d1);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'M1', 'trial', ?)").run(NOW);
  const idle = withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit());
  const unconfigured: WithDb<SurveyForumEnv> = { DB: counted, DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: GUILD, DISCORD_SURVEY_RESULTS_FORUM_ID: undefined };
  assert.deepEqual((await counted.measure(() => run(counted, publishSurveyResults(unconfigured, idle, NOW, "s1", "T", ["P"])))).counts, { statements: 0, batches: 0 });
  assert.deepEqual((await counted.measure(() => run(counted, syncBountyForum(unconfigured, idle, NOW)))).counts, { statements: 0, batches: 0 });
  const configured: SurveyForumEnv = { ...unconfigured, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE, raider: ALPHA }), DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM };
  await run(counted, syncBountyForum(configured, idle, NOW));
  database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES ('m1', 1, 'brd', 'BRD', ?)").run(NOW);
  const discord = new Discord();
  const active = withDiscordGlobalLimit(discord.fetch, createDiscordGlobalLimit());
  assert.equal(await run(counted, publishSurveyResults(configured, active, NOW, "s1", "Pulse", ["Page 1"])), true);
  await run(counted, syncBountyForum(configured, active, NOW));
  assert.deepEqual(discord.pagesOf(discord.threadNamed("Pulse").id), ["Page 1"]);
  assert.match(discord.pagesOf(discord.threadNamed("Bounty Board").id).join(" "), /BRD: M1/u);
});
