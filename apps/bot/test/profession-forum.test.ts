import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { JobsStore } from "../src/stores/jobs-store.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { ProfessionStore } from "../src/stores/profession-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { processProfessionForumJob, queueProfessionForum, runProfessionForumMaintenance } from "../src/profession-forum.ts";
import { professionSurveyLines, professionSurveyPages } from "../src/profession-survey.ts";
import { run, runSyncPure } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DiscordHttpError, withHiddenMarker } from "@tiger/core/discord";
import { JobRetryError } from "../src/job-retry.ts";

const NOW = "2026-10-27T16:00:00.000Z";

const GUILD = "700000000000000001";

const CATEGORY = "300000000000000020";

const FORUM = "300000000000000003";

const ALT_FORUM = "300000000000000005";

const THREAD = "300000000000000004";

const BOT = "100000000000000001";

const OFFICER_ROLE = "200000000000000002";

const BOT_ROLE = "200000000000000003";

const MEMBER = "400000000000000001";

const OTHER = "400000000000000002";

const TITLE = "Profession plans · survey:professions";

const ACTOR = { member_id: "test" };

const messageBody = Schema.Struct({ content: Schema.String.check(Schema.isMaxLength(2000)), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.Never).check(Schema.isMaxLength(0)) }), flags: Schema.Literal(4096) });

interface TestMessage {
  readonly id: string;
  readonly author: { readonly id: string };
  content: string;
}

class Discord {
  overwrites = [{ id: GUILD, type: 0, allow: "0", deny: "66560" }, { id: OFFICER_ROLE, type: 0, allow: "66560", deny: "0" }, { id: BOT, type: 1, allow: "66560", deny: "0" }];
  roles: { readonly id: string; permissions: string; readonly tags?: { readonly bot_id: string } }[] = [
    { id: GUILD, permissions: "0" },
    { id: OFFICER_ROLE, permissions: "0" },
    { id: BOT_ROLE, permissions: "0", tags: { bot_id: BOT } },
  ];
  categoryOverwrites = this.overwrites;
  parent = CATEGORY;
  guild = GUILD;
  forum = FORUM;
  readonly messages = new Map<string, TestMessage>();
  readonly pins = new Set<string>();
  readonly writes: { readonly path: string; readonly method: string }[] = [];
  readonly contents: string[] = [];
  threadExists = false;
  deletedMessage: string | null = null;
  archived = false;
  locked = false;
  threadFlags = 0;
  loseThreadReply = false;
  losePageReply = false;
  rateLimitCreate = false;
  rejectThreadStatus: number | null = null;
  rejectPageStatus: number | null = null;
  rateLimitPage = false;
  failPin = false;
  failPatch = false;
  onWrite: (() => Promise<void>) | null = null;
  private serial = 800000000000000000n;

  thread() {
    return { id: THREAD, guild_id: GUILD, parent_id: this.forum, type: 11, owner_id: BOT, name: TITLE, flags: this.threadFlags, thread_metadata: { archived: this.archived, locked: this.locked, archive_timestamp: NOW } };
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    const reply = <Body>(body: Body, status = 200): Response => Response.json(body, { status });

    if (method !== "GET") {
      this.writes.push({ path, method });

      const hook = this.onWrite;
      this.onWrite = null;
      await hook?.();
    }

    if (path === "/users/@me") return reply({ id: BOT });

    if (path === `/guilds/${GUILD}/roles`) return reply(this.roles);

    if (path === `/channels/${CATEGORY}`) return reply({ id: CATEGORY, guild_id: GUILD, type: 4, permission_overwrites: this.categoryOverwrites });

    if (path === `/channels/${this.forum}`) return reply({ id: this.forum, guild_id: this.guild, parent_id: this.parent, type: 15, permission_overwrites: this.overwrites });

    if (path === `/guilds/${GUILD}/threads/active`) return reply({ threads: [...(this.threadExists && !this.archived ? [this.thread()] : []), { ...this.thread(), id: "300000000000000099", type: 12, name: "Unrelated private thread" }] });

    if (path === `/channels/${this.forum}/threads/archived/public`) return reply({ threads: this.threadExists && this.archived ? [this.thread()] : [], has_more: false });

    if (path === `/channels/${this.forum}/threads` && method === "POST") {
      if (this.rejectThreadStatus !== null) {
        const status = this.rejectThreadStatus;
        this.rejectThreadStatus = null;

        return reply({}, status);
      }

      if (this.rateLimitCreate) {
        this.rateLimitCreate = false;

        return reply({ retry_after: 37.2 }, 429);
      }

      assert.equal(this.threadExists, false, "one forum post per survey");

      const body = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.Literal(TITLE), message: messageBody }))(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init?.body)));
      this.threadExists = true;

      const message = { id: THREAD, author: { id: BOT }, content: body.message.content };
      this.messages.set(message.id, message);
      this.contents.push(message.content);

      if (this.loseThreadReply) {
        this.loseThreadReply = false;

        throw new Error("Lost accepted create reply");
      }

      return reply({ ...this.thread(), message });
    }

    if (path === `/channels/${THREAD}`) {
      if (!this.threadExists) return reply({ code: 10003 }, 404);

      if (method === "PATCH") {
        const body = Schema.decodeUnknownSync(Schema.Struct({ archived: Schema.Literal(false), flags: Schema.Finite }))(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init?.body)));
        this.archived = false;
        this.threadFlags = body.flags;
      }

      return reply(this.thread());
    }

    const messageRoot = `/channels/${THREAD}/messages`;

    if (path.startsWith(`${messageRoot}/pins/`) && method === "PUT") {
      if (this.failPin) {
        this.failPin = false;

        return reply({}, 503);
      }

      this.pins.add(path.split("/").at(-1) ?? "");

      return new Response(null, { status: 204 });
    }

    if (path === messageRoot && method === "GET") {
      const before = url.searchParams.get("before");
      const after = url.searchParams.get("after");
      const messages = [...this.messages.values()].sort((left, right) => left.id > right.id ? -1 : 1).filter(message => (before === null || message.id < before) && (after === null || message.id > after));

      return reply(after === null ? messages.slice(0, 100) : messages.slice(-100));
    }

    if (path === messageRoot && method === "POST") {
      if (this.rateLimitPage) {
        this.rateLimitPage = false;

        return reply({ retry_after: 37.2 }, 429);
      }

      if (this.rejectPageStatus !== null) {
        const status = this.rejectPageStatus;
        this.rejectPageStatus = null;

        return reply({}, status);
      }

      const body = Schema.decodeUnknownSync(messageBody)(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init?.body)));
      const message = { id: String(this.serial++), author: { id: BOT }, content: body.content };
      this.messages.set(message.id, message);
      this.contents.push(message.content);

      if (this.losePageReply) {
        this.losePageReply = false;

        throw new Error("Lost accepted page reply");
      }

      return reply(message);
    }

    if (path.startsWith(`${messageRoot}/`)) {
      const id = path.split("/").at(-1) ?? "";
      const message = this.messages.get(id);

      if (message === undefined || this.deletedMessage === id) return reply({ code: 10008 }, 404);

      if (method === "PATCH") {
        if (this.failPatch) {
          this.failPatch = false;

          return reply({}, 503);
        }

        assert.equal(message.author.id, BOT, "never edit officer discussion");

        const body = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String.check(Schema.isMaxLength(2000)), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.Never).check(Schema.isMaxLength(0)) }) }), strictFields)(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init?.body)));
        message.content = body.content;
        this.contents.push(message.content);
      }

      return reply(message);
    }

    throw new Error(`Unexpected Discord route: ${method} ${path}`);
  };
}

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const discord = new Discord();
  const sent: string[] = [];
  const env = { DB: d1, JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } }, DISCORD_BOT_TOKEN: "test-token", DISCORD_GUILD_ID: GUILD };
  const config = { enabled: true, forum_id: FORUM, category_id: CATEGORY, allowed_role_ids: [OFFICER_ROLE], bot_user_id: BOT };
  database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)").run(JSON.stringify(config), NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider One', 'raider', '[]', ?), (?, 'Missing Main', 'raider', '[]', ?)").run(MEMBER, NOW, OTHER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Raider', 'Main', 'warrior', 'protection', 'tank', 1), (2, ?, 'Raider', 'Alt', 'mage', 'frost', 'ranged', 0)").run(MEMBER, MEMBER);

  const data = {
    save: (...args: Parameters<typeof ProfessionStore.Service.save>) => run(d1, Effect.flatMap(ProfessionStore, store => store.save(...args))),
    view: (...args: Parameters<typeof ProfessionStore.Service.view>) => run(d1, Effect.flatMap(ProfessionStore, store => store.view(...args))),
  };

  const save = async (revision = 0, primary = ["alchemy", "herbalism"]) => data.save({ member_id: MEMBER }, { characterId: 1, revision, choices: { primary, secondary: ["cooking"], status: "confirmed", flexible: true }, now: NOW });

  const job = async () => {
    const row = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: "profession_forum" })));
    assert.ok(row);

    return row;
  };

  let time = NOW;

  const advance = (now: string): void => { time = now; };

  const publish = async () => run(env, processProfessionForumJob(await job(), env, withDiscordGlobalLimit(discord.fetch, createDiscordGlobalLimit()), () => new Date(time)));
  const state = () => Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite, published_revision: Schema.Finite, forum_id: Schema.NullOr(Schema.String), create_started: Schema.Finite, thread_id: Schema.NullOr(Schema.String) }))(database.prepare("SELECT * FROM profession_forum").get());

  return { database, d1, env, discord, sent, config, data, save, job, publish, state, advance };
}

test("first survey creates one private forum post, pins all bounded result pages, and disables mentions", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    await f.publish();
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
    assert.equal(f.state().revision, f.state().published_revision);
    assert.equal(f.state().thread_id, THREAD);
    assert.equal(f.discord.threadFlags & 2, 2, "pin forum post");
    assert.equal(f.discord.pins.size, f.discord.messages.size);

    const content = [...f.discord.messages.values()].map(message => message.content).join("\n");
    assert.match(content, /### Alchemy\nMains: 1 · Total: 1/u);
    assert.match(content, /- Raider Main\n/u);
    assert.match(content, /Missing Main/u);
    assert.match(content, /Last refreshed:/u);
    assert.ok(f.discord.contents.every(text => text.length <= 2000));
  } finally { f.database.close(); }
});

test("later saves coalesce, edit the same messages, and preserve officer discussion", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    await f.publish();

    const ids = [...f.discord.messages.keys()];
    const discussion = { id: "900000000000000001", author: { id: OTHER }, content: "Keep this officer discussion." };
    f.discord.messages.set(discussion.id, discussion);
    await f.save(1, ["mining"]);
    await run(f.env, queueProfessionForum(f.env, NOW));
    await f.save(2, ["tailoring"]);
    await run(f.env, queueProfessionForum(f.env, NOW));
    assert.equal((await f.job()).state, "enqueued");
    await f.publish();
    assert.deepEqual([...f.discord.messages.keys()], [...ids, discussion.id]);
    assert.equal(discussion.content, "Keep this officer discussion.");
    assert.equal(f.discord.writes.some(write => write.method === "DELETE"), false);
    assert.match([...f.discord.messages.values()].map(message => message.content).join("\n"), /### Tailoring\nMains: 1/u);

    const writes = f.discord.writes.length;
    await f.publish();
    assert.equal(f.discord.writes.length, writes, "old queue delivery cannot republish a completed job");
  } finally { f.database.close(); }
});

test("a member cannot save another member's plan or queue results to a supplied channel", async () => {
  const f = fixture();

  try {
    const before = f.state().revision;
    assert.equal(await f.data.save({ member_id: OTHER }, { characterId: 1, revision: 0, choices: { primary: ["mining"], secondary: [], status: "tentative", flexible: false }, now: NOW }), "unknown_character");
    assert.equal(f.state().revision, before);
    f.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...f.config, channel_id: "900000000000000001" }));
    await run(f.env, queueProfessionForum(f.env, NOW));
    assert.deepEqual(f.sent, [], "unsupported destination settings fail closed");
    assert.deepEqual(f.discord.writes, []);
  } finally { f.database.close(); }
});

for (const failure of ["public", "extra role", "extra user", "wrong parent", "wrong guild", "category mismatch"] as const) {
  test(`private target check refuses ${failure} before any Discord write`, async () => {
    const f = fixture();

    try {
      await f.save();
      await run(f.env, queueProfessionForum(f.env, NOW));

      if (failure === "public") f.discord.overwrites = [{ id: GUILD, type: 0, allow: "1024", deny: "0" }];

      if (failure === "extra role") f.discord.overwrites = [...f.discord.overwrites, { id: OTHER, type: 0, allow: "1024", deny: "0" }];

      if (failure === "extra user") f.discord.overwrites = [...f.discord.overwrites, { id: OTHER, type: 1, allow: "1024", deny: "0" }];

      if (failure === "wrong parent") f.discord.parent = FORUM;

      if (failure === "wrong guild") f.discord.guild = OTHER;

      if (failure !== "category mismatch") f.discord.categoryOverwrites = f.discord.overwrites;
      else f.discord.categoryOverwrites = [];
      await assert.rejects(f.publish(), /private target/u);
      assert.deepEqual(f.discord.writes, []);
      assert.equal(f.state().published_revision, 0);
    } finally { f.database.close(); }
  });
}

test("an accepted thread with a lost reply is recovered, including from archived threads", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.loseThreadReply = true;
    await assert.rejects(f.publish(), /Lost accepted/u);
    assert.equal(f.state().thread_id, null);
    f.discord.archived = true;
    await f.publish();
    assert.equal(f.state().thread_id, THREAD);
    assert.equal(f.discord.archived, false);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
  } finally { f.database.close(); }
});

test("a lost create with no recoverable thread stops without creating a duplicate", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.loseThreadReply = true;
    await assert.rejects(f.publish());
    f.discord.threadExists = false;
    await assert.rejects(f.publish(), /uncertain/u);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
  } finally { f.database.close(); }
});

test("rate limits defer queue delivery and do not retire or duplicate the first create", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.rateLimitCreate = true;
    await assert.rejects(f.publish(), error => error instanceof JobRetryError && error.delaySeconds === 38);
    assert.equal(f.state().create_started, 0);
    assert.equal((await f.job()).state, "created");

    const writes = f.discord.writes.length;
    await assert.rejects(f.publish(), JobRetryError);
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    assert.equal(f.discord.writes.length, writes, "retry deadline blocks early sends");
    f.advance("2026-10-27T16:00:39.000Z");
    await f.publish();
    assert.equal(f.state().thread_id, THREAD);
  } finally { f.database.close(); }
});

test("a Discord global rate limit that is already active defers the job and sends nothing", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    const limit = createDiscordGlobalLimit();
    runSyncPure(Ref.set(limit, Number(process.hrtime.bigint() / 1_000_000n) + 30_000));
    const writes = f.discord.writes.length;

    await assert.rejects(
      run(f.env, processProfessionForumJob(await f.job(), f.env, withDiscordGlobalLimit(f.discord.fetch, limit), () => new Date(NOW))),
      error => error instanceof JobRetryError && error.delaySeconds >= 29 && error.delaySeconds <= 31,
    );
    assert.equal(f.discord.writes.length, writes);
  } finally { f.database.close(); }
});

test("pin and edit failures retry the same bot messages", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.failPin = true;
    await assert.rejects(f.publish());

    const ids = [...f.discord.messages.keys()];
    f.discord.failPatch = true;
    await assert.rejects(f.publish());
    await f.publish();
    assert.deepEqual([...f.discord.messages.keys()], ids);
    assert.equal(f.state().published_revision, f.state().revision);
  } finally { f.database.close(); }
});

test("concurrent saves stay dirty and maintenance repairs a missed queue send", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.onWrite = async () => { assert.equal(await f.save(1, ["mining"]), "updated"); };

    await f.publish();
    assert.ok(f.state().published_revision < f.state().revision, "save during publish is not acknowledged as published");
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
    assert.match([...f.discord.messages.values()].map(message => message.content).join("\n"), /### Mining\nMains: 1/u);
    f.database.prepare("UPDATE characters SET is_main = 0 WHERE id = 1").run();
    f.database.prepare("UPDATE characters SET is_main = 1 WHERE id = 2").run();
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    await f.publish();
    assert.match([...f.discord.messages.values()].map(message => message.content).join("\n"), /Main characters: 0\. Alt characters: 1/u);
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    await f.publish();
    assert.doesNotMatch([...f.discord.messages.values()].map(message => message.content).join("\n"), /Raider Main/u);
  } finally { f.database.close(); }
});

test("an active attempt cannot be replaced by an out-of-order queue delivery", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));

    const old = await f.job();
    await run(f.d1, Effect.flatMap(JobsStore, store => store.claim(ACTOR, { id: old.id, now: NOW })));
    await assert.rejects(run(f.env, processProfessionForumJob(old, f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), () => new Date(NOW))), JobRetryError);
    assert.deepEqual(f.discord.writes, []);
    await run(f.env, processProfessionForumJob(old, f.env, withDiscordGlobalLimit(f.discord.fetch, createDiscordGlobalLimit()), () => new Date(Date.parse(NOW) + 901_000)));
    assert.equal(f.state().published_revision, f.state().revision, "stale attempt recovers after its lease");
  } finally { f.database.close(); }
});

for (const failure of ["thread deleted", "message deleted", "locked", "human message"] as const) {
  test(`${failure} does not replace the survey or change discussion`, async () => {
    const f = fixture();

    try {
      await f.save();
      await run(f.env, queueProfessionForum(f.env, NOW));
      await f.publish();
      await f.save(1, ["mining"]);
      await run(f.env, queueProfessionForum(f.env, NOW));

      const posts = f.discord.writes.filter(write => write.method === "POST").length;

      if (failure === "thread deleted") f.discord.threadExists = false;

      if (failure === "message deleted") f.discord.deletedMessage = THREAD;

      if (failure === "locked") f.discord.locked = true;

      if (failure === "human message") f.discord.messages.set(THREAD, { id: THREAD, author: { id: OTHER }, content: "Officer text" });
      await assert.rejects(f.publish());
      assert.equal(f.discord.writes.filter(write => write.method === "POST").length, posts);
      assert.ok(f.state().published_revision < f.state().revision);
      assert.equal(f.discord.writes.some(write => write.method === "DELETE"), false);
    } finally { f.database.close(); }
  });
}

test("missing queue calls, disabled settings, and failed-job cooldown are recovered by maintenance", async () => {
  const f = fixture();

  try {
    await f.save();
    await assert.rejects(run(f.d1, queueProfessionForum({ JOBS: { async send() { throw new Error("Queue unavailable"); } } }, NOW)));
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    assert.deepEqual(f.sent, ["profession_forum"]);
    await f.publish();
    await f.save(1);
    f.database.prepare("UPDATE jobs SET state = 'failed', finished_at = ?, attempts = 6 WHERE id = 'profession_forum'").run(NOW);
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    assert.equal((await f.job()).state, "failed");
    await run(f.env, runProfessionForumMaintenance(f.env, "2026-10-27T16:16:00.000Z"));
    assert.equal((await f.job()).state, "enqueued");
    f.database.prepare("DELETE FROM settings WHERE key = 'profession_forum'").run();

    const writes = f.discord.writes.length;
    await f.publish();
    assert.equal(f.discord.writes.length, writes);
  } finally { f.database.close(); }
});

async function seedPlans(f: ReturnType<typeof fixture>, end: number, prefix: string) {
  for (let id = 3; id < end; id += 1) {
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Alt', 'mage', 'frost', 'ranged', 0)").run(id, MEMBER, `${prefix}${id}`);
    await f.data.save({ member_id: MEMBER }, { characterId: id, revision: 0, choices: { primary: ["alchemy", "tailoring"], secondary: ["cooking", "fishing"], status: "tentative", flexible: false }, now: NOW });
  }
}

test("large surveys keep all names in bounded pages, recover accepted pages through discussion, and retain surplus pages", async () => {
  const f = fixture();

  try {
    await f.save();

    await seedPlans(f, 53, "Character");

    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.losePageReply = true;
    await assert.rejects(f.publish(), /Lost accepted page/u);

    const attempts = f.database.prepare("SELECT job_key, channel_id FROM post_once_attempts").all();

    assert.deepEqual(attempts.map(row => ({ ...row })), [{ job_key: "profession-forum:1", channel_id: THREAD }]);

    const accepted = [...f.discord.messages.keys()];

    for (let id = 0; id < 130; id += 1) {
      const message = { id: String(900000000000000000n + BigInt(id)), author: { id: OTHER }, content: `Officer comment ${id}` };
      f.discord.messages.set(message.id, message);
    }

    await f.publish();
    assert.ok(accepted.every(id => f.discord.messages.has(id)));
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${THREAD}/messages` && write.method === "POST").length, f.discord.pins.size - 1);
    assert.ok(f.discord.contents.every(content => content.length <= 2000));

    const lines = await run(f.d1, professionSurveyLines());
    assert.match(lines.join("\n"), /Character52 Alt/u);
    assert.match(lines.join("\n"), /50 tentative/u);
    assert.ok(professionSurveyPages(lines, NOW).length > 4);
    f.database.prepare("UPDATE characters SET archived_at = ? WHERE id > 2").run(NOW);
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    await f.publish();
    assert.ok([...f.discord.messages.values()].some(message => message.content.includes("no longer used")));
    assert.equal([...f.discord.messages.values()].filter(message => message.author.id === OTHER).length, 130);
  } finally { f.database.close(); }
});

test("a lost attempt after Discord accepts a create cannot store progress or complete a newer attempt", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.onWrite = async () => {
      f.database.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = 'profession_forum'").run();
    };

    await assert.rejects(f.publish(), JobRetryError);
    assert.equal(f.state().thread_id, null, "old attempt cannot store the accepted thread");
    assert.equal((await f.job()).state, "running", "old retry cannot release another attempt");
    f.advance("2026-10-27T16:16:00.000Z");
    await f.publish();
    assert.equal(f.state().thread_id, THREAD);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
  } finally { f.database.close(); }
});

test("maintenance with unchanged results sends no extra edits, and a changed target does not move discussion", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    await f.publish();

    const sends = f.sent.length;
    await run(f.env, runProfessionForumMaintenance(f.env, NOW));
    assert.equal(f.sent.length, sends);
    f.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...f.config, forum_id: OTHER }));

    const alternate: typeof fetch = async (input, init) => {
      if (String(input).endsWith(`/channels/${OTHER}`)) return Response.json({ id: OTHER, guild_id: GUILD, parent_id: CATEGORY, type: 15, permission_overwrites: f.discord.overwrites });

      return f.discord.fetch(input, init);
    };

    await run(f.env, runProfessionForumMaintenance(f.env, NOW));

    const writes = f.discord.writes.length;
    await assert.rejects(run(f.env, processProfessionForumJob(await f.job(), f.env, withDiscordGlobalLimit(alternate, createDiscordGlobalLimit()), () => new Date(NOW))), /cannot move/u);
    assert.equal(f.discord.writes.length, writes);
    assert.equal(f.state().thread_id, THREAD);
  } finally { f.database.close(); }
});

test("plan and result invalidation roll back together when the durable write fails", async () => {
  const f = fixture();

  try {
    const revision = f.state().revision;
    f.database.exec("CREATE TRIGGER reject_forum_update BEFORE UPDATE ON profession_forum BEGIN SELECT RAISE(ABORT, 'test outbox failure'); END");
    await assert.rejects(f.save(), /test outbox failure/u);
    assert.equal(f.state().revision, revision);
    assert.equal((await f.data.view({ member_id: MEMBER }, 1))?.plan, null);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS count FROM profession_plan_entries").get()?.count, 0);
    f.database.exec("DROP TRIGGER reject_forum_update");
    assert.equal(await f.save(), "created");
    assert.equal(f.state().revision, revision + 1);
  } finally { f.database.close(); }
});

for (const failure of ["unknown Administrator", "everyone Administrator", "another bot Administrator"] as const) {
  test(`private target check refuses ${failure} even when channel overwrites deny access`, async () => {
    const f = fixture();

    try {
      await f.save();

      if (failure === "unknown Administrator") f.discord.roles.push({ id: OTHER, permissions: "8" });

      if (failure === "everyone Administrator") {
        f.discord.roles = [{ id: GUILD, permissions: "8" }];
        f.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...f.config, allowed_role_ids: [OFFICER_ROLE, GUILD] }));
      }

      if (failure === "another bot Administrator") {
        f.discord.roles.push({ id: OTHER, permissions: "8", tags: { bot_id: OTHER } });
        f.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...f.config, allowed_role_ids: [OFFICER_ROLE, OTHER] }));
      }

      await run(f.env, queueProfessionForum(f.env, NOW));
      await assert.rejects(f.publish(), /private target/u);
      assert.deepEqual(f.discord.writes, []);
      assert.equal(f.state().published_revision, 0);
    } finally { f.database.close(); }
  });
}

test("an approved officer Administrator role can view results without a channel overwrite", async () => {
  const f = fixture();

  try {
    f.discord.roles = [{ id: GUILD, permissions: "0" }, { id: OFFICER_ROLE, permissions: "8" }];
    f.discord.overwrites = f.discord.overwrites.filter(entry => entry.id !== OFFICER_ROLE);
    f.discord.categoryOverwrites = f.discord.overwrites;
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
    assert.equal(f.state().thread_id, THREAD);
  } finally { f.database.close(); }
});

test("the publishing bot's managed Administrator role needs explicit role approval and matching bot identity", async () => {
  const f = fixture();

  try {
    f.discord.roles = [{ id: GUILD, permissions: "0" }, { id: OFFICER_ROLE, permissions: "0" }, { id: BOT_ROLE, permissions: "8", tags: { bot_id: BOT } }];
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    await assert.rejects(f.publish(), /private target/u);
    assert.deepEqual(f.discord.writes, [], "the bot identity alone does not approve its Administrator role");
    f.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...f.config, allowed_role_ids: [OFFICER_ROLE, BOT_ROLE] }));
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
  } finally { f.database.close(); }
});

test("guild role permissions are checked again before each write", async () => {
  const f = fixture();
  const changedRole = { id: OTHER, permissions: "0" };

  try {
    f.discord.roles.push(changedRole);
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.onWrite = async () => { changedRole.permissions = "8"; };

    await assert.rejects(f.publish(), /private target/u);
    assert.equal(f.discord.writes.length, 1, "no further writes after an unapproved role gains Administrator");
    assert.equal(f.state().published_revision, 0);
    changedRole.permissions = "0";
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
  } finally { f.database.close(); }
});


test("survey groups fit exactly at the page boundary and repeat context after overflow", () => {
  const header = ["## Primary professions", "### Alchemy", "Mains: 2 · Total: 2 · target 2 mains"];
  const first = `- ${"A".repeat(1_600)}`;
  const second = `- ${"B".repeat(1_750 - [...header, first].join("\n").length - 3)}`;
  const exact = professionSurveyPages([...header, first, second], NOW);

  assert.ok(exact[0]?.endsWith(second));
  assert.equal(exact[0]?.split("\n\n").at(-1)?.length, 1_750);
  assert.match(exact[1] ?? "", /\n\nLast refreshed:/u);
  assert.ok(!exact[1]?.includes("## Primary professions"), "footer has no unrelated section heading");

  const overflow = professionSurveyPages([...header, first, `${second}B`], NOW);
  assert.ok(overflow[0]?.endsWith(first));
  assert.match(overflow[1] ?? "", /## Primary professions\n### Alchemy \(continued\)\nMains: 2 · Total: 2 · target 2 mains\n- B/u);

  for (const [index, page] of overflow.entries()) {
    assert.match(page, /Plan lists: main, confirmed, can change/u);
    const marked = withHiddenMarker({ content: page }, `tiger-team:job:profession-forum:${index}`).content ?? "";
    assert.ok(marked.length <= 2_000);
    assert.ok(marked.startsWith(page), "publisher marker must not truncate results");
    assert.doesNotMatch(page, /(?:## |### )[^\n]+$/u);
  }

  assert.equal(overflow.join("\n").split(first).length - 1, 1);
  assert.equal(overflow.join("\n").split(`${second}B`).length - 1, 1);
});

test("a group that fits a new page moves with its heading and keeps section context", () => {
  const padding = "P".repeat(1_650);
  const group = ["### Tailoring", "Mains: 1 · Total: 1 · target 2 mains · short 1", "- Player"];
  const pages = professionSurveyPages(["## Primary professions", "### Alchemy", padding, "", ...group], NOW);

  assert.equal(pages.length, 2);
  assert.ok(!pages[0]?.includes("Tailoring"));
  assert.match(pages[1] ?? "", /## Primary professions\n### Tailoring\nMains: 1 · Total: 1 · target 2 mains · short 1\n- Player/u);
});

test("continued missing responses keep every member once and reject oversized input", () => {
  const missing = Array.from({ length: 80 }, (_, index) => `- Member ${index} ${"x".repeat(80)}`);
  const pages = professionSurveyPages(["## Missing main responses", "Raid-rank members: 80", ...missing], NOW);

  assert.ok(pages.length > 2);

  for (const [index, page] of pages.entries()) {
    assert.match(page, /## Missing main responses(?: \(continued\))?\nRaid-rank members: 80\n- Member/u);
    const marked = withHiddenMarker({ content: page }, `tiger-team:job:profession-forum:${index}`).content ?? "";
    assert.ok(marked.length <= 2_000);
    assert.ok(marked.startsWith(page), "publisher marker must not truncate results");
  }

  const renderedMembers = pages.join("\n").split("\n").filter(line => line.startsWith("- "));
  assert.deepEqual(renderedMembers, missing);
  assert.throws(() => professionSurveyPages(["x".repeat(1_701)], NOW), /line exceeds page size/u);
  assert.throws(() => professionSurveyPages(["x".repeat(1_000), "y".repeat(1_000)], NOW), /group exceeds page size/u);
});

test("readable survey preserves totals, exceptions, coverage, safe names, and missing raid members", async () => {
  const f = fixture();

  try {
    await f.save();
    await f.data.save({ member_id: MEMBER }, { characterId: 2, revision: 0, choices: { primary: ["alchemy", "tailoring"], secondary: ["fishing"], status: "tentative", flexible: false }, now: NOW });
    f.database.prepare("UPDATE characters SET first_name = '@Raider*', last_name = '<Main>' WHERE id = 1").run();
    f.database.prepare("UPDATE members SET display_name = '@Missing* [Main]' WHERE id = ?").run(OTHER);

    const lines = await run(f.d1, professionSurveyLines());
    assert.deepEqual(await run(f.d1, professionSurveyLines()), lines, "stable snapshot order");

    const text = professionSurveyPages(lines, NOW).join("\n");
    assert.match(text, /2 character plans. Main characters: 1. Alt characters: 1./u);
    assert.match(text, /1 confirmed; 1 tentative; 1 can change for coverage./u);
    assert.match(text, /### Alchemy\nMains: 1 · Total: 2 · target 2 mains · short 1\n- Raider Main\n- Raider Alt \(alt, tentative, fixed\)/u);
    assert.match(text, /### Tailoring\nMains: 0 · Total: 1 · target 2 mains · short 2/u);
    assert.match(text, /## Secondary professions\n### Cooking\nMains: 1 · Total: 1/u);
    assert.match(text, /### Fishing\nMains: 0 · Total: 1\n- Raider Alt \(alt, tentative, fixed\)/u);
    assert.match(text, /## Missing main responses\nRaid-rank members: 1\n- Missing Main/u);
    assert.ok(!text.includes("@"));
    assert.ok(!text.includes("<Main>"));
    assert.match(text, /Last refreshed: 2026-10-27T16:00:00.000Z/u);
  } finally { f.database.close(); }
});


test("surveys above 24 readable pages stop before any Discord write", async () => {
  const f = fixture();

  try {
    await f.save();

    await seedPlans(f, 103, "Character".repeat(10));

    assert.ok(professionSurveyPages(await run(f.d1, professionSurveyLines()), NOW).length > 24);
    await run(f.env, queueProfessionForum(f.env, NOW));
    await assert.rejects(f.publish(), /exceeds 24 result pages/u);
    assert.equal(f.discord.writes.length, 0);
    assert.equal(f.state().thread_id, null);
  } finally { f.database.close(); }
});

test("a definite 4xx refusal clears the thread create marker and lets a later run create the thread", async () => {
  const f = fixture();

  try {
    await f.save();
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.rejectThreadStatus = 400;
    await assert.rejects(f.publish(), error => error instanceof DiscordHttpError && error.status === 400);
    assert.deepEqual({ create_started: f.state().create_started, thread_id: f.state().thread_id }, { create_started: 0, thread_id: null });
    await f.publish();
    assert.equal(f.state().thread_id, THREAD);
    assert.equal(f.state().published_revision, f.state().revision);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 2);
  } finally { f.database.close(); }
});

test("a definite 4xx refusal clears the page create marker and lets a later run create the page", async () => {
  const f = fixture();

  try {
    await f.save();

    await seedPlans(f, 30, "Character");

    assert.ok(professionSurveyPages(await run(f.d1, professionSurveyLines()), NOW).length >= 2);
    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.rejectPageStatus = 400;
    await assert.rejects(f.publish(), error => error instanceof DiscordHttpError && error.status === 400);
    assert.equal(f.database.prepare("SELECT * FROM profession_forum_pages WHERE page = 1").get(), undefined);
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
    assert.equal(f.discord.pins.size, f.discord.messages.size);
    assert.ok(f.discord.messages.size >= 2);
  } finally { f.database.close(); }
});

for (const status of [408, 500] as const) {
  test(`ambiguous create status ${status} keeps the thread marker and the page attempt and stops as uncertain`, async () => {
    const threadFixture = fixture();

    try {
      await threadFixture.save();
      await run(threadFixture.env, queueProfessionForum(threadFixture.env, NOW));
      threadFixture.discord.rejectThreadStatus = status;
      await assert.rejects(threadFixture.publish(), error => error instanceof DiscordHttpError && error.status === status);
      assert.equal(threadFixture.state().create_started, 1);
      await assert.rejects(threadFixture.publish(), /uncertain/u);
      assert.equal(threadFixture.discord.writes.filter(write => write.path === `/channels/${FORUM}/threads`).length, 1);
    } finally { threadFixture.database.close(); }

    const pageFixture = fixture();

    try {
      await pageFixture.save();

      await seedPlans(pageFixture, 30, "Character");

      await run(pageFixture.env, queueProfessionForum(pageFixture.env, NOW));
      pageFixture.discord.rejectPageStatus = status;
      await assert.rejects(pageFixture.publish(), error => error instanceof DiscordHttpError && error.status === status);
      assert.equal(pageFixture.database.prepare("SELECT * FROM profession_forum_pages WHERE page = 1").get(), undefined);
      assert.equal(pageFixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'profession-forum:1'").get()?.["n"], 1);
      await assert.rejects(pageFixture.publish(), /uncertain/u);
      assert.equal(pageFixture.discord.writes.filter(write => write.path === `/channels/${THREAD}/messages` && write.method === "POST").length, 1);
    } finally { pageFixture.database.close(); }
  });
}

test("a page rate limit defers delivery, clears the page attempt and creates the page once", async () => {
  const f = fixture();

  try {
    await f.save();

    await seedPlans(f, 30, "Character");

    await run(f.env, queueProfessionForum(f.env, NOW));
    f.discord.rateLimitPage = true;
    await assert.rejects(f.publish(), error => error instanceof JobRetryError && error.delaySeconds === 38);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'profession-forum:1'").get()?.["n"], 0);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${THREAD}/messages` && write.method === "POST").length, 1);
    f.advance("2026-10-27T16:00:39.000Z");
    await f.publish();
    assert.equal(f.state().published_revision, f.state().revision);
    assert.equal(f.discord.messages.size, 4);
    assert.equal(f.discord.writes.filter(write => write.path === `/channels/${THREAD}/messages` && write.method === "POST").length, 4);
  } finally { f.database.close(); }
});

test("a definite 4xx refusal or retained forum ID without a thread allows switching to a new forum, while an ambiguous create still blocks", async () => {
  const refused = fixture();

  try {
    await refused.save();
    await run(refused.env, queueProfessionForum(refused.env, NOW));
    refused.discord.rejectThreadStatus = 400;
    await assert.rejects(refused.publish(), error => error instanceof DiscordHttpError && error.status === 400);
    const afterRefusal = refused.state();
    refused.discord.forum = ALT_FORUM;
    refused.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...refused.config, forum_id: ALT_FORUM }));
    await refused.publish();
    assert.deepEqual({ forum_id: afterRefusal.forum_id, thread_id: afterRefusal.thread_id, create_started: afterRefusal.create_started }, { forum_id: null, thread_id: null, create_started: 0 });
    assert.deepEqual({ forum_id: refused.state().forum_id, thread_id: refused.state().thread_id }, { forum_id: ALT_FORUM, thread_id: THREAD });
    assert.equal(refused.discord.writes.filter(write => write.path === `/channels/${ALT_FORUM}/threads`).length, 1);
  } finally { refused.database.close(); }

  const retained = fixture();

  try {
    await retained.save();
    await run(retained.env, queueProfessionForum(retained.env, NOW));
    retained.database.prepare("UPDATE profession_forum SET forum_id = ?, thread_id = NULL, create_started = 0 WHERE id = 1").run(FORUM);
    retained.discord.forum = ALT_FORUM;
    retained.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...retained.config, forum_id: ALT_FORUM }));
    await retained.publish();
    assert.deepEqual({ forum_id: retained.state().forum_id, thread_id: retained.state().thread_id }, { forum_id: ALT_FORUM, thread_id: THREAD });
    assert.equal(retained.discord.writes.filter(write => write.path === `/channels/${ALT_FORUM}/threads`).length, 1);
  } finally { retained.database.close(); }

  const ambiguous = fixture();

  try {
    await ambiguous.save();
    await run(ambiguous.env, queueProfessionForum(ambiguous.env, NOW));
    ambiguous.discord.rejectThreadStatus = 408;
    await assert.rejects(ambiguous.publish(), error => error instanceof DiscordHttpError && error.status === 408);
    ambiguous.discord.forum = ALT_FORUM;
    ambiguous.database.prepare("UPDATE settings SET value = ? WHERE key = 'profession_forum'").run(JSON.stringify({ ...ambiguous.config, forum_id: ALT_FORUM }));
    await assert.rejects(ambiguous.publish(), /cannot move/u);
    assert.equal(ambiguous.discord.writes.filter(write => write.path === `/channels/${ALT_FORUM}/threads`).length, 0);
  } finally { ambiguous.database.close(); }
});
