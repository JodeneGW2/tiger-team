import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { awayCreate } from "../src/domain/member-commands.ts";
import { PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import { runTextModelWithUsage } from "../src/domain/ai-budget.ts";
import { D1Failed } from "../src/stores/d1.ts";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { dateRange, guildDay, logBotEvent, runBotLog } from "../src/bot-log.ts";
import { signCommandId, type CommandInput } from "../src/command-context.ts";
import { handleMemberCommand, prepareMemberComponent } from "../src/member-commands.ts";
import { handleRaidCommand, processRaidCommandJob } from "../src/raid-commands.ts";
import { runMemberSync } from "../src/member-sync.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import type { Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPrepared } from "./run-effect.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const MEMBER = "400000000000000002";

const LOG = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;

const decodePayload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }), components: Schema.optional(Schema.Unknown) }) }));

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Rowan', 'raider', '[]', ?)").run(MEMBER, NOW);

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS, ...MEMBER_ROLE_SETTINGS, DB: d1, PUBLIC_SITE_ORIGIN: "https://log.test", ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_BOT_TOKEN: "test",
    FORM_SECRET: "synthetic-log-form-secret-at-least-32-characters", DISCORD_MENTION_HOOK_SECRET: "test",
    FILES: { async get() { return null; } }, JOBS: { async send(job) { sent.push(job.id); } }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("No model call in this test"); } },
  };

  let interaction = 0;

  async function command(name: string, path: readonly string[], values: Record<string, string>, id = String(++interaction), now = NOW): Promise<string> {
    const input: CommandInput = { id, actorId: MEMBER, token: "t", channelId: null, name, path, values: new Map(Object.entries(values)), users: {} };
    const ctx = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now };
    const response = await (name === "signup" ? run(ctx.env, handleRaidCommand(input, ctx)) : run(ctx.env, handleMemberCommand(input, ctx)));

    return JSON.stringify(await response?.json());
  }

  const lines = () => database.prepare("SELECT line FROM bot_log_events ORDER BY created_at, rowid").all().map(row => String(row.line));

  const posts = () => database.prepare("SELECT id, payload FROM jobs WHERE id LIKE 'bot-log:%' ORDER BY id").all().map(row => ({ id: String(row.id), ...decodePayload(JSON.parse(String(row.payload))) }));

  return { database, env, sent, command, lines, posts, close: () => database.close() };
}

test("character changes write no log line", async () => {
  const f = fixture();

  try {
    await f.command("character", ["character", "set"], { name: "Mirk Shade", class: "priest", spec: "holy" });
    await f.command("character", ["character", "set"], { name: "Kael Stone", class: "warrior", spec: "protection" });
    await f.command("character", ["character", "set"], { name: "Kael Stone", class: "warrior", spec: "fury" }, "spec");
    await f.command("character", ["character", "set"], { name: "Kael Stone", class: "warrior", spec: "fury" }, "spec");
    await f.command("character", ["character", "set"], { name: "Kael Stone", class: "warrior", spec: "fury" });
    await f.command("character", ["character", "set"], { name: "Kael Stone", class: "paladin", spec: "holy" });
    await f.command("character", ["character", "main"], { character: "Mirk Shade" });
    await f.command("character", ["character", "main"], { character: "Kael Stone" });
    await f.command("character", ["character", "main"], { character: "Kael Stone" });
    await f.command("character", ["character", "remove"], { character: "Mirk Shade" });

    assert.deepEqual(f.database.prepare("SELECT first_name || ' ' || last_name AS name, spec, is_main, archived_at IS NULL AS active FROM characters ORDER BY id").all().map(row => ({ ...row })), [
      { name: "Mirk Shade", spec: "holy", is_main: 0, active: 0 },
      { name: "Kael Stone", spec: "holy", is_main: 1, active: 1 },
    ]);
    assert.deepEqual(f.lines(), []);
  } finally { f.close(); }
});

test("a spec change with the name in other case, accent encoding, or no accent changes the character, not a new one", async () => {
  const f = fixture();

  try {
    await f.command("character", ["character", "set"], { name: "Bramwell Möss", class: "rogue", spec: "assassination" });
    await f.command("character", ["character", "set"], { name: "bramwell mo\u0308ss", class: "rogue", spec: "combat" });
    await f.command("character", ["character", "set"], { name: "Bramwell Moss", class: "rogue", spec: "subtlety" });

    assert.deepEqual(f.database.prepare("SELECT last_name, spec FROM characters").all().map(row => ({ ...row })), [{ last_name: "Möss", spec: "subtlety" }]);
  } finally { f.close(); }
});

test("a confirmed away notice logs guild dates and the reason type once", async () => {
  const f = fixture();

  try {
    const draft = await run(f.env.DB, awayCreate({ member_id: MEMBER }, { fromDate: "2026-12-12", toDate: "2026-12-14", reasonClass: "work", now: NOW }));
    assert.ok(draft.draft);
    const customId = await signCommandId("member", "confirm", draft.draft.id, f.env.FORM_SECRET ?? "");
    const confirm = () => runPrepared(f.env, prepareMemberComponent({ id: "i", type: 3, actorId: MEMBER, token: "t", channelId: null, customId, messageId: null, values: new Map(), selectedValues: [] }, { env: f.env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW }));

    await confirm();
    await confirm();
    assert.deepEqual(f.lines(), ["• Rowan away Dec 12–14 (work)"]);
    assert.equal(dateRange("2026-12-30", "2027-01-02"), "Dec 30–Jan 2");
    assert.equal(dateRange("2026-12-12", "2026-12-12"), "Dec 12");
  } finally { f.close(); }
});

test("only a withdrawal within 48 hours of the raid start is logged", async () => {
  const f = fixture();

  try {
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Kael', 'Stone', 'warrior', 'fury', 'melee', 1)").run(MEMBER);

    for (const [id, start] of [[1, "2026-12-15T02:00:00.000Z"], [2, "2026-12-22T02:00:00.000Z"]] as const) {
      f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 20, 'planned')").run(id, start, start.replace("02:00", "05:00"));
      f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)").run(id, MEMBER, NOW);
    }

    await f.command("signup", ["signup", "withdraw"], { raid: "2" });
    await f.command("signup", ["signup", "withdraw"], { raid: "1" });
    await f.command("signup", ["signup", "withdraw"], { raid: "1" });
    assert.deepEqual(f.lines(), ["• Rowan withdrew from Mon Dec 14 raid (late)"]);
    assert.equal(guildDay("2026-12-17T02:00:00.000Z"), "Wed Dec 16");
  } finally { f.close(); }
});

interface ServerUser {
  readonly user: { readonly id: string; readonly username: string; readonly global_name?: string };
  readonly nick?: string;
}

test("a new server user writes no log line and updates the seen list", async () => {
  const f = fixture();

  try {
    let users: ServerUser[] = [{ user: { id: MEMBER, username: "rowan" } }];
    const transport: typeof fetch = async () => Response.json(users);
    const env = { ...f.env, DISCORD_GUILD_ID: "200000000000000001" };
    const check = (at: string) => run(env.DB, runMemberSync(env, at, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    const seen = () => f.database.prepare("SELECT id FROM guild_members_seen ORDER BY id").all().map(row => String(row.id));

    await check(NOW);
    assert.deepEqual(seen(), [MEMBER]);
    users = [...users, { user: { id: "500000000000000002", username: "visitor" } }];
    await check("2026-12-13T16:05:00.000Z");
    assert.deepEqual(seen(), [MEMBER, "500000000000000002"]);
    users = users.slice(0, 1);
    await check("2026-12-13T16:10:00.000Z");
    assert.deepEqual(seen(), [MEMBER], "a user who left is off the list");
    assert.deepEqual(f.lines(), []);
  } finally { f.close(); }
});

test("a nickname in styled letters reaches the roster as plain letters", async () => {
  const f = fixture();

  try {
    const transport: typeof fetch = async () => Response.json([{ user: { id: MEMBER, username: "rowan" }, nick: "𝔯𝔬𝔴𝔞𝔫  𝔰𝔱𝔬𝔫𝔢" }]);

    await run(f.env.DB, runMemberSync({ ...f.env, DISCORD_GUILD_ID: "200000000000000001" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(f.database.prepare("SELECT display_name FROM members WHERE id = ?").get(MEMBER)?.display_name, "rowan stone");
  } finally { f.close(); }
});

test("ten backup-model calls in one hour give one line, after the hour ends", async () => {
  const f = fixture();

  try {
    const ai = { async run(model: string) {
      if (model === PRIMARY_TEXT_MODEL) throw new Error(f.database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.n === 0 ? "429 Too Many Requests" : "upstream failure");

      return { response: "ok" };
    } };

    const options = { gateway: { id: "default", skipCache: true, collectLog: false, metadata: { feature: "test" } } };

    for (let index = 0; index < 10; index++) {
      await run(f.env.DB, runTextModelWithUsage(ai, PRIMARY_TEXT_MODEL, { messages: [{ role: "user", content: "hi" }]}, options).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause }))));
    }

    const hour = String(f.database.prepare("SELECT hour FROM ai_fallback_hours LIMIT 1").get()?.hour);

    await run(f.env, runBotLog(f.env, `${hour}:30:00.000Z`));
    assert.deepEqual(f.lines(), [], "the current hour is not finished");
    const next = new Date(Date.parse(`${hour}:00:00.000Z`) + 3_600_000).toISOString();
    await run(f.env, runBotLog(f.env, next));
    f.database.prepare("INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES (?, 'rate limit', 12)").run(hour);
    await run(f.env, runBotLog(f.env, new Date(Date.parse(next) + 600_000).toISOString()));
    assert.deepEqual(f.lines(), ["• AI trouble: 10 calls went to the backup model in one hour (error 9, rate limit 1)."]);
  } finally { f.close(); }
});

test("nine fallback calls in one hour give no line and the hour is not read again; ten give one", async () => {
  const f = fixture();

  try {
    f.database.prepare("INSERT INTO ai_fallback_hours(hour, reason, calls) VALUES ('2026-12-13T14', 'timeout', 5), ('2026-12-13T14', 'error', 4), ('2026-12-13T15', 'timeout', 10)").run();
    await run(f.env, runBotLog(f.env, NOW));

    assert.deepEqual(f.lines(), ["• AI trouble: 10 calls went to the backup model in one hour (timeout)."]);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.n, 0);
  } finally { f.close(); }
});

test("one five-minute check posts its lines as one message with no pings or buttons, once", async () => {
  const f = fixture();

  try {
    await run(f.env.DB, logBotEvent("a", "Rowan: main → Kael Stone", NOW));
    await run(f.env.DB, logBotEvent("a", "a retry of the same event", NOW));
    await run(f.env.DB, logBotEvent("b", "Joined: Visitor (no application)", NOW));
    await run(f.env, runBotLog(f.env, NOW));
    await run(f.env, runBotLog(f.env, "2026-12-13T16:01:00.000Z"));
    await run(f.env.DB, logBotEvent("c", "Rowan: removed Mirk Shade", "2026-12-13T16:02:00.000Z"));
    await run(f.env, runBotLog(f.env, "2026-12-13T16:05:00.000Z"));

    const posts = f.posts();
    assert.deepEqual(posts.map(post => post.message.content), ["• Rowan: main → Kael Stone\n• Joined: Visitor (no application)", "• Rowan: removed Mirk Shade"]);
    assert.ok(posts.every(post => post.channel_id === LOG && post.message.allowed_mentions.parse.length === 0 && post.message.components === undefined));
    assert.deepEqual(f.sent, posts.map(post => post.id));

    const discord: string[] = [];

    const transport: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "GET") return Response.json([]);
      discord.push(String(input));

      return Response.json({ id: "700000000000000001" });
    };

    const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: posts[0]?.id ?? "" })));
    assert.ok(job);
    await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
    await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
    assert.equal(discord.length, 1);
  } finally { f.close(); }
});

test("a long batch is split under Discord's limit, and a batch saved without its job is queued later", async () => {
  const f = fixture();

  try {
    for (let index = 0; index < 30; index++) await run(f.env.DB, logBotEvent(`event:${String(index).padStart(2, "0")}`, `Joined: ${"x".repeat(90)} ${index}`, NOW));
    f.database.prepare("UPDATE bot_log_events SET batch = 'bot-log:1'").run();
    await run(f.env, runBotLog(f.env, NOW));

    const posts = f.posts();
    assert.deepEqual(posts.map(post => post.id), ["bot-log:1", "bot-log:1:2"]);
    assert.ok(posts.every(post => post.message.content.length <= 1_900));
    assert.equal(posts.map(post => post.message.content.split("\n").length).reduce((sum, count) => sum + count, 0), 30);
  } finally { f.close(); }
});

test("without a log channel the lines wait and nothing is posted", async () => {
  const f = fixture();

  try {
    await run(f.env.DB, logBotEvent("a", "Rowan: removed Mirk Shade", NOW));
    const { DISCORD_BOT_LOG_CHANNEL_ID: _channel, ...noChannel } = f.env;

    await run(noChannel, runBotLog(noChannel, NOW));
    assert.deepEqual(f.posts(), []);
    assert.equal(f.database.prepare("SELECT batch FROM bot_log_events").get()?.batch, null);
  } finally { f.close(); }
});

test("old log lines wait for confirmed delivery of every batch part before removal", async () => {
  const f = fixture();

  try {
    const old = "2026-12-01T16:00:00.000Z";
    await run(f.env.DB, logBotEvent("old-unbatched", "An old undelivered event", old));
    await run(f.env, runBotLog(f.env, NOW));
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.n, 1);
    const batch = String(f.database.prepare("SELECT batch FROM bot_log_events").get()?.batch);
    f.database.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(batch);
    f.database.prepare("INSERT INTO jobs(id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', '{}', 'failed', 1, ?, ?)").run(`${batch}:2`, `${batch}:2`, old, old);
    await run(f.env, runBotLog(f.env, NOW));
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.n, 1, "a failed part keeps the batch");
    f.database.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(`${batch}:2`);
    await run(f.env, runBotLog(f.env, NOW));
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.n, 0);
  } finally { f.close(); }
});

test("a failed fallback log save keeps its counters for the next run", async () => {
  const f = fixture();

  try {
    f.database.prepare("INSERT INTO ai_fallback_hours(hour, reason, calls) VALUES ('2026-12-13T15', 'timeout', 11)").run();
    const env = { ...f.env, DB: { ...f.env.DB, prepare: f.env.DB.prepare.bind(f.env.DB), async batch() { throw new Error("Synthetic log failure."); } } };
    await assert.rejects(run(env, runBotLog(env, NOW)), /Synthetic log failure/u);
    assert.equal(f.database.prepare("SELECT calls FROM ai_fallback_hours").get()?.calls, 11);
    await run(f.env, runBotLog(f.env, NOW));
    await run(f.env, runBotLog(f.env, NOW));
    assert.deepEqual(f.lines(), ["• AI trouble: 11 calls went to the backup model in one hour (timeout)."]);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.n, 0);
  } finally { f.close(); }
});

test("a failed bot-log queue send logs a controlled error code without recursive bot log writes", async t => {
  const f = fixture();
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => { errors.push(String(line)); });
  const secret = "SECRET_MARKER_BOTLOG_55";

  try {
    await run(f.env.DB, logBotEvent("event-1", "Line one", NOW));
    const env: Env = { ...f.env, JOBS: { async send() { throw new Error(`queue down ${secret}`); } } };
    await run(env, runBotLog(env, NOW));
    assert.equal(errors.length, 1);
    assert.deepEqual(JSON.parse(errors[0] ?? "{}"), {
      event: "bot_log_enqueue",
      operation: "queue_send",
      code: "unknown",
    });
    assert.equal(errors.join("\n").includes(secret), false);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.n, 1);
  } finally { f.close(); }
});
