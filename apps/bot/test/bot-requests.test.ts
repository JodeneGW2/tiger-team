import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { deferred } from "./away-fixture.ts";
import { CHANNEL_UNREADABLE_TEXT, PRIVATE_THREAD_TEXT } from "../src/guide.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signRequestHook } from "@tiger/core/request-hooks";
import { prepareDiscordMention, prepareBotRequestComponent } from "../src/bot-requests.ts";
import { signCommandId } from "../src/command-context.ts";
import type { Env } from "../src/index.ts";
import { connectGateway, type GatewaySocket } from "@tiger/core/discord-gateway";
import { pruneBotHistory } from "../src/bot-history.ts";
import { CLAIM_MS, DiscordStandby, EXPIRE_MS, REPORT_LIMIT, retryDelay } from "../src/discord-standby.ts";
import { memoryStorage } from "./standby-fixture.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPrepared } from "./run-effect.ts";

const NOW = "2026-10-03T12:00:00.000Z";

const BOT = "100000000000000001";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const OFFICERS_CHANNEL = "300000000000000002";

const GM = "400000000000000001";

const OFFICER = "400000000000000002";

const OUTSIDER = "400000000000000003";

const SECRET = "synthetic-mention-hook-secret";

async function signed(path: string, body: string, secret = SECRET, timestamp = String(Date.parse(NOW) / 1_000)): Promise<Request> {
  return new Request(`https://tigerteam.gg${path}`, { method: "POST", body,
    headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, body) },
  });
}

function mention(id = "500000000000000001", user = OFFICER, text = "Put the raid date on the home page"): string {
  return JSON.stringify({ id, guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> ${text}`,
    author: { id: user, username: "Officer" }, mentions: [{ id: BOT }],
  });
}

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const queued: string[] = [];

  for (const [id, rank, duties] of [[GM, "gm", "[]"], [OFFICER, "officer", "[]"], [OUTSIDER, "officer", '["recruitment"]']]) {
    database.prepare("INSERT INTO members(id, display_name, rank, duties, joined_at) VALUES (?, 'Test', ?, ?, ?)").run(id ?? "", rank ?? "", duties ?? "", NOW);
  }

  const replies: { content: string; allowed_mentions: { parse: string[] }; nonce: string; enforce_nonce: boolean }[] = [];

  const edits: { content: string; components: unknown[]; allowed_mentions: { parse: string[] } }[] = [];

  let discordFailure = false;

  let channelReads = 0;

  let channelType: number | null = 0;

  let channelParent: string | null = null;

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1, PUBLIC_SITE_ORIGIN: "https://request.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test",
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL, DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_TRIAL_ROLE_ID: CHANNEL, DISCORD_RAID_CHANNEL_ID: CHANNEL, DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
    FILES: { async get() { return null; } }, JOBS: { async send(message: { readonly id: string }) { queued.push(message.id); } }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI_REVIEW_MODEL: "test",
    AI: { async run() { throw new Error("The hook makes no model call."); } },
    AI_GATEWAY_NAME: "default", DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_MENTION_HOOK_SECRET: SECRET,
    FORM_SECRET: "synthetic-form-secret", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
  };

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));

    if (url.pathname.endsWith("/typing")) return new Response(null, { status: 204 });

    if (init?.method === undefined && /\/messages\/\d+$/u.test(url.pathname)) {
      if (discordFailure) throw new Error("Discord unavailable");

      return Response.json({ id: url.pathname.split("/").at(-1) });
    }

    if (init?.method === "PATCH") {
      assert.match(url.pathname, new RegExp(`/api/v10/channels/${CHANNEL}/messages/\\d+$`, "u"));

      if (discordFailure) throw new Error("Discord unavailable");
      edits.push(JSON.parse(String(init.body)));

      return Response.json({ id: url.pathname.split("/").at(-1) });
    }

    if (init?.method === "GET" && url.pathname === `/api/v10/channels/${CHANNEL}`) {
      channelReads += 1;

      return channelType === null ? Response.json({ message: "Unknown Channel" }, { status: 404 }) : Response.json({ id: CHANNEL, guild_id: GUILD, type: channelType, parent_id: channelParent });
    }

    if (init?.method === "GET" && url.pathname.startsWith("/api/v10/guilds/")) return Response.json({ message: "Unknown Guild" }, { status: 404 });

    assert.equal(url.pathname, `/api/v10/channels/${CHANNEL}/messages`);

    if (discordFailure) throw new Error("Discord unavailable");
    replies.push(JSON.parse(String(init?.body)));

    return Response.json({ id: `70000000000000000${replies.length}` });
  };

  const count = (table: string) => database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"];

  return { database, env, replies, edits, queued, transport, count, channelReads: () => channelReads, setChannelType: (type: number | null, parent: string | null = null) => { channelType = type; channelParent = parent; },
    failDiscord: () => { discordFailure = true; }, recoverDiscord: () => { discordFailure = false; },
  };
}

for (const failure of [403, 502, "timeout"] as const) test(`nonmember DM notice after ${failure} retries only a definite refusal`, async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const receive = async (id: string, transport = f.transport) => {
    const body = JSON.stringify({ ...JSON.parse(mention(id)), guild_id: undefined });

    return runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", body), f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));
  };

  await assert.rejects(receive("500000000000000001", async (input, init) => {
    if (init?.method !== "POST") return f.transport(input, init);

    if (failure === "timeout") throw new Error("Reply timed out");

    return new Response(null, { status: failure });
  }));
  await receive("500000000000000002");
  await receive("500000000000000003");
  assert.equal(f.replies.length, failure === 403 ? 1 : 0);

  if (failure === 403) assert.match(f.replies[0]?.content ?? "", /only chat in DMs/u);
  assert.equal(f.count("bot_requests"), 0);
});

test("authentication, replay time, body limits, bots, other guilds and mentions of nobody guard the gate", async () => {
  const f = fixture();

  try {
    for (const [body, secret, timestamp, expected] of [
      [mention(), "wrong", "1791028800", 401],
      [mention(), SECRET, String(Date.parse(NOW) / 1_000 - 301), 401],
      [mention(), SECRET, String(Date.parse(NOW) / 1_000 + 301), 401],
      ["x".repeat(33_000), SECRET, String(Date.parse(NOW) / 1_000), 401],
      ["not-json", SECRET, String(Date.parse(NOW) / 1_000), 400],
    ] as const) {
      assert.equal((await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", body, secret, timestamp), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))).status, expected);
    }

    const base = JSON.parse(mention());

    for (const body of [{ ...base, guild_id: "200000000000000099" }, { ...base, author: { ...base.author, bot: true } }, { ...base, webhook_id: "500000000000000099" }, { ...base, mentions: [] }]) {
      assert.deepEqual(await (await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", JSON.stringify(body)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))).json(), { ignored: true });
    }

    assert.equal(f.count("bot_requests"), 0);
    assert.equal(f.count("bot_runs"), 0);

    for (const [id, user] of [["500000000000000002", OUTSIDER], ["500000000000000003", GM]] as const) {
      assert.deepEqual(await (await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention(id, user)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))).json(), { accepted: true });
      assert.deepEqual({ ...f.database.prepare("SELECT owner, state, loop FROM bot_runs WHERE run_id = ?").get(id) }, { owner: "runner", state: "queued", loop: "agent" });
    }

    assert.equal(f.replies.length, 0, "the hook posts no answer");
    assert.deepEqual(f.queued, ["bot-run:500000000000000002", "bot-run:500000000000000003"]);
  } finally { f.database.close(); }
});

test("a verified managed role uses the signed mention path and duplicate delivery keeps one request", { timeout: 5_000 }, async () => {
  const f = fixture();
  const stop = new AbortController();
  const role = "600000000000000001";
  const socket: GatewaySocket = { onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
  const responses: number[] = [];
  let complete: (() => void) | undefined;
  const completed = new Promise<void>(resolve => { complete = resolve; });

  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg",
    session: { sequence: null, sessionId: null, resumeUrl: null, botId: null, botRoleIds: new Map() },
    signal: stop.signal, connect: () => socket, mention: async input => {
      const response = await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", JSON.stringify(input)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
      responses.push(response.status);

      if (responses.length === 2) complete?.();
    },
  });

  try {
    const d = { id: "500000000000000001", guild_id: GUILD, channel_id: CHANNEL, author: { id: OFFICER, username: "Officer" }, content: `Put the raid date on the home page <@&${role}>`, mentions: [], mention_roles: [role] };
    await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", JSON.stringify(d)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
    assert.equal(f.count("bot_requests"), 0, "raw role data cannot bypass Worker mention validation");
    socket.onmessage?.({ data: JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "test", resume_gateway_url: "wss://gateway.discord.gg", user: { id: BOT } } }) });
    socket.onmessage?.({ data: JSON.stringify({ op: 0, t: "GUILD_CREATE", s: 2, d: { id: GUILD, roles: [{ id: role, managed: true, tags: { bot_id: BOT } }] } }) });
    socket.onmessage?.({ data: JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 3, d }) });
    socket.onmessage?.({ data: JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 3, d }) });
    await completed;
    assert.deepEqual(responses, [200, 200]);
    assert.equal(f.count("bot_requests"), 1);
    assert.equal(f.database.prepare("SELECT request_text FROM bot_requests").get()?.request_text, "Put the raid date on the home page");
    assert.equal(f.count("bot_runs"), 1);
    assert.equal(f.replies.length, 0);
  } finally { stop.abort(); await pending; f.database.close(); }
});

test("the standby buffer and an old relay deliver one mention at the same time: one request, one run, one job", async () => {
  const f = fixture();
  const work: Promise<void>[] = [];
  const buffer = memoryStorage();
  let time = Date.parse(NOW);

  const standby = new DiscordStandby({ env: f.env, storage: buffer.storage, transport: f.transport, clock: () => time, background: item => { work.push(item); },
    connect: () => { throw new Error("The test opens no Gateway session."); } });

  try {
    const body = mention("500000000000000001", OFFICER);
    const request = await signed("/hooks/discord-mention", body);

    const results = await Promise.all([
      runPrepared(f.env, prepareDiscordMention(request, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW)),
      standby.handle({ type: "event", message: JSON.parse(body) }),
      standby.handle({ type: "event", message: JSON.parse(body) }),
    ]);

    await Promise.all(work);
    assert.equal(results[1].status, 202);
    time += retryDelay(1);
    await standby.tick();
    await Promise.all(work);
    await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", body), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
    assert.equal(f.count("bot_requests"), 1);
    assert.equal(f.count("bot_runs"), 1);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'bot-run:500000000000000001'").get()?.n, 1);
    assert.equal(f.replies.length, 0, "the hook only queued the run; the answer is the queue's work");
    assert.ok(f.queued.length >= 1 && f.queued.every(id => id === "bot-run:500000000000000001"), "every queue message names the one job");
    assert.equal(buffer.database.prepare("SELECT status FROM standby_events WHERE message_id = '500000000000000001'").get()?.status, "done");
  } finally { f.database.close(); }
});

test("the hook keeps the asker's server nickname, then Discord display name, then account name, and an old relay still works", async () => {
  const f = fixture();

  try {
    const base = JSON.parse(mention());

    const rows: readonly (readonly [string, object, string])[] = [
      ["500000000000000011", { ...base, id: "500000000000000011", author: { ...base.author, global_name: "Global Name" }, member: { nick: "Server Nick" } }, "Server Nick"],
      ["500000000000000012", { ...base, id: "500000000000000012", author: { ...base.author, global_name: "Global Name" }, member: { nick: null } }, "Global Name"],
      ["500000000000000013", { ...base, id: "500000000000000013", author: { ...base.author, global_name: null }, member: {} }, "Officer"],
      ["500000000000000014", { ...base, id: "500000000000000014" }, "Officer"],
      ["500000000000000015", { ...base, id: "500000000000000015", author: { ...base.author, global_name: "  " }, member: { nick: " " } }, "Officer"],
    ];

    for (const [id, body] of rows) {
      const response = await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", JSON.stringify(body)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
      assert.notEqual(response.status, 400, id);
    }

    for (const [id, , expected] of rows) {
      assert.equal(f.database.prepare("SELECT requester_tag FROM bot_requests WHERE message_id = ?").get(id)?.requester_tag, expected, id);
    }
  } finally { f.database.close(); }
});

test("a reply to an answer or to the result of a Discord change needs no mention; a reply to a cancelled request or to another channel does", async () => {
  const f = fixture();

  try {
    const seed = (id: string, reply: string, reason: string, state = "gated", channel = CHANNEL) => f.database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id)
      VALUES (?, ?, 'Test', ?, 'earlier', ?, '2026-10-03', ?, ?, ?)`).run(id, OFFICER, channel, NOW, state, reason, reply);

    seed("400000000000000101", "700000000000000101", "answer");
    seed("400000000000000102", "700000000000000102", "discord_admin", "filed");
    seed("400000000000000103", "700000000000000103", "answer", "cancelled");
    seed("400000000000000104", "700000000000000104", "answer", "gated", "300000000000000009");

    const reply = (id: string, to: string, mentioned: boolean) => JSON.stringify({ ...JSON.parse(mention(id)), content: mentioned ? `<@${BOT}> and then?` : "and then?", mentions: mentioned ? [{ id: BOT }] : [], message_reference: { message_id: to } });
    const saved = (id: string) => f.database.prepare("SELECT 1 FROM bot_requests WHERE message_id = ?").get(id) !== undefined;

    for (const [id, to, saves] of [["500000000000000101", "700000000000000101", true], ["500000000000000102", "700000000000000102", true], ["500000000000000103", "700000000000000103", false], ["500000000000000104", "700000000000000104", false], ["500000000000000105", "700000000000000199", false]] as const) {
      await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", reply(id, to, false)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
      assert.equal(saved(id), saves, `${id} without a mention`);
    }

    await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", reply("500000000000000113", "700000000000000103", true)), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
    assert.equal(saved("500000000000000113"), true);
  } finally { f.database.close(); }
});

function cancellable(f: ReturnType<typeof fixture>) {
  f.database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text)
    VALUES ('500000000000000001', ?, 'Test', ?, 'Odd things in the discord channel', ?, '2026-10-03', 'refused', 'needs_clarification', '700000000000000001', 'Which channel?')`).run(OFFICER, CHANNEL, NOW);
}

async function control(f: ReturnType<typeof fixture>, action: string, actorId = OFFICER, id = "600000000000000001", type: 3 | 5 = 3, values = new Map<string, string>()) {
  const row = f.database.prepare("SELECT reply_id FROM bot_requests WHERE message_id = '500000000000000001'").get();

  return runPrepared(f.env, prepareBotRequestComponent({ id, type, actorId, token: "test", channelId: CHANNEL,
    customId: await signCommandId("request", action, "500000000000000001", f.env.FORM_SECRET),
    messageId: String(row?.reply_id), values, selectedValues: [],
  }, { env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } }));
}

test("cancel is for old requests that wait for an answer, and only the requester or the GM can use it", async () => {
  for (const actor of [OFFICER, GM]) {
    const f = fixture();

    try {
      cancellable(f);
      assert.match(JSON.stringify(await (await control(f, "cancel", actor)).json()), /Request cancelled/u);

      const row = f.database.prepare("SELECT state, cancelled_by, cancelled_at FROM bot_requests").get();
      assert.deepEqual({ ...row }, { state: "cancelled", cancelled_by: actor, cancelled_at: NOW });
      assert.deepEqual(f.edits[0], { content: `Request cancelled by <@${actor}>.`, embeds: [], components: [], allowed_mentions: { parse: [] } });
      assert.match(JSON.stringify(await (await control(f, "clarify")).json()), /not valid/u);
      assert.match(JSON.stringify(await (await control(f, "retry")).json()), /not valid/u);
    } finally { f.database.close(); }
  }

  const f = fixture();

  try {
    cancellable(f);
    f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(OUTSIDER);
    assert.match(JSON.stringify(await (await control(f, "cancel", OUTSIDER)).json()), /Only the requester or the GM can cancel this/u);
    f.database.prepare("UPDATE members SET rank = 'gm', left_at = ? WHERE id = ?").run(NOW, OUTSIDER);
    assert.match(JSON.stringify(await (await control(f, "cancel", OUTSIDER)).json()), /Only the requester or the GM can cancel this/u);
    assert.equal(f.edits.length, 0);
  } finally { f.database.close(); }
});

test("cancel retries a failed message edit without changing its audit", async () => {
  const f = fixture();

  try {
    cancellable(f);
    f.failDiscord();
    assert.match(JSON.stringify(await (await control(f, "cancel")).json()), /Request cancelled.*could not be updated/u);
    f.recoverDiscord();
    assert.match(JSON.stringify(await (await control(f, "cancel", GM)).json()), /Request cancelled/u);
    assert.equal(f.database.prepare("SELECT cancelled_by, cancel_edit_done FROM bot_requests").get()?.cancelled_by, OFFICER);
    assert.equal(f.database.prepare("SELECT cancel_edit_done FROM bot_requests").get()?.cancel_edit_done, 1);
  } finally { f.database.close(); }
});

test("a mention in a private thread gets one short line, no request, no run and no saved text", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.setChannelType(12);

  const response = await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention("500000000000000051", GM, "What did we decide?")), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(f.replies.map(reply => reply.content), [`<@${GM}> ${PRIVATE_THREAD_TEXT}`]);
  assert.equal(f.count("bot_requests"), 0);
  assert.equal(f.count("bot_runs"), 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM bot_messages WHERE direction = 'received'").get()?.["n"], 0);
});

test("a private thread of another channel still gets the short line", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.setChannelType(12, "300000000000000099");

  await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention("500000000000000053", GM, "What did we decide?")), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.deepEqual(f.replies.map(reply => reply.content), [`<@${GM}> ${PRIVATE_THREAD_TEXT}`]);
  assert.equal(f.count("bot_requests"), 0);
});

test("a private thread of the officers channel is saved and queued like a public thread", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.setChannelType(12, OFFICERS_CHANNEL);
  const id = "500000000000000054";

  await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention(id, GM, "Why did we wipe on that pull?")), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.notEqual(f.database.prepare("SELECT message_id FROM bot_requests WHERE message_id = ?").get(id), undefined);
  assert.deepEqual(f.queued, [`bot-run:${id}`]);
  assert.ok(!f.replies.some(reply => reply.content.includes(PRIVATE_THREAD_TEXT)));
});

test("a mention whose channel type cannot be read gets no run", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.setChannelType(null);

  await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention("500000000000000052", GM, "What did we decide?")), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  assert.deepEqual(f.replies.map(reply => reply.content), [`<@${GM}> ${CHANNEL_UNREADABLE_TEXT}`]);
  assert.equal(f.count("bot_requests"), 0);
  assert.equal(f.count("bot_runs"), 0);
});

test("normal channels, announcement threads and public threads are saved and queued", async t => {
  for (const [index, type] of [0, 10, 11].entries()) {
    const f = fixture();
    t.after(() => f.database.close());
    f.setChannelType(type);
    const id = `50000000000000006${index}`;

    await runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", mention(id, GM, "Put the raid date on the home page")), f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

    assert.equal(f.channelReads(), 1, `type ${type}`);
    assert.notEqual(f.database.prepare("SELECT message_id FROM bot_requests WHERE message_id = ?").get(id), undefined, `type ${type} saves the request`);
    assert.deepEqual(f.queued, [`bot-run:${id}`], `type ${type} queues the run`);
    assert.ok(!f.replies.some(reply => reply.content.includes(PRIVATE_THREAD_TEXT) || reply.content.includes(CHANNEL_UNREADABLE_TEXT)), `type ${type}`);
  }
});

const FIXER_URL = "https://fixer.example.invalid/synthetic";

const REPORT_ID = "500000000000000071";

function reportPost(id: string, text = "The loot window is empty", mentions: readonly { id: string }[] = []) {
  return { id, guild_id: GUILD, channel_id: CHANNEL, content: text, author: { id: OFFICER, username: "Officer" }, mentions };
}

function reportRig(t: TestContext) {
  const f = fixture();
  const sent: string[] = [];
  let answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 });
  t.after(() => f.database.close());

  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    sent.push(String(init?.body));

    return answer();
  });

  const env = { ...f.env, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };
  const buffer = memoryStorage();
  const clock = { now: Date.parse(NOW) };

  function start() {
    const work: Promise<void>[] = [];

    const standby = new DiscordStandby({ env, storage: buffer.storage, transport: f.transport, clock: () => clock.now, background: item => { work.push(item); },
      connect: () => { throw new Error("The test opens no Gateway session."); } });

    return { standby, drain: async () => { while (work.length > 0) await work.shift(); } };
  }

  const first = start();

  const report = (id: string) => f.database.prepare("SELECT state, owner, lease_until FROM addon_reports WHERE message_id = ?").get(id);

  const buffered = (id: string) => buffer.database.prepare("SELECT status, payload FROM standby_events WHERE message_id = ?").get(id);

  const hook = async (body: ReturnType<typeof reportPost>) => runPrepared(env, prepareDiscordMention(await signed("/hooks/discord-mention", JSON.stringify(body)), env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));

  const deliver = async (message: ReturnType<typeof reportPost>) => {
    const result = await first.standby.handle({ type: "event", message });
    await first.drain();

    return result;
  };

  return { f, env, sent, buffer, clock, first, start, report, buffered, hook, deliver, answer: (next: () => Response | Promise<Response>) => { answer = next; } };
}

test("a member post of the report channel goes from the standby through the hook to the fixer once, and a mention there still starts a request", async t => {
  const r = reportRig(t);

  assert.equal((await r.deliver(reportPost(REPORT_ID))).status, 202);
  assert.equal(r.sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.parse(r.sent[0] ?? "").text), { messageId: REPORT_ID, report: "The loot window is empty", hasAttachments: false });
  assert.equal(JSON.stringify(r.sent).includes(OFFICER), false, "no author ID leaves the Worker");
  assert.equal(r.f.count("bot_requests"), 0, "a report without a mention starts no request");
  assert.equal(r.f.replies.length, 0, "and the Worker posts nothing to Discord");
  assert.equal(r.report(REPORT_ID)?.state, "sent");
  assert.equal(r.buffered(REPORT_ID), undefined, "an untagged report takes no mention slot");
  assert.equal(r.buffered(`report:${REPORT_ID}`)?.payload, "", "a finished row keeps no text");

  const mentioned = "500000000000000072";
  await r.deliver(reportPost(mentioned, `<@${BOT}> what is Work Orders`, [{ id: BOT }]));
  assert.equal(r.sent.length, 2, "a mention in the report channel is also a report");
  assert.equal(r.f.count("bot_requests"), 1, "and it also starts one request");

  await r.deliver(reportPost("500000000000000073", "The timer stays at 10."));
  assert.equal(r.sent.length, 3, "a second member post is a second report");

  const elsewhere = { ...reportPost("500000000000000074"), channel_id: OFFICERS_CHANNEL };
  await r.deliver(elsewhere);
  assert.equal(r.sent.length, 3, "a post of another channel sends no report");
  assert.equal(r.buffered(`report:${elsewhere.id}`), undefined, "and keeps no report row");
});

test("one post that two relays and the cloud session all deliver, at the same time, is one report", async t => {
  const r = reportRig(t);
  r.answer(() => new Promise<Response>(resolve => { setTimeout(() => { resolve(new Response(null, { status: 204 })); }, 20); }));
  const post = reportPost(REPORT_ID);

  const results = await Promise.all([r.hook(post), r.first.standby.handle({ type: "event", message: post }), r.first.standby.handle({ type: "event", message: post }), r.hook(post)]);
  await r.first.drain();

  assert.deepEqual(results.map(result => result.status), [200, 202, 202, 200]);
  assert.equal(r.sent.length, 1);
  assert.equal(r.report(REPORT_ID)?.state, "sent");

  const again = r.start();
  r.clock.now += 400_000;
  await again.standby.tick();
  await again.drain();
  await r.hook(post);
  assert.equal(r.sent.length, 1, "nothing is sent a second time");
});

test("a fixer outage never stops a mention, an answer or the relay's queue, and the report is sent when the fixer is back", async t => {
  const r = reportRig(t);
  r.answer(() => new Response(null, { status: 503 }));
  const mentioned = reportPost("500000000000000072", `<@${BOT}> what is Work Orders`, [{ id: BOT }]);

  assert.equal((await r.hook(reportPost(REPORT_ID))).status, 200, "the direct hook never returns the fixer's 503");
  assert.equal((await r.hook(mentioned)).status, 200);
  assert.equal(r.f.count("bot_requests"), 1, "the mention in the report channel runs during the outage");
  assert.equal(r.sent.length, 0, "the direct hook does not send reports");

  await r.deliver(reportPost(REPORT_ID));
  await r.deliver(mentioned);
  assert.equal(r.buffered(mentioned.id)?.status, "done", "the mention row of the buffer is done while the report waits");
  assert.equal(r.buffered(`report:${REPORT_ID}`)?.status, "pending");
  assert.notEqual(r.buffered(`report:${REPORT_ID}`)?.payload, "");
  assert.equal(r.f.count("bot_requests"), 1);
  assert.equal(r.f.count("bot_runs"), 1, "one run, from the one message");
  assert.equal(r.sent.length, 2, "one try for each report");

  for (const wait of [10_000, 20_000, 40_000]) {
    r.clock.now += wait;
    await r.first.standby.tick();
    await r.first.drain();
  }

  assert.ok(r.sent.length > 2, "the buffer tries again");
  assert.equal(r.report(REPORT_ID)?.state, "pending");
  assert.equal(r.report(REPORT_ID)?.owner, null, "a failed try releases its claim");

  r.answer(() => new Response(null, { status: 204 }));
  r.clock.now += 300_000;
  await r.first.standby.tick();
  await r.first.drain();
  assert.equal(r.report(REPORT_ID)?.state, "sent");
  assert.equal(r.buffered(`report:${REPORT_ID}`)?.status, "done");
  const total = r.sent.length;
  r.clock.now += 600_000;
  await r.first.standby.tick();
  await r.first.drain();
  assert.equal(r.sent.length, total, "a sent report is not sent again");
});

test("a refusal that no later try can fix stops the report and leaves the mention alone", async t => {
  const r = reportRig(t);
  r.answer(() => new Response(null, { status: 404 }));
  const mentioned = reportPost("500000000000000072", `<@${BOT}> what is Work Orders`, [{ id: BOT }]);

  await r.deliver(mentioned);
  assert.equal(r.sent.length, 1);
  assert.equal(r.report(mentioned.id)?.state, "failed");
  assert.deepEqual([r.buffered(mentioned.id)?.status, r.buffered(`report:${mentioned.id}`)?.status], ["done", "rejected"]);
  assert.equal(r.buffered(`report:${mentioned.id}`)?.payload, "");
  assert.equal(r.f.count("bot_requests"), 1, "the request is saved");

  r.clock.now += 3_600_000;
  await r.first.standby.tick();
  await r.first.drain();
  assert.equal(r.sent.length, 1, "no retry of a permanent refusal");

  const bad = reportPost("500000000000000075");
  r.answer(() => new Response(null, { status: 204 }));
  Object.assign(r.env, { INCIDENT_FIXER_WEBHOOK_URL: "http://fixer.example.invalid/synthetic" });
  await r.deliver(bad);
  assert.equal(r.sent.length, 1, "an invalid fixer URL sends nothing");
  assert.equal(r.report(bad.id)?.state, "failed");
  assert.equal(r.buffered(`report:${bad.id}`)?.status, "rejected");
});

test("an abandoned claim is taken over after its lease, and a report that stays unsent for a day expires and is pruned", async t => {
  const r = reportRig(t);
  const hung = deferred<Response>();
  const answers = [hung.promise];
  r.answer(() => answers.shift() ?? Promise.resolve(new Response(null, { status: 204 })));

  await r.first.standby.handle({ type: "event", message: reportPost(REPORT_ID) });
  await new Promise(resolve => { setTimeout(resolve, 20); });
  assert.equal(r.sent.length, 1, "the first object started the send, and then it is evicted");
  assert.equal(r.report(REPORT_ID)?.state, "pending");
  assert.notEqual(r.report(REPORT_ID)?.owner, null);

  const second = r.start();
  r.clock.now += 10_000;
  await second.standby.tick();
  await second.drain();
  assert.equal(r.sent.length, 1, "the buffer claim and the lease have not ended");

  r.clock.now += CLAIM_MS;
  await second.standby.tick();
  await second.drain();
  assert.equal(r.sent.length, 2, "the next object takes the abandoned report");
  assert.equal(r.report(REPORT_ID)?.state, "sent");
  assert.equal(r.buffered(`report:${REPORT_ID}`)?.status, "done");

  r.answer(() => new Response(null, { status: 503 }));
  const stuck = reportPost("500000000000000076");
  await second.standby.handle({ type: "event", message: stuck });
  await second.drain();
  r.clock.now += EXPIRE_MS + 1;
  await second.standby.tick();
  await second.drain();
  assert.equal(r.buffered(`report:${stuck.id}`)?.status, "expired");
  assert.equal(r.buffered(`report:${stuck.id}`)?.payload, "", "an expired report keeps no text");
  const total = r.sent.length;
  r.clock.now += 600_000;
  await second.standby.tick();
  await second.drain();
  assert.equal(r.sent.length, total, "an expired report is not tried again");

  await run(r.env.DB, pruneBotHistory(new Date(r.clock.now + 7 * 86_400_000).toISOString()));
  assert.equal(r.f.count("addon_reports"), 0, "the rows are pruned after seven days");
});

test("a blocked report and a full report buffer do not delay a new mention", async t => {
  const r = reportRig(t);
  r.env.DISCORD_ADDON_REPORT_CHANNEL_ID = OFFICERS_CHANNEL;
  const report = (id: string, text?: string, mentions?: readonly { id: string }[]) => ({ ...reportPost(id, text, mentions), channel_id: OFFICERS_CHANNEL });
  const hung = deferred<Response>();
  r.answer(() => hung.promise);
  const add = (message: ReturnType<typeof reportPost>) => r.first.standby.handle({ type: "event", message });
  const enqueue = r.buffer.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, received_at) VALUES (?, '{}', 'cloud', 'pending', ?, ?)");

  try {
    for (let i = 0; i < 5; i++) await add(report(String(BigInt(REPORT_ID) + BigInt(i))));

    for (let i = 5; i < REPORT_LIMIT; i++) enqueue.run(`report:${i}`, r.clock.now + 60_000, r.clock.now);
    const inChannel = report("500000000000000092", `<@${BOT}> help`, [{ id: BOT }]);
    assert.deepEqual(await add(inChannel), { status: 503, body: { error: "buffer_full" } });
    assert.equal(r.buffered(inChannel.id), undefined);
    assert.equal(r.buffered(`report:${inChannel.id}`), undefined);

    const elsewhere = reportPost("500000000000000093", `<@${BOT}> help`, [{ id: BOT }]);
    assert.equal((await add(elsewhere)).status, 202);

    for (let i = 0; i < 100 && !r.f.count("bot_requests"); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(r.f.count("bot_requests"), 1);
    assert.equal(r.sent.length, 1);
  } finally {
    hung.resolve(new Response(null, { status: 204 }));
    await r.first.drain();
  }
});

test("a DM waits for a retry when Discord cannot confirm the channel, and only a confirmed other channel drops it", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  let channel = () => Response.json({ message: "Service Unavailable" }, { status: 500 });

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path === `/api/v10/guilds/${GUILD}/members/${OFFICER}`) return Response.json({ user: { id: OFFICER } });

    if (path === `/api/v10/channels/${CHANNEL}`) return channel();

    return f.transport(input, init);
  };

  const body = JSON.stringify({ ...JSON.parse(mention()), guild_id: undefined });

  const receive = async () => runPrepared(f.env, prepareDiscordMention(await signed("/hooks/discord-mention", body), f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));

  assert.equal((await receive()).status, 503);
  channel = () => Response.json({ message: "Unknown Channel" }, { status: 404 });
  assert.deepEqual(await (await receive()).json(), { ignored: true });
  channel = () => Response.json({ id: CHANNEL, type: 1, recipients: [{ id: OFFICER }] });
  assert.deepEqual(await (await receive()).json(), { accepted: true });
  assert.equal(f.count("bot_requests"), 1);
});
