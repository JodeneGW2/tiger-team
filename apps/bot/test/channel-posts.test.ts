import { migrate, migrateBefore } from "./core/migrations.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, hasPostMarker, withHiddenMarker } from "@tiger/core/discord";
import { countD1, openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { ChannelPostDrafts, MAX_TEXT, postToChannelAction, type ChannelPostDraftJobs } from "../src/capabilities/channel-posts.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import {
  CHANNEL_POST_LEASE_MS,
  channelPostMarker,
  channelPostTools,
  classifyChannelAudience,
  prepareChannelPostComponent,
  readChannelAudience,
  resolveChannelAudience,
  runChannelPostMaintenance,
  type ChannelPostEnv,
} from "../src/channel-posts.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { D1Failed } from "../src/stores/d1.ts";
import type { CommandComponentInput } from "../src/command-context.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { nonceFor } from "../src/nonce.ts";
import { run as runEffect, type WithDb, runPrepared, invokeCapability as invoke, runCapability, runFake, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const BOT = "100000000000000001";

const GUILD = "200000000000000001";

const MEMBER_ROLE = "820000000000000001";

const OFFICER_ROLE = "820000000000000002";

const GM_ROLE = "820000000000000003";

const REQUEST_CHANNEL = "300000000000000100";

const GENERAL = "300000000000000101";

const PROFESSIONS = "300000000000000102";

const OFFICER_CHAT = "300000000000000103";

const HIDDEN = "300000000000000104";

const READ_ONLY = "300000000000000105";

const BOT_LOG = "300000000000000106";

const STAFF_CATEGORY = "300000000000000107";

const STAFF_LOUNGE = "300000000000000108";

const PRIVATE_THREAD = "300000000000000110";

const OFFICER_THREAD = "300000000000000116";

const DIRECT = "300000000000000111";

const MEMBERS_ONLY = "300000000000000113";

const MEMBER_PRIVATE_ROOM = "300000000000000114";

const VOICE_CHANNEL = "300000000000000115";

const GM = "900000000000000001";

const OFFICER = "900000000000000002";

const MEMBER = "900000000000000003";

const OTHER = "900000000000000004";

const DEPARTED = "900000000000000006";

const SECRET = "synthetic-channel-post-form-secret-32";

const NOW = "2026-12-05T18:00:00.000Z";

const VIEW = 1n << 10n;

const SEND = 1n << 11n;

const HISTORY = 1n << 16n;

const deny = (id: string, bits: bigint, type: 0 | 1 = 0) => ({ id, type, allow: "0", deny: String(bits) });

const allow = (id: string, bits: bigint, type: 0 | 1 = 0) => ({ id, type, allow: String(bits), deny: "0" });

const CHANNELS = [
  { id: REQUEST_CHANNEL, type: 0, name: "general-chat" },
  { id: GENERAL, type: 0, name: "general" },
  { id: PROFESSIONS, type: 0, name: "🌿・professions" },
  { id: OFFICER_CHAT, type: 0, name: "officer-chat", permission_overwrites: [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(GM_ROLE, VIEW)] },
  { id: HIDDEN, type: 0, name: "raid-team", permission_overwrites: [deny(GUILD, VIEW), deny(MEMBER_ROLE, VIEW)] },
  { id: READ_ONLY, type: 0, name: "announcements", permission_overwrites: [deny(GUILD, SEND)] },
  { id: BOT_LOG, type: 0, name: "bot-stuff" },
  { id: STAFF_CATEGORY, type: 4, name: "Staff" },
  { id: STAFF_LOUNGE, type: 0, name: "lounge", parent_id: STAFF_CATEGORY },
  { id: MEMBERS_ONLY, type: 0, name: "members-only", permission_overwrites: [deny(GUILD, VIEW), allow(MEMBER_ROLE, VIEW), allow(OFFICER_ROLE, VIEW), allow(GM_ROLE, VIEW)] },
  { id: MEMBER_PRIVATE_ROOM, type: 0, name: "healer-room", permission_overwrites: [deny(GUILD, VIEW), allow(MEMBER, VIEW | SEND, 1), allow(OFFICER_ROLE, VIEW)] },
  { id: VOICE_CHANNEL, type: 2, name: "voice-lounge" },
];

const sentSchema = Schema.Struct({
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))),
  components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) }))),
  allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
  nonce: Schema.optional(Schema.String),
  enforce_nonce: Schema.optional(Schema.Boolean),
});

const decodeSent = Schema.decodeUnknownSync(sentSchema);

const decodeToolResult = Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), id: Schema.optional(Schema.Finite), channel: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }));

const decodeOptionalDataContent = Schema.decodeUnknownSync(Schema.Struct({ data: looseStruct({ content: Schema.optional(Schema.String) }) }));

const decodeDataContent = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }));

type Sent = typeof sentSchema.Type;

function shiftIso(iso: string, deltaMs: number): string {
  return new Date(Date.parse(iso) + deltaMs).toISOString();
}

function discord() {
  const posts: { readonly channel: string; readonly body: Sent; readonly status: number; readonly messageId?: string }[] = [];
  const history: { readonly id: string; readonly channel_id: string; readonly content: string; readonly author: { readonly id: string } }[] = [];
  const edits: { readonly message: string; readonly body: Sent }[] = [];
  const historyRequests: { readonly channel: string; readonly after: string | null; readonly limit: string | null }[] = [];
  const channelOverwrites = new Map<string, { readonly id: string; readonly type: number; readonly allow: string; readonly deny: string }[]>();
  const nextPostStatuses: number[] = [];
  const nextPatchStatuses: number[] = [];
  const nextPostHandlers: ((channel: string, body: Sent, allocateId: () => string) => Promise<Response> | Response)[] = [];
  const nextHistoryHandlers: ((channel: string, after: string | null, limit: string | null) => Promise<Response> | Response)[] = [];
  let dedupeNonces = true;
  let next = 840_000_000_000_000_000n;
  const allocateId = () => String(++next);

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === `/guilds/${GUILD}/channels`) {
      return Response.json(CHANNELS.map(channel => ({
        ...channel,
        permission_overwrites: channelOverwrites.get(channel.id) ?? ("permission_overwrites" in channel ? channel.permission_overwrites : undefined),
      })));
    }

    if (method === "GET" && path === `/guilds/${GUILD}/roles`) {
      return Response.json([
        { id: GUILD, permissions: String(VIEW | SEND | HISTORY) },
        { id: MEMBER_ROLE, permissions: "0" },
        { id: OFFICER_ROLE, permissions: "0" },
        { id: GM_ROLE, permissions: "0" },
      ]);
    }

    if (method === "GET" && path.startsWith(`/guilds/${GUILD}/members/`)) {
      const id = path.split("/").at(-1);

      const rolesOf = () => {
        if (id === GM) return [GM_ROLE];

        if (id === OFFICER) return [OFFICER_ROLE];

        return id === DEPARTED ? [] : [MEMBER_ROLE];
      };

      const roles = rolesOf();

      return Response.json({ user: { id }, roles });
    }

    if (method === "GET" && path === `/guilds/${GUILD}`) return Response.json({ owner_id: GM });

    if (method === "GET" && /^\/channels\/\d+\/messages$/u.test(path)) {
      const channel = path.split("/")[2] ?? "";
      const after = url.searchParams.get("after");
      const limit = url.searchParams.get("limit");
      historyRequests.push({ channel, after, limit });
      const handler = nextHistoryHandlers.shift();

      if (handler !== undefined) return handler(channel, after, limit);
      const max = limit === null ? 100 : Number(limit);

      const matched = after === null
        ? history
          .filter(message => message.channel_id === channel)
          .sort((left, right) => (BigInt(right.id) < BigInt(left.id) ? -1 : BigInt(right.id) > BigInt(left.id) ? 1 : 0))
          .slice(0, max)
        : history
          .filter(message => message.channel_id === channel && BigInt(message.id) > BigInt(after))
          .sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : BigInt(left.id) > BigInt(right.id) ? 1 : 0))
          .slice(0, max);

      return Response.json(matched);
    }

    if (method === "GET" && path === `/channels/${PRIVATE_THREAD}`) return Response.json({ type: 12, guild_id: GUILD, parent_id: REQUEST_CHANNEL });

    if (method === "GET" && path === `/channels/${OFFICER_THREAD}`) return Response.json({ type: 12, guild_id: GUILD, parent_id: OFFICER_CHAT });

    if (method === "GET" && path === `/channels/${DIRECT}`) return Response.json({ type: 1 });

    if (method === "GET" && /^\/channels\/\d+$/u.test(path)) {
      const id = path.split("/")[2] ?? "";
      const channel = CHANNELS.find(item => item.id === id);

      if (channel !== undefined) {
        return Response.json({
          ...channel,
          guild_id: GUILD,
          permission_overwrites: channelOverwrites.get(id) ?? ("permission_overwrites" in channel ? channel.permission_overwrites : []),
        });
      }
    }

    if (method === "POST" && /^\/channels\/\d+\/messages$/u.test(path)) {
      const channel = path.split("/")[2] ?? "";
      const body = decodeSent(JSON.parse(String(init?.body)));
      const handler = nextPostHandlers.shift();

      if (handler !== undefined) return handler(channel, body, allocateId);
      const forcedStatus = nextPostStatuses.shift();

      if (forcedStatus !== undefined) {
        posts.push({ channel, body, status: forcedStatus });

        return new Response(JSON.stringify({ message: `HTTP ${forcedStatus}` }), { status: forcedStatus, headers: { "Content-Type": "application/json" } });
      }

      const previous = dedupeNonces && body.enforce_nonce && body.nonce !== undefined
        ? posts.find(post => post.status === 200 && post.body.nonce === body.nonce)
        : undefined;

      const messageId = previous?.messageId ?? allocateId();
      posts.push({ channel, body, status: 200, messageId });

      if (previous === undefined) history.push({ id: messageId, channel_id: channel, content: body.content ?? "", author: { id: BOT } });

      return Response.json({ id: messageId });
    }

    if (method === "PATCH" && path.startsWith("/channels/")) {
      const forced = nextPatchStatuses.shift();

      if (forced !== undefined) return new Response(null, { status: forced });
      edits.push({ message: path.split("/").at(-1) ?? "", body: decodeSent(JSON.parse(String(init?.body))) });

      return Response.json({ id: path.split("/").at(-1) });
    }

    throw new Error(`Unexpected request ${method} ${path}`);
  };

  return {
    transport,
    posts,
    history,
    edits,
    historyRequests,
    channelOverwrites,
    nextPostStatuses,
    nextPatchStatuses,
    nextPostHandlers,
    nextHistoryHandlers,
    setDedupeNonces(enabled: boolean) { dedupeNonces = enabled; },
  };
}

function open() {
  const { database, d1 } = openMigratedDatabase();

  for (const [id, rank] of [[GM, "gm"], [OFFICER, "officer"], [MEMBER, "raider"], [OTHER, "raider"]] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, `Name${id.slice(-1)}`, rank, "2026-01-01T00:00:00Z");
  }

  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DIRECT, OFFICER, NOW);

  const fake = discord();
  const env: WithDb<ChannelPostEnv> = { DB: d1, DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, DISCORD_GM_ROLE_ID: GM_ROLE, DISCORD_RANK_ROLE_IDS: JSON.stringify({ member: MEMBER_ROLE, officer: OFFICER_ROLE, gm: GM_ROLE }) };
  let calls = 0;

  const tool = async (
    requester: string,
    args: { readonly channel: string; readonly text: string; readonly pingEveryone?: boolean },
    ledger = new PrivacyLedger(),
    channelId = REQUEST_CHANNEL,
    options?: { readonly requestId?: string; readonly callId?: string | null; readonly formSecret?: string | undefined },
  ) => {
    calls += 1;
    const toolEnv = options !== undefined && "formSecret" in options ? { ...env, FORM_SECRET: options.formSecret } : env;

    const [found] = effectTools(env, channelPostTools(toolEnv, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), { requester, requestId: options?.requestId ?? `70000000000000010${calls}`, channelId, now: NOW, ledger }));

    assert.ok(found);
    const call = options?.callId === null ? undefined : { id: options?.callId ?? `call-${calls}` };

    return decodeToolResult(JSON.parse(await runPure(found.run(JSON.stringify(args), call))));
  };

  const press = async (actorId: string, label: "Post" | "Edit" | "Discard", channelId = REQUEST_CHANNEL) => {
    const preview = fake.posts.findLast(post => post.channel === channelId);
    const edited = fake.edits.findLast(edit => edit.message === preview?.messageId)?.body;
    const card = edited?.components?.[0] === undefined ? preview?.body : edited;
    const customId = card?.components?.[0]?.components.find(button => button.label === label)?.custom_id;

    assert.ok(customId, label);
    const input: CommandComponentInput = { id: "1", type: 3, actorId, token: "t", channelId, customId, values: new Map(), selectedValues: [], messageId: null };
    const response = await runPrepared(env, prepareChannelPostComponent(input, { env, transport: withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), now: NOW }));

    assert.ok(response);

    return decodeOptionalDataContent(await response.json()).data.content ?? "";
  };

  const status = () => database.prepare("SELECT status FROM channel_posts ORDER BY id DESC LIMIT 1").get()?.["status"];

  return { database, d1, env, fake, tool, press, status };
}

const herbs = { channel: "professions", text: "Herb call-out for flasks: 40 Felweed and 20 Terocone. Please deposit them in the gbank." };

const PREVIEW_MESSAGE = "The preview is in this chat with Post, Edit and Discard buttons. Nothing is posted until an officer presses Post.";

test("post_to_channel is an officer write in the registry", () => {
  assert.partialDeepStrictEqual(AGENT_TOOLS.post_to_channel, { access: "write", who: "officer", where: "anywhere", private: false });
});

test("postToChannelAction.contract keeps exact metadata, schema key order, and catalog definition", () => {
  const { contract } = postToChannelAction;

  const expectedParameters = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      channel: { type: "string", minLength: 1, maxLength: 100 },
      text: { type: "string", minLength: 1, maxLength: MAX_TEXT },
      pingEveryone: { type: "boolean" },
    },
    required: ["channel", "text"],
    additionalProperties: false,
  };

  assert.equal(contract.name, "post_to_channel");
  assert.partialDeepStrictEqual(contract.access, { access: "write", who: "officer", where: "anywhere", private: false });
  assert.deepEqual(contract.annotations, { readOnly: false });
  assert.deepEqual(contract.parameters, expectedParameters);

  const definition = toolDefinition(contract);

  assert.equal(agentToolDefinitions("member").some(item => item.function.name === "post_to_channel"), false);
  const entry = agentToolDefinitions("officer").find(item => item.function.name === "post_to_channel");
  assert.ok(entry !== undefined);
  assert.equal(entry.function.description.startsWith(definition.function.description), true);
});

const UUID = /^[0-9a-f-]{36}$/u;

function unexpected(): never {
  return assert.fail("The action called a job before the required check.");
}

function draftServices(over: Partial<ChannelPostDraftJobs> = {}, callId?: string): Context.Context<ChannelPostDrafts> {
  return Context.make(ChannelPostDrafts, {
    configured: true,
    callId,
    officer: () => Effect.succeed(true),
    target: () => Effect.succeed({ ok: true, channel: { id: PROFESSIONS, name: "professions" }, audience: "public" }),
    privacyClass: () => undefined,
    previewAudience: () => Effect.succeed("dm"),
    saveAndPreview: unexpected,
    ...over,
  });
}

test("channelPostTools is lazy at construction and keeps the post_to_channel definition", async () => {
  const built = effectTools({ prepare: unexpected, batch: unexpected }, channelPostTools(
    {
      get DISCORD_BOT_TOKEN(): string { return unexpected(); },
      get DISCORD_APPLICATION_ID(): string { return unexpected(); },
      get DISCORD_GUILD_ID(): string { return unexpected(); },
      get FORM_SECRET(): string | undefined { return unexpected(); },
    },
    withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()),
    {
      get requester(): string { return unexpected(); },
      get requestId(): string { return unexpected(); },
      get channelId(): string { return unexpected(); },
      get now(): string { return unexpected(); },
      get ledger(): PrivacyLedger { return unexpected(); },
    },
  ));

  assert.equal(built.length, 1);
});

test("postToChannelAction enforces checks, call IDs, the preview location, and defects through run, runEffect, invoke, and chatTool", async () => {
  const unconfigured = Context.make(ChannelPostDrafts, { configured: false });
  assert.deepEqual(
    await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, unconfigured),
    Result.fail({ error: "The post buttons are not set up. Nothing was drafted." }),
  );
  assert.deepEqual(
    await invoke(postToChannelAction, { channel: "professions", text: "Hello" }, unconfigured),
    { error: "The post buttons are not set up. Nothing was drafted." },
  );

  const neverCalled = draftServices({ officer: unexpected, target: unexpected });

  for (const bad of [
    {},
    { channel: "   ", text: "Hello" },
    { channel: "x".repeat(101), text: "Hello" },
    { channel: "professions", text: "   " },
    { channel: "professions", text: "x".repeat(MAX_TEXT + 1) },
    { channel: "professions", text: "Hello", pingEveryone: null },
    { channel: "professions", text: "Hello", extra: true },
    { channel: "professions", text: "Hello", ["__proto__"]: {} },
  ]) {
    const viaRun = await runCapability(postToChannelAction, bad, neverCalled);

    assert.ok(Result.isFailure(viaRun) && viaRun.failure instanceof InvalidInput, JSON.stringify(bad));
    assert.equal(viaRun.failure.capability, "post_to_channel");
  }

  assert.deepEqual(
    await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, draftServices({ officer: () => Effect.succeed(false), target: unexpected })),
    Result.fail({ error: "Only an officer can ask me to post in a channel. Nothing was drafted." }),
  );

  assert.deepEqual(
    await runCapability(postToChannelAction, { channel: "missing", text: "Hello" }, draftServices({ target: () => Effect.succeed({ ok: false, reason: "No such channel." }) })),
    Result.fail({ error: "No such channel. Nothing was drafted." }),
  );

  const officerRecords = "This chat read officer records, so I can't show the preview here. Ask me in a DM or an officers channel. Nothing was drafted.";

  for (const preview of ["public", "members"] as const) {
    assert.deepEqual(
      await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, draftServices({ privacyClass: () => "officer", previewAudience: () => Effect.succeed(preview) })),
      Result.fail({ error: officerRecords }),
    );
  }

  for (const [privacyClass, preview] of [["member", "public"], ["officer", "officers"], ["officer", "dm"]] as const) {
    const reply = await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, draftServices({
      privacyClass: () => privacyClass,
      previewAudience: () => Effect.succeed(preview),
      saveAndPreview: () => Effect.succeed({ outcome: "shown", id: 7 }),
    }));

    assert.ok(Result.isSuccess(reply), `${privacyClass} records, ${preview} chat`);
  }

  assert.deepEqual(
    await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, draftServices({ saveAndPreview: () => Effect.succeed({ outcome: "save_failed" }) })),
    Result.fail({ error: "The draft could not be saved. Nothing was drafted." }),
  );
  assert.deepEqual(
    await runCapability(postToChannelAction, { channel: "professions", text: "Hello" }, draftServices({ saveAndPreview: () => Effect.succeed({ outcome: "preview_refused" }) })),
    Result.fail({ error: "I can't show the preview in this chat. The draft is saved but nothing was posted." }),
  );

  const recorded: { readonly callId: string; readonly channel: string; readonly text: string; readonly ping: boolean; readonly audience: string }[] = [];
  const wantedSeen: string[] = [];

  const capture: Partial<ChannelPostDraftJobs> = {
    officer: () => Effect.succeed(true),
    target: wanted => {
      wantedSeen.push(wanted);

      return Effect.succeed({ ok: true, channel: { id: PROFESSIONS, name: "professions" }, audience: "public" });
    },
    saveAndPreview: (callId, channel, text, ping, audience) => {
      recorded.push({ callId, channel, text, ping, audience });

      return Effect.succeed({ outcome: "shown", id: 42 });
    },
  };

  await runCapability(postToChannelAction, { channel: "professions", text: "Ping", pingEveryone: true }, draftServices(capture));
  const projected = chatTool(postToChannelAction, call => draftServices(capture, call?.id));
  await runFake(projected.run(JSON.stringify({ channel: "professions", text: "Via chat" }), { id: "chat-1" }));
  await runFake(projected.run(JSON.stringify({ channel: "professions", text: "Generated" })));

  assert.deepEqual(wantedSeen, ["professions", "professions", "professions"]);
  assert.equal(recorded[0]?.ping, true);
  assert.match(recorded[0]?.callId ?? "", UUID);
  assert.equal(recorded[1]?.callId, "chat-1");
  assert.match(recorded[2]?.callId ?? "", UUID);
  assert.notEqual(recorded[0]?.callId, recorded[2]?.callId);

  const defect = new Error("channel-post-defect");
  const broken = draftServices({ saveAndPreview: () => Effect.die(defect) });
  await assert.rejects(runCapability(postToChannelAction, { channel: "professions", text: "Boom" }, broken), caught => caught === defect);
  await assert.rejects(runFake(chatTool(postToChannelAction, broken).run(JSON.stringify({ channel: "professions", text: "Boom" }))), caught => caught === defect);
});

test("an allowed channel gets a preview, and Post by the requester posts it once with no pings", async t => {
  const run = open();
  t.after(() => run.database.close());

  const result = await run.tool(OFFICER, herbs);

  assert.equal(result.outcome, "preview");
  const preview = run.fake.posts.at(-1);
  assert.equal(preview?.channel, REQUEST_CHANNEL, "the preview is in the chat of the request, not in the target");
  assert.match(preview?.body.content ?? "", new RegExp(`Draft for <#${PROFESSIONS}>`, "u"));
  assert.equal(preview?.body.embeds?.[0]?.description, herbs.text);
  assert.deepEqual(preview?.body.components?.[0]?.components.map(button => button.label), ["Post", "Edit", "Discard"]);
  assert.deepEqual(preview?.body.allowed_mentions.parse, []);

  assert.equal(await run.press(OFFICER, "Post"), `Posted in <#${PROFESSIONS}>.`);
  const posted = run.fake.posts.filter(post => post.channel === PROFESSIONS);
  assert.equal(posted.length, 1);
  assert.ok(result.id !== undefined);
  assert.equal(posted[0]?.body.content, withHiddenMarker({ content: herbs.text }, channelPostMarker(result.id)).content);
  assert.equal(hasPostMarker({ id: posted[0]?.messageId ?? "", content: posted[0]?.body.content ?? "" }, channelPostMarker(result.id)), true);
  assert.deepEqual(posted[0]?.body.allowed_mentions.parse, []);
  assert.equal(run.status(), "posted");
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /^Posted in/u, "the preview loses its buttons");

  const log = String(run.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'channel-post:%'").get()?.["line"]);
  assert.match(log, new RegExp(`<#${PROFESSIONS}>`, "u"), "the audit line names the channel");
  assert.equal(log.includes("Felweed"), false, "the audit line never holds the text");

  assert.equal(await run.press(OFFICER, "Post"), "This post is closed already. Ask me again if you need a new one.");
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1, "a second press posts nothing");
});

test("private channels follow requester view and send permissions rather than names or configured ids", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.equal((await run.tool(OFFICER, { ...herbs, channel: "officer-chat" }, new PrivacyLedger(), OFFICER_CHAT)).outcome, "preview");
  assert.match((await run.tool(OFFICER, { ...herbs, channel: "officer-chat" }, new PrivacyLedger(), REQUEST_CHANNEL)).error ?? "", /preview/u);
  assert.equal((await run.tool(OFFICER, { ...herbs, channel: `<#${BOT_LOG}>` })).outcome, "preview");
  assert.equal((await run.tool(OFFICER, { ...herbs, channel: "lounge" })).outcome, "preview");
  assert.match((await run.tool(OFFICER, { ...herbs, channel: HIDDEN }, new PrivacyLedger(), DIRECT)).error ?? "", /You can't send messages in #raid-team, so I can't post there for you\. Nothing was drafted\./u);
  assert.equal((await run.tool(GM, { ...herbs, channel: HIDDEN }, new PrivacyLedger(), DIRECT)).outcome, "preview");
  assert.match((await run.tool(MEMBER, { ...herbs, channel: "officer-chat" })).error ?? "", /Only an officer/u);
});

test("a requester who can't send messages in the channel is refused", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.match((await run.tool(OFFICER, { ...herbs, channel: "announcements" })).error ?? "", /You can't send messages in #announcements/u);
  assert.equal(run.fake.posts.length, 0);
});

test("only an officer can press the buttons", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.equal((await run.tool(OFFICER, herbs)).outcome, "preview");
  assert.equal(await run.press(OTHER, "Post"), "Only an officer can decide on this post.");
  assert.equal(await run.press(OTHER, "Discard"), "Only an officer can decide on this post.");
  assert.equal(run.status(), "draft");
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);

  assert.equal(await run.press(GM, "Discard"), "Discarded.");
  assert.equal(run.status(), "discarded");
});

test("mentions are suppressed unless an officer asks for @everyone", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.match((await run.tool(MEMBER, { ...herbs, pingEveryone: true })).error ?? "", /Only an officer/u);

  assert.equal((await run.tool(OFFICER, { channel: "general", text: "@everyone <@&820000000000000001> herbs please" })).outcome, "preview");
  await run.press(OFFICER, "Post");
  assert.deepEqual(run.fake.posts.findLast(post => post.channel === GENERAL)?.body.allowed_mentions.parse, [], "a post without pingEveryone pings nobody, whatever the text says");

  assert.equal((await run.tool(OFFICER, { channel: "general", text: "@everyone raid starts 15 minutes late", pingEveryone: true })).outcome, "preview");
  await run.press(OFFICER, "Post");
  assert.deepEqual(run.fake.posts.findLast(post => post.channel === GENERAL)?.body.allowed_mentions.parse, ["everyone"]);
});

test("members are refused post_to_channel and officers have no daily limit", async t => {
  const run = open();
  t.after(() => run.database.close());

  for (let index = 0; index < 10; index += 1) {
    run.database.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, created_at, decided_at) VALUES (?, ?, ?, ?, 'x', 'posted', ?, ?, ?)")
      .run(`old-officer-${index}`, "c", OFFICER, GENERAL, REQUEST_CHANNEL, NOW, "2026-12-05T10:00:00.000Z");
  }

  assert.match((await run.tool(MEMBER, herbs)).error ?? "", /Only an officer/u);
  assert.equal((await run.tool(OFFICER, herbs)).outcome, "preview");
  assert.equal(run.fake.posts.filter(post => post.channel === REQUEST_CHANNEL).length, 1);

  assert.equal(await run.press(MEMBER, "Post"), "Only an officer can decide on this post.");
  assert.equal(run.status(), "draft");
});

test("ordinary words after a roster read preview and post", async t => {
  const run = open();
  t.after(() => run.database.close());
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ name: "Tanks Healers", character: "Room", text: "There's room for tanks and healers on Wednesday." }), "member");
  const text = "We need tanks and healers, there's room";

  assert.equal((await run.tool(OFFICER, { channel: "professions", text }, ledger)).outcome, "preview");
  assert.equal(await run.press(OFFICER, "Post"), `Posted in <#${PROFESSIONS}>.`);
  assert.match(run.fake.posts.findLast(post => post.channel === PROFESSIONS)?.body.content ?? "", /We need tanks and healers, there's room/u);
});

test("Edit saves new text, and Post sends the edited text", async t => {
  const run = open();
  t.after(() => run.database.close());

  const edited = await run.tool(OFFICER, herbs);
  assert.equal(edited.outcome, "preview");
  assert.ok(edited.id !== undefined);
  const editButtonId = run.fake.posts.at(-1)?.body.components?.[0]?.components.find(button => button.label === "Edit")?.custom_id ?? "";
  const modalResponse = await runPrepared(run.env, prepareChannelPostComponent({ id: "1", type: 3, actorId: OFFICER, token: "t", channelId: REQUEST_CHANNEL, customId: editButtonId, values: new Map(), selectedValues: [], messageId: null }, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
  assert.ok(modalResponse);
  const customId = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await modalResponse.json()).data.custom_id;
  const submit: CommandComponentInput = { id: "2", type: 5, actorId: OFFICER, token: "t", channelId: REQUEST_CHANNEL, customId, values: new Map([["text", "Need 40 Felweed in the gbank, thanks."]]), selectedValues: [], messageId: null };
  const response = await runPrepared(run.env, prepareChannelPostComponent(submit, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));

  assert.ok(response);
  assert.equal(decodeDataContent(await response.json()).data.content, "Saved. Press Post when it looks right.");
  assert.equal(run.fake.edits.at(-1)?.body.embeds?.[0]?.description, "Need 40 Felweed in the gbank, thanks.");

  await run.press(OFFICER, "Post");
  assert.equal(run.fake.posts.findLast(post => post.channel === PROFESSIONS)?.body.content, withHiddenMarker({ content: "Need 40 Felweed in the gbank, thanks." }, channelPostMarker(edited.id)).content);
});

test("a call ID that looks like a channel row stays an officer record", async t => {
  const run = open();
  t.after(() => run.database.close());
  const RUN = "700000000000000600";

  for (const [callId, name] of [["channel:call-1", "zorblax"], ["channel:prompt", "quillfen"]] as const) {
    const officer = new PrivacyLedger();
    officer.hold(JSON.stringify({ display_name: name }));
    await runEffect(run.d1, officer.save(RUN, callId));
  }

  const ledger = new PrivacyLedger();
  await runEffect(run.d1, ledger.load(RUN));

  assert.equal(ledger.privacyClass(), "officer");
  assert.deepEqual(ledger.officerLeaks("zorblax quillfen").sort(), ["quillfen", "zorblax"]);
});

test("records of the run never limit the target; officer records limit only where the preview shows", async t => {
  const run = open();
  t.after(() => run.database.close());

  run.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, 'Departed', 'officer', '[]', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')").run(DEPARTED);

  const officerLedger = new PrivacyLedger();
  officerLedger.hold(JSON.stringify({ total: 3 }), "officer");
  const memberLedger = new PrivacyLedger();
  memberLedger.hold(JSON.stringify({ total: 2 }), "member");
  const note = { channel: GENERAL, text: "Three applicants in queue." };

  for (const source of [DIRECT, OFFICER_CHAT]) {
    assert.equal((await run.tool(OFFICER, note, officerLedger, source)).outcome, "preview", source);
  }

  for (const source of [REQUEST_CHANNEL, MEMBERS_ONLY]) {
    assert.match((await run.tool(OFFICER, note, officerLedger, source)).error ?? "", /read officer records/u, source);
    assert.equal((await run.tool(OFFICER, note, memberLedger, source)).outcome, "preview", source);
  }

  assert.match((await run.tool(OFFICER, { ...note, channel: VOICE_CHANNEL }, officerLedger, DIRECT)).error ?? "", /only post in normal text channels/u);
  assert.match((await run.tool(MEMBER, note)).error ?? "", /Only an officer/u);

  for (const [index, callId] of ["private:old-1", "officer:member:forged"].entries()) {
    const RUN = `70000000000000060${2 + index}`;
    run.database.prepare("INSERT INTO agent_run_words (request_id, call_id, kind, words) VALUES (?, ?, 'private', 'quibblefen')").run(RUN, callId);
    const ledger = new PrivacyLedger();
    await runEffect(run.d1, ledger.load(RUN));
    assert.match((await run.tool(OFFICER, note, ledger, REQUEST_CHANNEL)).error ?? "", /read officer records/u, callId);
  }
});

test("PrivacyLedger matches names and copied phrases for each destination", async t => {
  const run = open();
  t.after(() => run.database.close());
  const RUN = "700000000000000610";

  const writer = new PrivacyLedger();
  writer.hold(JSON.stringify({ display_name: "Mossbloom", text: "Felweed deposit closes Thursday evening." }), "member");
  writer.hold(JSON.stringify({ display_name: "Zorblax", text: "Promotion waits until next reset." }), "officer");
  await runEffect(run.d1, writer.save(RUN, "call-mix"));

  const channelWriter = new PrivacyLedger();
  channelWriter.holdText("Liferoot harvest starts tomorrow morning.");
  await runEffect(run.d1, channelWriter.save(RUN, "prompt", true));

  const ledger = new PrivacyLedger();
  await runEffect(run.d1, ledger.load(RUN));

  const officerPhrase = "promotion waits until next";
  const memberPhrase = "felweed deposit closes thursday";
  const channelPhrase = "liferoot harvest starts tomorrow";
  const text = `mossbloom zorblax. ${officerPhrase}. ${memberPhrase}. ${channelPhrase}.`;

  assert.deepEqual(ledger.officerLeaks(text).sort(), ["next", "promotion", "until", "waits", "zorblax"]);
  assert.deepEqual(ledger.outsideLeaks(text).sort(), ["mossbloom", "next", "promotion", "until", "waits", "zorblax"]);
  assert.deepEqual(ledger.searchLeaks(text).sort(), ["closes", "deposit", "felweed", "harvest", "liferoot", "mossbloom", "next", "promotion", "starts", "thursday", "tomorrow", "until", "waits", "zorblax"]);
  assert.deepEqual(ledger.officerLeaks("promotion next week"), []);
});

test("an officer result is private in each of its fields", () => {
  const ledger = new PrivacyLedger();
  ledger.knowPeople(["Zorblax", "Mossbloom"]);
  ledger.hold(JSON.stringify({ notices: [{ member: "Zorblax", reason: "surgery recovery until january" }], report: "Quibblefen skipped three farming nights.", proposal: ["Mossbloom replaces Quillfen tonight."] }), "officer");

  assert.deepEqual(ledger.officerLeaks("zorblax mossbloom").sort(), ["mossbloom", "zorblax"]);
  assert.notDeepEqual(ledger.officerLeaks("surgery recovery until january"), []);
  assert.notDeepEqual(ledger.officerLeaks("skipped three farming nights"), []);
  assert.notDeepEqual(ledger.outsideLeaks("mossbloom replaces quillfen tonight"), []);

  const member = new PrivacyLedger();
  member.hold(JSON.stringify({ report: "Quibblefen skipped three farming nights." }), "member");
  assert.deepEqual(member.searchLeaks("skipped three farming nights"), []);
});

test("draft preview, edit, and Post enforce target and preview audience rules", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.match((await run.tool(OFFICER, { channel: OFFICER_CHAT, text: "Officer note." }, new PrivacyLedger(), REQUEST_CHANNEL)).error ?? "", /preview|Not everyone/u);
  assert.match((await run.tool(OFFICER, { channel: OFFICER_CHAT, text: "Officer note." }, new PrivacyLedger(), MEMBERS_ONLY)).error ?? "", /preview|Not everyone/u);
  assert.match((await run.tool(OFFICER, { channel: MEMBERS_ONLY, text: "Member note." }, new PrivacyLedger(), REQUEST_CHANNEL)).error ?? "", /preview|Not everyone/u);
  assert.equal(run.fake.posts.length, 0);

  const memberLedger = new PrivacyLedger();
  memberLedger.hold(JSON.stringify({ text: "Mossbloom plan." }), "member");
  assert.match((await run.tool(OFFICER, { channel: OFFICER_CHAT, text: "Officer summary." }, memberLedger, REQUEST_CHANNEL)).error ?? "", /preview|Not everyone/u);
  assert.equal(run.fake.posts.length, 0);

  const officerDraft = await run.tool(OFFICER, { channel: OFFICER_CHAT, text: "Officer promotion list." }, new PrivacyLedger(), DIRECT, { requestId: "700000000000000630", callId: "c-off" });
  assert.equal(officerDraft.outcome, "preview");
  assert.ok(officerDraft.id !== undefined);

  run.fake.channelOverwrites.set(OFFICER_CHAT, [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(GM_ROLE, VIEW), allow(MEMBER_ROLE, VIEW)]);
  const editCustomId = run.fake.posts.findLast(post => post.channel === DIRECT)?.body.components?.[0]?.components.find(button => button.label === "Edit")?.custom_id ?? "";
  const widenedEdit = await runPrepared(run.env, prepareChannelPostComponent({ id: "e1", type: 5, actorId: OFFICER, token: "t", channelId: DIRECT, customId: editCustomId, values: new Map([["text", "Still private."]]), selectedValues: [], messageId: null }, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
  assert.ok(widenedEdit);
  assert.match(decodeDataContent(await widenedEdit.json()).data.content, /wider|Not everyone|Nothing was saved/u);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = ?").get(officerDraft.id)?.["content"], "Officer promotion list.");
  assert.equal(run.fake.edits.length, 0);

  const widenedPost = await run.press(OFFICER, "Post", DIRECT);
  assert.match(widenedPost, /wider|Nothing was posted/u);
  assert.equal(run.fake.posts.filter(post => post.channel === OFFICER_CHAT).length, 0);
  assert.equal(run.status(), "draft");
  run.fake.channelOverwrites.delete(OFFICER_CHAT);

  const publicDraft = await run.tool(OFFICER, { channel: GENERAL, text: "Raid starts at 8." }, new PrivacyLedger(), OFFICER_CHAT, { requestId: "700000000000000631", callId: "c-pub" });
  assert.equal(publicDraft.outcome, "preview");
  assert.ok(publicDraft.id !== undefined);

  const membersDraft = await run.tool(OFFICER, { channel: MEMBERS_ONLY, text: "Guild night update." }, new PrivacyLedger(), MEMBERS_ONLY, { requestId: "700000000000000632", callId: "c-mem" });
  assert.equal(membersDraft.outcome, "preview");
  run.fake.channelOverwrites.set(MEMBERS_ONLY, [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(GM_ROLE, VIEW)]);
  assert.equal(await run.press(OFFICER, "Post", MEMBERS_ONLY), `Posted in <#${MEMBERS_ONLY}>.`);
  run.fake.channelOverwrites.delete(MEMBERS_ONLY);

  const lateDraft = await run.tool(OFFICER, { channel: GENERAL, text: "Clean note." }, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000633", callId: "c-late" });
  assert.equal(lateDraft.outcome, "preview");
  run.database.prepare("INSERT INTO agent_run_words (request_id, call_id, kind, words) VALUES ('700000000000000633', 'officer:late-1', 'private', 'secret')").run();
  const lateEditId = run.fake.posts.findLast(post => post.channel === REQUEST_CHANNEL)?.body.components?.[0]?.components.find(button => button.label === "Edit")?.custom_id ?? "";
  const lateEdit = await runPrepared(run.env, prepareChannelPostComponent({ id: "e2", type: 5, actorId: OFFICER, token: "t", channelId: REQUEST_CHANNEL, customId: lateEditId, values: new Map([["text", "Clean note, again."]]), selectedValues: [], messageId: null }, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
  assert.ok(lateEdit);
  assert.match(decodeDataContent(await lateEdit.json()).data.content, /Not everyone in this chat/u);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = ?").get(lateDraft.id ?? 0)?.["content"], "Clean note.");
  assert.equal(await run.press(OFFICER, "Post", REQUEST_CHANNEL), `Posted in <#${GENERAL}>.`);
});

test("classifyChannelAudience and resolveChannelAudience fail closed on uncertain roles and errors", async t => {
  const run = open();
  t.after(() => run.database.close());

  const admin = String(1n << 3n);
  const botRole = "820000000000000010";
  const otherBotRole = "820000000000000011";
  const serverAdminRole = "820000000000000012";
  const boosterRole = "820000000000000013";
  const guestRole = "820000000000000014";
  const missingRole = "820000000000000015";

  const baseRoles = [
    { id: GUILD, permissions: String(VIEW | SEND | HISTORY) },
    { id: MEMBER_ROLE, permissions: "0" },
    { id: OFFICER_ROLE, permissions: "0" },
    { id: GM_ROLE, permissions: "0" },
    { id: botRole, permissions: admin, managed: true, tags: { bot_id: BOT } },
  ];

  const officerChannel = { permission_overwrites: [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(botRole, VIEW)] };

  assert.equal(classifyChannelAudience(run.env, baseRoles, officerChannel, GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(run.env, [...baseRoles, { id: serverAdminRole, permissions: admin, managed: false }], officerChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, baseRoles.map(role => role.id === MEMBER_ROLE ? { ...role, permissions: admin } : role), officerChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, baseRoles.map(role => role.id === OFFICER_ROLE ? { ...role, permissions: admin } : role), officerChannel, GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(run.env, baseRoles.filter(role => role.id !== GUILD), officerChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, [...baseRoles, { id: otherBotRole, permissions: "0", managed: true, tags: { bot_id: "100000000000000099" } }], { permission_overwrites: [...officerChannel.permission_overwrites, allow(otherBotRole, VIEW)] }, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, baseRoles.map(role => role.id === botRole ? { id: botRole, permissions: admin, managed: true } : role), officerChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience({ ...run.env, DISCORD_DUTY_ROLE_IDS: JSON.stringify({ raid_lead: MEMBER_ROLE }) }, baseRoles, officerChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, [...baseRoles, { id: boosterRole, permissions: "0", managed: true, tags: { premium_subscriber: null } }], { permission_overwrites: [...officerChannel.permission_overwrites, allow(boosterRole, VIEW)] }, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, [...baseRoles, { id: guestRole, permissions: "0" }], { permission_overwrites: [...officerChannel.permission_overwrites, allow(guestRole, VIEW)] }, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(run.env, baseRoles, { permission_overwrites: [...officerChannel.permission_overwrites, allow(missingRole, VIEW)] }, GM, new Map()), "public");

  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), OFFICER_THREAD)), "officers");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), PRIVATE_THREAD)), "public");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), DIRECT)), "public");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(async () => new Response("boom", { status: 500 }), createDiscordGlobalLimit()), OFFICER_CHAT)), "public");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(async () => new Response("boom", { status: 500 }), createDiscordGlobalLimit()), OFFICER_CHAT, "officers")), "officers");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), DIRECT, "officers")), "officers");
  await assert.rejects(runEffect(run.env, resolveChannelAudience(run.env, withDiscordGlobalLimit(async () => { throw new LeaseLost("lost"); }, createDiscordGlobalLimit()), OFFICER_CHAT)), LeaseLost);
});

test("an unknown member override or a conflicting duty role gives the caller's unknown audience, not public", async t => {
  const run = open();
  t.after(() => run.database.close());

  const roles = [
    { id: GUILD, permissions: String(VIEW | SEND | HISTORY) },
    { id: MEMBER_ROLE, permissions: "0" },
    { id: OFFICER_ROLE, permissions: "0" },
    { id: GM_ROLE, permissions: "0" },
  ];

  const unknownMember = "820000000000000090";
  const withOverride = { permission_overwrites: [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(unknownMember, VIEW, 1)] };
  const conflictEnv = { ...run.env, DISCORD_DUTY_ROLE_IDS: JSON.stringify({ raid_lead: MEMBER_ROLE }) };
  const officerOnly = { permission_overwrites: [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW)] };

  assert.equal(classifyChannelAudience(run.env, roles, withOverride, GM, new Map(), "officers"), "officers");
  assert.equal(classifyChannelAudience(conflictEnv, roles, officerOnly, GM, new Map(), "officers"), "officers");
  assert.equal(classifyChannelAudience(run.env, roles, withOverride, GM, new Map()), "public");
  assert.equal(classifyChannelAudience(conflictEnv, roles, officerOnly, GM, new Map()), "public");

  run.fake.channelOverwrites.set(OFFICER_CHAT, [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(DEPARTED, VIEW, 1)]);
  const transport = withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit());
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, transport, OFFICER_CHAT, "officers")), "officers");
  assert.equal(await runEffect(run.env, resolveChannelAudience(run.env, transport, OFFICER_CHAT)), "public");
});

test("classifyChannelAudience treats only officer duty roles as officers and fails closed on non-officer, unknown, or malformed duty maps", t => {
  const run = open();
  t.after(() => run.database.close());

  const admin = String(1n << 3n);
  const raidLeadRole = "820000000000000020";
  const lootOfficerRole = "820000000000000021";
  const recruitmentRole = "820000000000000022";
  const logisticsRole = "820000000000000023";
  const tankLeadRole = "820000000000000024";
  const healingLeadRole = "820000000000000025";
  const unknownDutyRole = "820000000000000027";

  const roles = [
    { id: GUILD, permissions: String(VIEW | SEND | HISTORY) },
    { id: MEMBER_ROLE, permissions: "0" },
    { id: OFFICER_ROLE, permissions: "0" },
    { id: GM_ROLE, permissions: "0" },
    { id: raidLeadRole, permissions: "0" },
    { id: lootOfficerRole, permissions: "0" },
    { id: recruitmentRole, permissions: "0" },
    { id: logisticsRole, permissions: "0" },
    { id: tankLeadRole, permissions: "0" },
    { id: healingLeadRole, permissions: "0" },
    { id: unknownDutyRole, permissions: "0" },
  ];

  const envWithDuties = {
    ...run.env,
    DISCORD_DUTY_ROLE_IDS: JSON.stringify({
      raid_lead: raidLeadRole,
      loot: lootOfficerRole,
      recruitment: recruitmentRole,
      logistics: logisticsRole,
      tank_lead: tankLeadRole,
      healing_lead: healingLeadRole,
      custom_helper: unknownDutyRole,
    }),
  };

  const onlyRoleChannel = (roleId: string) => ({ permission_overwrites: [deny(GUILD, VIEW), allow(roleId, VIEW)] });
  const raidLeadOnlyChannel = onlyRoleChannel(raidLeadRole);
  const dutyAndMemberChannel = { permission_overwrites: [deny(GUILD, VIEW), allow(raidLeadRole, VIEW), allow(MEMBER_ROLE, VIEW)] };

  assert.equal(classifyChannelAudience(envWithDuties, roles, raidLeadOnlyChannel, GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(lootOfficerRole), GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(recruitmentRole), GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(logisticsRole), GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(tankLeadRole), GM, new Map()), "public");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(healingLeadRole), GM, new Map()), "public");
  assert.equal(classifyChannelAudience(envWithDuties, roles.map(role => role.id === raidLeadRole ? { ...role, permissions: admin } : role), raidLeadOnlyChannel, GM, new Map()), "officers");
  assert.equal(classifyChannelAudience(envWithDuties, roles, dutyAndMemberChannel, GM, new Map()), "members");
  assert.equal(classifyChannelAudience(envWithDuties, roles, onlyRoleChannel(unknownDutyRole), GM, new Map()), "public");
  assert.equal(classifyChannelAudience({ ...run.env, DISCORD_DUTY_ROLE_IDS: "{not-json" }, roles, raidLeadOnlyChannel, GM, new Map()), "public");
  assert.equal(classifyChannelAudience({ ...run.env, DISCORD_DUTY_ROLE_IDS: JSON.stringify({ raid_lead: "not-a-snowflake" }) }, roles, raidLeadOnlyChannel, GM, new Map()), "public");
});

for (const setting of ["DISCORD_OFFICERS_CHANNEL_ID", "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID"] as const) test(`the channel in ${setting} is an officers channel whatever other role can see it`, t => {
  const run = open();
  t.after(() => run.database.close());
  const helperRole = "820000000000000031";
  const roles = [GUILD, MEMBER_ROLE, OFFICER_ROLE, GM_ROLE].map(id => ({ id, permissions: id === GUILD ? String(VIEW) : "0" })).concat({ id: helperRole, permissions: "0" });
  const env = { ...run.env, [setting]: OFFICER_CHAT };
  const hidden = [deny(GUILD, VIEW), allow(OFFICER_ROLE, VIEW), allow(helperRole, VIEW)];
  const audience = (id: string, permission_overwrites: typeof hidden) => classifyChannelAudience(env, roles, { id, permission_overwrites }, GM, new Map());

  assert.equal(audience(OFFICER_CHAT, hidden), "officers");
  assert.equal(audience(PROFESSIONS, hidden), "public", "another channel still fails closed");
  assert.equal(audience(OFFICER_CHAT, [...hidden, allow(MEMBER_ROLE, VIEW)]), "members", "officer records stay out when members can see it");
  assert.equal(audience(OFFICER_CHAT, []), "public", "officer records stay out when everyone can see it");

  for (const DISCORD_RANK_ROLE_IDS of [undefined, "{not-json", JSON.stringify({ officer: OFFICER_ROLE })]) {
    assert.equal(classifyChannelAudience({ ...env, DISCORD_RANK_ROLE_IDS }, roles, { id: OFFICER_CHAT, permission_overwrites: [...hidden, allow(MEMBER_ROLE, VIEW)] }, GM, new Map()), "public", "with no known member rank, the channel fails closed");
  }
});

test("missing FORM_SECRET and invalid inputs are refused without saving or posting", async t => {
  const run = open();
  t.after(() => run.database.close());

  for (const formSecret of [undefined, ""]) {
    assert.deepEqual(await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { formSecret }), {
      error: "The post buttons are not set up. Nothing was drafted.",
    });
  }

  const invalidMessage = `Give the channel and the text (up to ${MAX_TEXT} characters). Nothing was drafted.`;
  assert.deepEqual(await run.tool(OFFICER, { channel: "   ", text: "Hello" }), { error: invalidMessage });
  assert.deepEqual(await run.tool(OFFICER, { channel: "professions", text: "   " }), { error: invalidMessage });
  assert.deepEqual(await run.tool(OFFICER, { channel: "professions", text: "x".repeat(MAX_TEXT + 1) }), { error: invalidMessage });

  const [found] = effectTools(run.env, channelPostTools(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), { requester: OFFICER, requestId: "700000000000000700", channelId: REQUEST_CHANNEL, now: NOW, ledger: new PrivacyLedger() }));
  assert.ok(found);

  for (const raw of [
    "{",
    "null",
    "[]",
    "123",
    "\"text\"",
    "{}",
    JSON.stringify({ channel: "x".repeat(101), text: "Hello" }),
    JSON.stringify({ ...herbs, pingEveryone: "yes" }),
    JSON.stringify({ ...herbs, pingEveryone: null }),
    JSON.stringify({ ...herbs, extra: true }),
    `{"channel":"professions","text":"Hello","extra":1e400}`,
  ]) {
    assert.deepEqual(JSON.parse(await runPure(found.run(raw, { id: "call-invalid" }))), { error: invalidMessage }, raw);
  }

  assert.deepEqual(await run.tool(OFFICER, { channel: "   ", text: "Hello" }, new PrivacyLedger(), REQUEST_CHANNEL, { formSecret: undefined }), { error: invalidMessage });

  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM channel_posts").get()?.["n"]), 0, "no draft row is written");
  assert.equal(run.fake.posts.length, 0, "no Discord message is sent");

  const maxBody = "a".repeat(MAX_TEXT);
  const trimmed = await run.tool(OFFICER, { channel: "  professions  ", text: `  ${maxBody}  ` });
  assert.equal(trimmed.outcome, "preview");
  assert.ok(trimmed.id !== undefined);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = ?").get(trimmed.id)?.["content"], maxBody);
});

test("a repeated call with the same request and call ID returns the saved preview without posting again", async t => {
  const run = open();
  t.after(() => run.database.close());

  const first = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000701", callId: "call-dup" });
  const repeat = await run.tool(OFFICER, { channel: "professions", text: "Different retry text." }, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000701", callId: "call-dup" });

  assert.equal(first.outcome, "preview");
  assert.ok(first.id !== undefined);
  assert.deepEqual(repeat, { outcome: "preview", id: first.id, channel: "#🌿・professions", message: PREVIEW_MESSAGE });
  assert.equal(run.fake.posts.length, 1, "the preview is posted once");
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = ?").get(first.id)?.["content"], herbs.text, "the original draft text is kept");
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM channel_posts").get()?.["n"]), 1, "only one row exists for the call");

  const noIdA = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000701", callId: null });
  const noIdB = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000701", callId: null });
  assert.notEqual(noIdA.id, noIdB.id, "calls without an ID generate separate drafts");
});

test("a 403 or 404 preview refusal saves the draft and a retry posts the preview with the same nonce", async t => {
  const run = open();
  t.after(() => run.database.close());
  const previewError = "I can't show the preview in this chat. The draft is saved but nothing was posted.";

  run.fake.nextPostStatuses.push(403);
  const denied403 = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000702", callId: "call-403" });
  assert.deepEqual(denied403, { error: previewError });

  const saved403 = run.database.prepare("SELECT id, preview_message_id FROM channel_posts WHERE request_id = ? AND call_id = ?").get("700000000000000702", "call-403");
  assert.ok(saved403);
  assert.equal(saved403["preview_message_id"], null, "preview_message_id stays null after a 403 refusal");

  const retried403 = await run.tool(OFFICER, { channel: "professions", text: "Changed text ignored on retry." }, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000702", callId: "call-403" });
  assert.deepEqual(retried403, { outcome: "preview", id: Number(saved403["id"]), channel: "#🌿・professions", message: PREVIEW_MESSAGE });

  const attempts = run.fake.posts.filter(post => post.channel === REQUEST_CHANNEL);
  assert.equal(attempts.length, 2, "the retry sends the preview once more");
  assert.equal(attempts[0]?.status, 403);
  assert.equal(attempts[1]?.status, 200);
  assert.ok(attempts[0]?.body.nonce);
  assert.equal(attempts[1]?.body.nonce, attempts[0]?.body.nonce, "preview retry keeps the same nonce");
  assert.equal(attempts[1]?.body.enforce_nonce, true);
  assert.equal(attempts[1]?.body.embeds?.[0]?.description, herbs.text, "preview retry renders the saved draft text");

  const afterRetry = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000702", callId: "call-403" });
  assert.deepEqual(afterRetry, retried403);
  assert.equal(run.fake.posts.filter(post => post.channel === REQUEST_CHANNEL).length, 2, "no third preview is posted once stored");
  assert.equal(await run.press(OFFICER, "Post"), `Posted in <#${PROFESSIONS}>.`);
  assert.equal(run.fake.posts.findLast(post => post.channel === PROFESSIONS)?.body.content, withHiddenMarker({ content: herbs.text }, channelPostMarker(Number(saved403["id"]))).content);

  run.fake.nextPostStatuses.push(404);
  const denied404 = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000703", callId: "call-404" });
  assert.deepEqual(denied404, { error: previewError });

  const saved404 = run.database.prepare("SELECT id, preview_message_id FROM channel_posts WHERE request_id = ? AND call_id = ?").get("700000000000000703", "call-404");
  assert.ok(saved404);
  assert.equal(saved404["preview_message_id"], null, "preview_message_id stays null after a 404 refusal");

  const retried404 = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000703", callId: "call-404" });
  assert.deepEqual(retried404, { outcome: "preview", id: Number(saved404["id"]), channel: "#🌿・professions", message: PREVIEW_MESSAGE });
});

test("a 500 preview fault, a failed preview-id update, and a failed save preserve retry and error contracts", async t => {
  const run = open();
  t.after(() => run.database.close());

  run.fake.nextPostStatuses.push(500);
  await assert.rejects(
    run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000704", callId: "call-500" }),
    failure => failure instanceof AdminHttpError && failure.status === 500,
  );

  const saved500 = run.database.prepare("SELECT id, preview_message_id FROM channel_posts WHERE request_id = ? AND call_id = ?").get("700000000000000704", "call-500");
  assert.ok(saved500);
  assert.equal(saved500["preview_message_id"], null);

  const retried500 = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000704", callId: "call-500" });
  assert.deepEqual(retried500, { outcome: "preview", id: Number(saved500["id"]), channel: "#🌿・professions", message: PREVIEW_MESSAGE });
  const attempts500 = run.fake.posts.filter(post => post.channel === REQUEST_CHANNEL);
  assert.equal(attempts500.length, 2);
  assert.equal(attempts500[1]?.body.nonce, attempts500[0]?.body.nonce, "retry after 500 keeps the same nonce");

  run.database.exec("CREATE TRIGGER fail_preview_update BEFORE UPDATE OF preview_message_id ON channel_posts BEGIN SELECT RAISE(ABORT, 'update failed'); END;");
  await assert.rejects(run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000705", callId: "call-upd" }));
  run.database.exec("DROP TRIGGER fail_preview_update;");

  const savedUpd = run.database.prepare("SELECT id, preview_message_id FROM channel_posts WHERE request_id = ? AND call_id = ?").get("700000000000000705", "call-upd");
  assert.ok(savedUpd);
  assert.equal(savedUpd["preview_message_id"], null);
  const savedUpdId = Number(savedUpd["id"]);
  const accepted = run.fake.posts.at(-1);
  assert.ok(accepted?.messageId && accepted.body.nonce);
  assert.equal(accepted.body.enforce_nonce, true);
  const attemptsBeforeRetry = run.fake.posts.length;
  const retriedUpd = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000705", callId: "call-upd" });
  assert.deepEqual(retriedUpd, { outcome: "preview", id: savedUpdId, channel: "#🌿・professions", message: PREVIEW_MESSAGE });
  assert.equal(run.fake.posts.length, attemptsBeforeRetry + 1);
  const retry = run.fake.posts.at(-1);
  assert.equal(retry?.body.enforce_nonce, true);
  assert.equal(retry?.body.nonce, accepted.body.nonce);
  assert.equal(retry?.messageId, accepted.messageId);
  assert.equal(run.database.prepare("SELECT preview_message_id FROM channel_posts WHERE id = ?").get(savedUpdId)?.["preview_message_id"], accepted.messageId);

  run.database.exec("CREATE TRIGGER skip_insert BEFORE INSERT ON channel_posts BEGIN SELECT RAISE(IGNORE); END;");
  const beforePosts = run.fake.posts.length;
  const unsaved = await run.tool(OFFICER, herbs, new PrivacyLedger(), REQUEST_CHANNEL, { requestId: "700000000000000706", callId: "call-missing" });
  assert.deepEqual(unsaved, { error: "The draft could not be saved. Nothing was drafted." });
  assert.equal(run.fake.posts.length, beforePosts, "no preview is posted when the draft row is missing");
});

test("an edit during the target check prevents sending the previous draft", async t => {
  const run = open();
  t.after(() => run.database.close());
  await run.tool(OFFICER, herbs);
  const transport = run.fake.transport;
  t.mock.method(run.fake, "transport", async (input: RequestInfo | URL, init?: RequestInit) => {
    run.database.prepare("UPDATE channel_posts SET content = 'Updated draft' WHERE status = 'draft'").run();

    return transport(input, init);
  }, { times: 1 });

  assert.match(await run.press(OFFICER, "Post"), /draft changed/iu);
  assert.equal(run.status(), "draft");
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);
  assert.match(await run.press(OFFICER, "Post"), /draft changed/iu);
  assert.equal(run.fake.edits.at(-1)?.body.embeds?.[0]?.description, "Updated draft");
  await run.press(OFFICER, "Post");
  assert.ok(run.fake.posts.at(-1)?.body.content?.startsWith("Updated draft"));
});

test("durable pending state is saved before send", async t => {
  const inflight = open();
  t.after(() => inflight.database.close());
  const drafted = await inflight.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  const id = drafted.id;
  let observedStatus: string | undefined;
  let observedAttempt: ReturnType<typeof readAttemptRow> | undefined;
  inflight.fake.nextPostHandlers.push((channel, body, allocateId) => {
    observedStatus = String(inflight.database.prepare("SELECT status FROM channel_posts ORDER BY id DESC LIMIT 1").get()?.["status"]);
    observedAttempt = readAttemptRow(inflight, id);
    const messageId = allocateId();
    inflight.fake.posts.push({ channel, body, status: 200, messageId });
    inflight.fake.history.push({ id: messageId, channel_id: channel, content: body.content ?? "", author: { id: BOT } });

    return Response.json({ id: messageId });
  });
  await inflight.press(OFFICER, "Post");
  assert.equal(observedStatus, "pending", "row must be pending while Discord POST is in flight");
  assert.ok(observedAttempt !== null && observedAttempt !== undefined, "attempt row must exist while Discord POST is in flight");
  assert.equal(readAttemptRow(inflight, id), null, "attempt row is deleted once posted");
});

const decodeStoredPost = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.Finite,
  status: Schema.String,
  posted_message_id: Schema.NullOr(Schema.String),
  decided_by: Schema.NullOr(Schema.String),
  decided_at: Schema.NullOr(Schema.String),
  claimed_at: Schema.NullOr(Schema.String),
  recovery_attempts: Schema.Finite,
  recovery_reason: Schema.NullOr(Schema.String),
  content: Schema.String,
}));

const decodeAttemptRow = Schema.decodeUnknownSync(Schema.Struct({
  head_before_post: Schema.NullOr(Schema.String),
  scan_after: Schema.NullOr(Schema.String),
  scan_match_id: Schema.NullOr(Schema.String),
  origin: Schema.String,
}));

function readStoredPost(run: ReturnType<typeof open>, id: number) {
  return decodeStoredPost(run.database.prepare(`
    SELECT id, status, posted_message_id, decided_by, decided_at, claimed_at,
           recovery_attempts, recovery_reason, content
    FROM channel_posts WHERE id = ?
  `).get(id));
}

function readAttemptRow(run: ReturnType<typeof open>, id: number) {
  const row = run.database.prepare(`
    SELECT head_before_post, scan_after, scan_match_id, origin
    FROM post_once_attempts
    WHERE job_key = ?
  `).get(`channel-post:${id}`);

  return row === undefined ? null : decodeAttemptRow(row);
}

function seedPending(run: ReturnType<typeof open>, id: number, recoveryAttempts = 0, headBeforePost: string | null = null): void {
  run.database.prepare("UPDATE channel_posts SET status = 'pending', decided_by = ?, decided_at = ?, claimed_at = ?, attempt = 1, recovery_attempts = ? WHERE id = ?")
    .run(OFFICER, NOW, NOW, recoveryAttempts, id);
  run.database.prepare(`
    INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin, updated_at)
    VALUES (?, ?, ?, ?, ?, 'attempt', ?)
  `).run(`channel-post:${id}`, PROFESSIONS, headBeforePost, null, null, NOW);
}

function restartedEnv(run: ReturnType<typeof open>): WithDb<ChannelPostEnv> {
  return { ...run.env };
}

test("restart without prior ID reconciles accepted malformed ack, invalid JSON, mismatched ack, ambiguous 500, and receipt save failure", async t => {
  const cases = [
    "empty-200",
    "invalid-json-200",
    "wrong-channel-200",
    "wrong-author-200",
    "wrong-nonce-200",
    "ambiguous-500",
    "receipt-write-failure",
  ] as const;

  for (const mode of cases) {
    const run = open();
    t.after(() => run.database.close());
    run.fake.setDedupeNonces(false);
    const drafted = await run.tool(OFFICER, herbs);
    assert.equal(drafted.outcome, "preview", mode);
    assert.ok(drafted.id !== undefined, mode);
    let acceptedId = "";

    if (mode === "receipt-write-failure") {
      run.database.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE OF posted_message_id ON channel_posts BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END;");
    } else {
      run.fake.nextPostHandlers.push((channel, body, allocateId) => {
        acceptedId = allocateId();
        run.fake.posts.push({ channel, body, status: mode === "ambiguous-500" ? 500 : 200, messageId: acceptedId });
        run.fake.history.push({ id: acceptedId, channel_id: channel, content: body.content ?? "", author: { id: BOT } });

        if (mode === "empty-200") return Response.json({});

        if (mode === "invalid-json-200") return new Response("{not-json", { status: 200, headers: { "Content-Type": "application/json" } });

        if (mode === "wrong-channel-200") return Response.json({ id: acceptedId, channel_id: GENERAL });

        if (mode === "wrong-author-200") return Response.json({ id: acceptedId, author: { id: OTHER } });

        if (mode === "wrong-nonce-200") return Response.json({ id: acceptedId, nonce: "deadbeef" });

        return new Response(JSON.stringify({ message: "HTTP 500" }), { status: 500, headers: { "Content-Type": "application/json" } });
      });
    }

    const reply = await run.press(OFFICER, "Post");

    if (mode === "receipt-write-failure") {
      run.database.exec("DROP TRIGGER fail_receipt;");
      acceptedId = run.fake.posts.findLast(post => post.channel === PROFESSIONS)?.messageId ?? "";
    }

    assert.ok(acceptedId !== "", mode);
    assert.doesNotMatch(reply, /Posted in|Press Post again/u, mode);
    const pending = readStoredPost(run, drafted.id);
    assert.equal(pending.status, "pending", mode);
    assert.equal(pending.posted_message_id, null, mode);
    assert.equal(pending.decided_by, OFFICER, mode);
    assert.equal(run.fake.edits.length, 0, `${mode} leaves the preview for the final decision`);

    if (mode === "empty-200" || mode === "ambiguous-500") {
      assert.match(await run.press(OFFICER, "Post"), /still being checked/u, mode);
      assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1, mode);
    }

    const requestsBeforeLease = run.fake.historyRequests.length;
    const beforeLease = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS - 1_000), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
    assert.deepEqual(beforeLease, { scanned: 0, posted: 0, unknown: 0, deferred: 0, skipped: 0 }, `${mode} respects active lease`);
    assert.equal(run.fake.historyRequests.length, requestsBeforeLease, `${mode} does not scan before lease expiry`);

    const recovered = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
    assert.deepEqual(recovered, { scanned: 1, posted: 1, unknown: 0, deferred: 0, skipped: 0 }, mode);

    const saved = readStoredPost(run, drafted.id);
    assert.equal(saved.status, "posted", mode);
    assert.equal(saved.posted_message_id, acceptedId, mode);
    assert.equal(saved.claimed_at, null, mode);
    assert.equal(saved.recovery_reason, null, mode);
    assert.equal(readAttemptRow(run, drafted.id), null, `${mode} deletes attempt row once posted`);
    assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1, `${mode} sends exactly once`);
    assert.match(run.fake.edits.at(-1)?.body.content ?? "", new RegExp(`Posted in <#${PROFESSIONS}> by <@${OFFICER}>: https://discord\\.com/channels/${GUILD}/${PROFESSIONS}/${acceptedId}$`, "u"), mode);

    const audit = String(run.database.prepare("SELECT line FROM bot_log_events WHERE key = ?").get(`channel-post:${drafted.id}`)?.["line"]);
    assert.match(audit, new RegExp(`<#${PROFESSIONS}>`, "u"), mode);
    assert.equal(audit.includes("Felweed"), false, `${mode} audit log excludes text`);
    assert.equal(run.database.prepare("SELECT 1 FROM bot_log_events WHERE key LIKE 'channel-post-unknown:%'").get(), undefined, `${mode} does not alert operators`);

    const repeat = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS * 2), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
    assert.deepEqual(repeat, { scanned: 0, posted: 0, unknown: 0, deferred: 0, skipped: 0 }, `${mode} second maintenance is a no-op`);
    assert.equal(await run.press(OFFICER, "Post"), "This post is closed already. Ask me again if you need a new one.", mode);
    assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1, mode);
  }
});

test("408, 429, network, timeout, and abort failures stay pending without retrying", async t => {
  const failures: readonly { readonly name: string; readonly make: () => Response | Promise<Response> }[] = [
    { name: "408", make: () => new Response("timeout", { status: 408 }) },
    { name: "429", make: () => new Response(JSON.stringify({ retry_after: 1 }), { status: 429, headers: { "Content-Type": "application/json" } }) },
    { name: "network", make: () => Promise.reject(new TypeError("network lost")) },
    { name: "timeout", make: () => Promise.reject(new DOMException("timed out", "TimeoutError")) },
    { name: "abort", make: () => Promise.reject(new DOMException("aborted", "AbortError")) },
  ];

  for (const item of failures) {
    const run = open();
    t.after(() => run.database.close());
    const drafted = await run.tool(OFFICER, herbs);
    assert.ok(drafted.id !== undefined, item.name);
    run.fake.nextPostHandlers.push((channel, body) => {
      run.fake.posts.push({ channel, body, status: 0 });

      return item.make();
    });

    const reply = await run.press(OFFICER, "Post");
    assert.doesNotMatch(reply, /Posted in|Press Post again|Nothing was posted/u, item.name);
    const saved = readStoredPost(run, drafted.id);
    assert.equal(saved.status, "pending", item.name);
    assert.equal(saved.recovery_reason, item.name === "429" ? "rate_limited" : "ambiguous_send", item.name);
    await run.press(OFFICER, "Post");
    assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1, `${item.name} does not resend on repeat click`);
  }
});

test("a failed review alert keeps the post recoverable without sending again", async t => {
  const run = open();
  t.after(() => run.database.close());
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  seedPending(run, drafted.id);
  run.database.exec(`CREATE TRIGGER reject_alert BEFORE INSERT ON bot_log_events
    WHEN NEW.key LIKE 'channel-post-unknown:%' BEGIN SELECT RAISE(ABORT, 'alert failed'); END`);

  const recover = (tick: number) => runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, tick * CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  await recover(1);
  assert.equal(readStoredPost(run, drafted.id).status, "pending");
  assert.notEqual(readAttemptRow(run, drafted.id), null);
  run.database.exec("DROP TRIGGER reject_alert");
  assert.equal((await recover(2)).unknown, 1);
  assert.equal(readStoredPost(run, drafted.id).status, "unknown");
  assert.equal(readAttemptRow(run, drafted.id), null);
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post-unknown:${drafted.id}`)?.["n"], 1);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);
});

test("a crash before the attempt row opens the draft again and sends nothing", async t => {
  const run = open();
  t.after(() => run.database.close());
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);

  run.database.prepare("UPDATE channel_posts SET status = 'pending', decided_by = ?, decided_at = ?, claimed_at = ?, attempt = 1 WHERE id = ?")
    .run(OFFICER, NOW, NOW, drafted.id);

  const summary = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(summary, { scanned: 1, posted: 0, unknown: 0, deferred: 0, skipped: 0 });
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);
  assert.equal(run.fake.edits.length, 0);
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'channel-post-unknown:%'").get()?.["n"], 0);

  const reopened = readStoredPost(run, drafted.id);
  assert.equal(reopened.status, "draft");
  assert.equal(reopened.posted_message_id, null);
  assert.equal(reopened.decided_by, null);
  assert.equal(reopened.decided_at, null);
  assert.equal(reopened.claimed_at, null);
  assert.equal(reopened.recovery_attempts, 0);
  assert.equal(reopened.recovery_reason, null);

  assert.equal(await run.press(OFFICER, "Post"), `Posted in <#${PROFESSIONS}>.`);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1);
  assert.equal(readStoredPost(run, drafted.id).status, "posted");
  assert.equal(readAttemptRow(run, drafted.id), null);
});

test("a crash after the attempt row with an empty channel gives unknown and never sends again", async t => {
  const run = open();
  t.after(() => run.database.close());
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);

  seedPending(run, drafted.id);

  const summary = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(summary, { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0, "recovery never sends a new message when proof is absent");

  const saved = readStoredPost(run, drafted.id);
  assert.equal(saved.status, "unknown");
  assert.equal(saved.posted_message_id, null);
  assert.equal(saved.claimed_at, null);
  assert.equal(saved.recovery_reason, "unconfirmed");
  assert.equal(readAttemptRow(run, drafted.id), null);

  const alerts = run.database.prepare("SELECT key, line FROM bot_log_events WHERE key = ?").all(`channel-post-unknown:${drafted.id}`);
  assert.equal(alerts.length, 1);
  assert.match(String(alerts[0]?.["line"]), new RegExp(`Channel post ${drafted.id} for <#${PROFESSIONS}>.*needs review`, "u"));
  assert.equal(String(alerts[0]?.["line"]).includes("Felweed"), false, "operator alert excludes post text");
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /Couldn't confirm whether it posted/u);
  assert.deepEqual(run.fake.edits.at(-1)?.body.components, []);

  const retryReply = await run.press(OFFICER, "Post");
  assert.match(retryReply, /couldn't confirm whether this posted/iu);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);

  const repeat = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS * 2), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(repeat, { scanned: 0, posted: 0, unknown: 0, deferred: 0, skipped: 0 });
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'channel-post-unknown:%'").get()?.["n"], 1);
});

test("a marked message in the newest 25 is adopted and no POST is made", async t => {
  const run = open();
  t.after(() => run.database.close());
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  const id = drafted.id;
  const existingId = "840000000000000040";
  const marked = withHiddenMarker({ content: herbs.text }, channelPostMarker(id)).content ?? "";
  run.fake.history.push({ id: existingId, channel_id: PROFESSIONS, content: marked, author: { id: BOT } });

  for (let index = 1; index <= 24; index += 1) {
    run.fake.history.push({ id: String(BigInt(existingId) + BigInt(index)), channel_id: PROFESSIONS, content: `later ${index}`, author: { id: OTHER } });
  }

  assert.equal(await run.press(OFFICER, "Post"), `Posted in <#${PROFESSIONS}>.`);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);
  const saved = readStoredPost(run, id);
  assert.equal(saved.status, "posted");
  assert.equal(saved.posted_message_id, existingId);
  assert.equal(readAttemptRow(run, id), null);
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", new RegExp(`Posted in <#${PROFESSIONS}> by <@${OFFICER}>: https://discord\\.com/channels/${GUILD}/${PROFESSIONS}/${existingId}$`, "u"));
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post:${id}`)?.["n"], 1);
});

test("a recovery claim stops the attempt writes of the first runner", async t => {
  const beginRace = open();
  t.after(() => beginRace.database.close());
  const drafted = await beginRace.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  const id = drafted.id;

  beginRace.fake.nextHistoryHandlers.push(() => {
    beginRace.database.prepare("UPDATE channel_posts SET attempt = attempt + 1, claimed_at = ?, recovery_attempts = recovery_attempts + 1 WHERE id = ? AND status = 'pending'")
      .run(shiftIso(NOW, CHANNEL_POST_LEASE_MS), id);

    return Response.json([]);
  });

  const reply = await beginRace.press(OFFICER, "Post");
  assert.match(reply, /still being checked/u);
  assert.equal(readAttemptRow(beginRace, id), null);
  assert.equal(beginRace.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);

  const updateRace = open();
  t.after(() => updateRace.database.close());
  const updDraft = await updateRace.tool(OFFICER, herbs);
  assert.ok(updDraft.id !== undefined);
  const updId = updDraft.id;
  seedPending(updateRace, updId, 0, "840000000000000050");

  let cursor = 840_000_000_000_000_050n;

  for (let page = 0; page < 10; page += 1) {
    const isLast = page === 9;

    updateRace.fake.nextHistoryHandlers.push(() => {
      if (isLast) {
        updateRace.database.prepare("UPDATE channel_posts SET attempt = attempt + 1, claimed_at = ?, recovery_attempts = recovery_attempts + 1 WHERE id = ? AND status = 'pending'")
          .run(shiftIso(NOW, CHANNEL_POST_LEASE_MS * 2), updId);
      }

      return Response.json(Array.from({ length: 100 }, () => ({ id: String(++cursor), channel_id: PROFESSIONS, content: "noise", author: { id: OTHER } })));
    });
  }

  const summary = await runEffect(restartedEnv(updateRace), runChannelPostMaintenance(restartedEnv(updateRace), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(updateRace.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(summary, { scanned: 1, posted: 0, unknown: 0, deferred: 1, skipped: 0 });
  assert.equal(readAttemptRow(updateRace, updId)?.scan_after, null);
});

test("reconciliation rejects spoofed author, other post marker, unmarked text, wrong channel, duplicates, and receipt collisions", async t => {
  const negativeCases = ["spoofed-author", "other-post-marker", "unmarked-bot", "wrong-channel", "duplicate-marker"] as const;

  for (const mode of negativeCases) {
    const run = open();
    t.after(() => run.database.close());
    const drafted = await run.tool(OFFICER, herbs);
    assert.ok(drafted.id !== undefined, mode);
    const id = drafted.id;
    const ownMarked = withHiddenMarker({ content: herbs.text }, channelPostMarker(id)).content ?? "";
    const otherMarked = withHiddenMarker({ content: herbs.text }, channelPostMarker(id + 99)).content ?? "";

    seedPending(run, id);

    if (mode === "spoofed-author") run.fake.history.push({ id: "840000000000000010", channel_id: PROFESSIONS, content: ownMarked, author: { id: OTHER } });
    else if (mode === "other-post-marker") run.fake.history.push({ id: "840000000000000010", channel_id: PROFESSIONS, content: otherMarked, author: { id: BOT } });
    else if (mode === "unmarked-bot") run.fake.history.push({ id: "840000000000000010", channel_id: PROFESSIONS, content: herbs.text, author: { id: BOT } });
    else if (mode === "wrong-channel") {
      run.fake.nextHistoryHandlers.push(() => Response.json([{ id: "840000000000000010", channel_id: GENERAL, content: ownMarked, author: { id: BOT } }]));
    } else {
      run.fake.history.push({ id: "840000000000000010", channel_id: PROFESSIONS, content: ownMarked, author: { id: BOT } });
      run.fake.history.push({ id: "840000000000000011", channel_id: PROFESSIONS, content: ownMarked, author: { id: BOT } });
    }

    const summary = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
    assert.deepEqual(summary, { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 }, mode);
    const saved = readStoredPost(run, id);
    assert.equal(saved.status, "unknown", mode);
    assert.equal(saved.posted_message_id, null, mode);
    assert.equal(saved.recovery_reason, mode === "duplicate-marker" ? "duplicate" : "unconfirmed", mode);
    assert.equal(readAttemptRow(run, id), null, mode);
    assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0, mode);
    assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post-unknown:${id}`)?.["n"], 1, mode);
  }

  const positive = open();
  t.after(() => positive.database.close());
  const drafted = await positive.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  const marked = withHiddenMarker({ content: herbs.text }, channelPostMarker(drafted.id)).content ?? "";
  seedPending(positive, drafted.id);
  positive.fake.history.push({ id: "840000000000000020", channel_id: PROFESSIONS, content: marked, author: { id: OTHER } });
  positive.fake.history.push({ id: "840000000000000021", channel_id: PROFESSIONS, content: marked, author: { id: BOT } });
  assert.deepEqual(await runEffect(restartedEnv(positive), runChannelPostMaintenance(restartedEnv(positive), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(positive.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 1, unknown: 0, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(positive, drafted.id).posted_message_id, "840000000000000021");
  assert.equal(readAttemptRow(positive, drafted.id), null);

  const collision = open();
  t.after(() => collision.database.close());
  const first = await collision.tool(OFFICER, herbs);
  const second = await collision.tool(OFFICER, { ...herbs, text: "Second herb call-out." });
  assert.ok(first.id !== undefined && second.id !== undefined);
  const sharedMessageId = "840000000000000030";
  collision.database.prepare("UPDATE channel_posts SET status = 'posted', posted_message_id = ?, decided_by = ?, decided_at = ? WHERE id = ?")
    .run(sharedMessageId, OFFICER, NOW, first.id);
  seedPending(collision, second.id);
  const secondMarked = withHiddenMarker({ content: "Second herb call-out." }, channelPostMarker(second.id)).content ?? "";
  collision.fake.history.push({ id: sharedMessageId, channel_id: PROFESSIONS, content: secondMarked, author: { id: BOT } });
  assert.deepEqual(await runEffect(restartedEnv(collision), runChannelPostMaintenance(restartedEnv(collision), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(collision.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(collision, first.id).posted_message_id, sharedMessageId);
  assert.equal(readStoredPost(collision, second.id).status, "unknown");
  assert.equal(readStoredPost(collision, second.id).recovery_reason, "duplicate");
  assert.equal(readAttemptRow(collision, second.id), null);
});

test("head_before_post bounds the forward scan, multi-page scans resume across ticks, and scan limits mark unknown", async t => {
  const run = open();
  t.after(() => run.database.close());
  const floor = "840000000000000050";
  run.fake.history.push({ id: floor, channel_id: PROFESSIONS, content: "earlier channel message", author: { id: OTHER } });
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  const id = drafted.id;
  let acceptedId = "";
  run.fake.nextPostHandlers.push((channel, body) => {
    for (let index = 1; index <= 1_005; index += 1) {
      run.fake.history.push({ id: String(BigInt(floor) + BigInt(index)), channel_id: channel, content: `noise ${index}`, author: { id: OTHER } });
    }

    acceptedId = String(BigInt(floor) + 1_006n);
    run.fake.posts.push({ channel, body, status: 200, messageId: acceptedId });
    run.fake.history.push({ id: acceptedId, channel_id: channel, content: body.content ?? "", author: { id: BOT } });

    return Response.json({});
  });

  await run.press(OFFICER, "Post");
  assert.equal(readAttemptRow(run, id)?.head_before_post, floor);

  const tick1 = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(tick1, { scanned: 1, posted: 0, unknown: 0, deferred: 1, skipped: 0 });
  assert.equal(run.fake.historyRequests[0]?.after, null);
  assert.equal(run.fake.historyRequests[0]?.limit, "25");
  assert.equal(run.fake.historyRequests[1]?.after, floor);
  assert.equal(run.fake.historyRequests.length, 11);
  const mid = readStoredPost(run, id);
  assert.equal(mid.status, "pending");
  assert.equal(readAttemptRow(run, id)?.scan_after, String(BigInt(floor) + 1_000n));
  assert.equal(mid.recovery_reason, "scanning");

  const tick2 = await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS * 2), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(tick2, { scanned: 1, posted: 1, unknown: 0, deferred: 0, skipped: 0 });
  assert.equal(run.fake.historyRequests[11]?.after, String(BigInt(floor) + 1_000n));
  assert.equal(readStoredPost(run, id).posted_message_id, acceptedId);
  assert.equal(readAttemptRow(run, id), null);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1);

  const limited = open();
  t.after(() => limited.database.close());
  const limDraft = await limited.tool(OFFICER, herbs);
  assert.ok(limDraft.id !== undefined);
  seedPending(limited, limDraft.id, MAX_JOB_ATTEMPTS - 1);
  let cursor = 850_000_000_000_000_000n;

  for (let page = 0; page < 10; page += 1) {
    limited.fake.nextHistoryHandlers.push(() => Response.json(Array.from({ length: 100 }, () => ({ id: String(++cursor), channel_id: PROFESSIONS, content: "busy", author: { id: OTHER } }))));
  }

  const limSummary = await runEffect(restartedEnv(limited), runChannelPostMaintenance(restartedEnv(limited), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(limited.fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(limSummary, { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(limited, limDraft.id).recovery_reason, "scan_limit");
  assert.equal(readAttemptRow(limited, limDraft.id), null);
  assert.equal(limited.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post-unknown:${limDraft.id}`)?.["n"], 1);
});

test("history read failures: 403/404 and revoked READ_MESSAGE_HISTORY mark unknown, transient 500 defers then recovers or caps", async t => {
  for (const status of [403, 404] as const) {
    const run = open();
    t.after(() => run.database.close());
    const drafted = await run.tool(OFFICER, herbs);
    assert.ok(drafted.id !== undefined);
    seedPending(run, drafted.id);
    run.fake.nextHistoryHandlers.push(() => new Response("denied", { status }));
    assert.deepEqual(await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
    assert.equal(readStoredPost(run, drafted.id).recovery_reason, "history_unreadable");
    assert.equal(readAttemptRow(run, drafted.id), null);
    assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post-unknown:${drafted.id}`)?.["n"], 1);
  }

  const revoked = open();
  t.after(() => revoked.database.close());
  const revDraft = await revoked.tool(OFFICER, herbs);
  assert.ok(revDraft.id !== undefined);
  seedPending(revoked, revDraft.id);
  const marked = withHiddenMarker({ content: herbs.text }, channelPostMarker(revDraft.id)).content ?? "";
  let revId = 860_000_000_000_000_000n;
  revoked.fake.nextHistoryHandlers.push(() => Response.json([
    { id: String(++revId), channel_id: PROFESSIONS, content: marked, author: { id: BOT } },
    ...Array.from({ length: 99 }, () => ({ id: String(++revId), channel_id: PROFESSIONS, content: "x", author: { id: OTHER } })),
  ]));
  revoked.fake.nextHistoryHandlers.push(() => Response.json([]));
  revoked.fake.channelOverwrites.set(PROFESSIONS, [deny(GUILD, HISTORY)]);
  assert.deepEqual(await runEffect(restartedEnv(revoked), runChannelPostMaintenance(restartedEnv(revoked), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(revoked.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(revoked, revDraft.id).recovery_reason, "history_unreadable");
  assert.equal(readAttemptRow(revoked, revDraft.id), null);

  const transient = open();
  t.after(() => transient.database.close());
  const trDraft = await transient.tool(OFFICER, herbs);
  assert.ok(trDraft.id !== undefined);
  seedPending(transient, trDraft.id);
  transient.fake.nextHistoryHandlers.push(() => new Response("outage", { status: 500 }));
  assert.deepEqual(await runEffect(restartedEnv(transient), runChannelPostMaintenance(restartedEnv(transient), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(transient.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 0, deferred: 1, skipped: 0 });
  assert.equal(readStoredPost(transient, trDraft.id).status, "pending");
  assert.equal(readStoredPost(transient, trDraft.id).recovery_reason, "scan_transient");
  transient.fake.history.push({ id: "860000000000000500", channel_id: PROFESSIONS, content: withHiddenMarker({ content: herbs.text }, channelPostMarker(trDraft.id)).content ?? "", author: { id: BOT } });
  assert.deepEqual(await runEffect(restartedEnv(transient), runChannelPostMaintenance(restartedEnv(transient), shiftIso(NOW, CHANNEL_POST_LEASE_MS * 2), withDiscordGlobalLimit(transient.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 1, unknown: 0, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(transient, trDraft.id).posted_message_id, "860000000000000500");
  assert.equal(readAttemptRow(transient, trDraft.id), null);

  const capped = open();
  t.after(() => capped.database.close());
  const capDraft = await capped.tool(OFFICER, herbs);
  assert.ok(capDraft.id !== undefined);
  seedPending(capped, capDraft.id, MAX_JOB_ATTEMPTS - 1);
  capped.fake.nextHistoryHandlers.push(() => new Response("outage", { status: 500 }));
  assert.deepEqual(await runEffect(restartedEnv(capped), runChannelPostMaintenance(restartedEnv(capped), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(capped.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(readStoredPost(capped, capDraft.id).recovery_reason, "history_unreadable");
  assert.equal(readAttemptRow(capped, capDraft.id), null);
  assert.equal(capped.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`channel-post-unknown:${capDraft.id}`)?.["n"], 1);
});

test("definite rejections (400, 403, 404) reopen to draft and retry with the same nonce; stale 403 does not reopen", async t => {
  for (const status of [400, 403, 404] as const) {
    const run = open();
    t.after(() => run.database.close());
    const drafted = await run.tool(OFFICER, herbs);
    assert.ok(drafted.id !== undefined);
    run.fake.nextPostStatuses.push(status);

    const firstReply = await run.press(OFFICER, "Post");

    if (status === 403) assert.equal(firstReply, `I don't have permission to post in <#${PROFESSIONS}>. Nothing was posted.`);
    else assert.match(firstReply, /Nothing was posted/u);
    const reopened = readStoredPost(run, drafted.id);
    assert.equal(reopened.status, "draft");
    assert.equal(reopened.decided_by, null);
    assert.equal(reopened.decided_at, null);
    assert.equal(reopened.claimed_at, null);
    assert.equal(readAttemptRow(run, drafted.id), null);

    const secondReply = await run.press(OFFICER, "Post");
    assert.equal(secondReply, `Posted in <#${PROFESSIONS}>.`);
    const attempts = run.fake.posts.filter(post => post.channel === PROFESSIONS);
    assert.equal(attempts.length, 2);
    const expectedNonce = await nonceFor(`channel-post:${drafted.id}`);
    assert.equal(attempts[0]?.body.nonce, expectedNonce);
    assert.equal(attempts[1]?.body.nonce, expectedNonce);
    assert.equal(attempts[1]?.body.enforce_nonce, true);
    assert.equal(readStoredPost(run, drafted.id).status, "posted");
    assert.equal(readAttemptRow(run, drafted.id), null);
  }

  const stale = open();
  t.after(() => stale.database.close());
  const staleDraft = await stale.tool(OFFICER, herbs);
  assert.ok(staleDraft.id !== undefined);
  let releasePost: ((response: Response) => void) | undefined;
  let notifyStarted = (): void => undefined;
  const postStarted = new Promise<void>(resolve => { notifyStarted = resolve; });
  stale.fake.nextPostHandlers.push(() => new Promise<Response>(resolve => {
    releasePost = resolve;
    notifyStarted();
  }));

  const firstClick = stale.press(OFFICER, "Post");
  await Promise.race([postStarted, firstClick]);
  assert.ok(releasePost);
  assert.deepEqual(await runEffect(restartedEnv(stale), runChannelPostMaintenance(restartedEnv(stale), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(stale.fake.transport, createDiscordGlobalLimit()))), { scanned: 1, posted: 0, unknown: 1, deferred: 0, skipped: 0 });
  releasePost(new Response("forbidden", { status: 403 }));
  const staleReply = await firstClick;
  assert.match(staleReply, /couldn't confirm/iu);
  assert.equal(readStoredPost(stale, staleDraft.id).status, "unknown");
  assert.equal(readAttemptRow(stale, staleDraft.id), null);
});

test("a delayed pending preview cannot overwrite the recovered post", async t => {
  const run = open();
  t.after(() => run.database.close());
  await run.tool(OFFICER, herbs);
  run.fake.nextPostHandlers.push((channel, body, allocateId) => {
    run.fake.history.push({ id: allocateId(), channel_id: channel, content: body.content ?? "", author: { id: BOT } });

    return Response.json({});
  });
  const transport = run.fake.transport;
  const recover = () => runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  t.mock.method(run.fake, "transport", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") await recover();

    return transport(input, init);
  });

  await run.press(OFFICER, "Post");
  await recover();
  assert.equal(run.status(), "posted");
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /^Posted in/u);
  assert.equal(run.fake.edits.length, 1);
});

test("late malformed replies cannot replace a final recovery preview", async t => {
  for (const accepted of [true, false]) {
    const run = open();
    t.after(() => run.database.close());
    await run.tool(OFFICER, herbs);
    let edits = -1;
    run.fake.nextPostHandlers.push(async (channel, body, allocateId) => {
      if (accepted) run.fake.history.push({ id: allocateId(), channel_id: channel, content: body.content ?? "", author: { id: BOT } });
      await runEffect(restartedEnv(run), runChannelPostMaintenance(restartedEnv(run), shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit())));
      edits = run.fake.edits.length;

      return Response.json({});
    });

    const reply = await run.press(OFFICER, "Post");
    assert.equal(run.status(), accepted ? "posted" : "unknown");
    assert.equal(run.fake.edits.length, edits, "the previous attempt cannot edit the preview");
    assert.match(reply, accepted ? /Posted in/u : /couldn't confirm/iu);
  }
});

test("concurrent Post sends once, and Edit and Discard are blocked while pending or unknown", async t => {
  const run = open();
  t.after(() => run.database.close());
  const drafted = await run.tool(OFFICER, herbs);
  assert.ok(drafted.id !== undefined);
  let releasePost: ((response: Response) => void) | undefined;
  let notifyStarted = (): void => undefined;
  const postStarted = new Promise<void>(resolve => { notifyStarted = resolve; });
  run.fake.nextPostHandlers.push((channel, body, allocateId) => new Promise<Response>(resolve => {
    releasePost = response => {
      const id = allocateId();
      run.fake.posts.push({ channel, body, status: 200, messageId: id });
      run.fake.history.push({ id, channel_id: channel, content: body.content ?? "", author: { id: BOT } });
      resolve(response);
    };

    notifyStarted();
  }));

  const first = run.press(OFFICER, "Post");
  await Promise.race([postStarted, first]);
  assert.ok(releasePost);
  const second = await run.press(OFFICER, "Post");
  assert.match(second, /still being checked/u);
  assert.match(await run.press(OFFICER, "Discard"), /still being checked/u);
  assert.match(await run.press(OFFICER, "Edit"), /still being checked/u);
  const editCustomId = run.fake.posts.find(post => post.channel === REQUEST_CHANNEL)?.body.components?.[0]?.components.find(button => button.label === "Edit")?.custom_id ?? "";
  const modalSubmit = await runPrepared(run.env, prepareChannelPostComponent({ id: "9", type: 5, actorId: OFFICER, token: "t", channelId: REQUEST_CHANNEL, customId: editCustomId, values: new Map([["text", "Mutated while pending"]]), selectedValues: [], messageId: null }, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
  assert.ok(modalSubmit);
  assert.match(decodeDataContent(await modalSubmit.json()).data.content, /still being checked/u);
  assert.equal(readStoredPost(run, drafted.id).content, herbs.text);

  releasePost(Response.json({ id: "840000000000000099" }));
  assert.equal(await first, `Posted in <#${PROFESSIONS}>.`);
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 1);

  const unk = open();
  t.after(() => unk.database.close());
  const unkDraft = await unk.tool(OFFICER, herbs);
  assert.ok(unkDraft.id !== undefined);
  unk.database.prepare("UPDATE channel_posts SET status = 'unknown', decided_by = ?, decided_at = ?, recovery_reason = 'unconfirmed' WHERE id = ?")
    .run(OFFICER, NOW, unkDraft.id);
  assert.match(await unk.press(OFFICER, "Discard"), /couldn't confirm/iu);
  assert.match(await unk.press(OFFICER, "Edit"), /couldn't confirm/iu);
  assert.equal(readStoredPost(unk, unkDraft.id).status, "unknown");
});

test("migration 168 preserves existing rows and converts unreceipted posted rows to unknown", t => {
  const target = "168_channel_post_recovery.sql";

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  migrateBefore(db, target);
  db.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, created_at) VALUES ('r1', 'c1', ?, ?, 'draft text', 'draft', ?, ?)").run(MEMBER, PROFESSIONS, REQUEST_CHANNEL, NOW);
  db.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, posted_message_id, decided_by, created_at, decided_at) VALUES ('r2', 'c2', ?, ?, 'posted text', 'posted', ?, '840000000000000001', ?, ?, ?)").run(MEMBER, PROFESSIONS, REQUEST_CHANNEL, MEMBER, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, posted_message_id, decided_by, created_at, decided_at) VALUES ('r3', 'c3', ?, ?, 'lost receipt', 'posted', ?, NULL, ?, ?, ?)").run(MEMBER, PROFESSIONS, REQUEST_CHANNEL, MEMBER, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, decided_by, created_at, decided_at) VALUES ('r4', 'c4', ?, ?, 'discarded text', 'discarded', ?, ?, ?, ?)").run(MEMBER, PROFESSIONS, REQUEST_CHANNEL, MEMBER, NOW, NOW);

  migrate(db, [target]);

  const alerts = db.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'channel-post-unknown:%'").all();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.["key"], "channel-post-unknown:3");
  assert.doesNotMatch(String(alerts[0]?.["line"]), /lost receipt/u);
  const rows = db.prepare("SELECT request_id, status, posted_message_id, attempt, recovery_attempts, recovery_reason FROM channel_posts ORDER BY id ASC").all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { request_id: "r1", status: "draft", posted_message_id: null, attempt: 0, recovery_attempts: 0, recovery_reason: null },
    { request_id: "r2", status: "posted", posted_message_id: "840000000000000001", attempt: 0, recovery_attempts: 0, recovery_reason: null },
    { request_id: "r3", status: "unknown", posted_message_id: null, attempt: 0, recovery_attempts: 0, recovery_reason: "missing_receipt" },
    { request_id: "r4", status: "discarded", posted_message_id: null, attempt: 0, recovery_attempts: 0, recovery_reason: null },
  ]);
});

test("migration 188 moves pending channel post scan state to post_once_attempts and drops old columns", async t => {
  const target = "188_channel_post_once.sql";

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const remaining = migrateBefore(db, target);
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', '2026-01-01T00:00:00Z')").run(OFFICER);

  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, created_at) VALUES (1, 'r1', 'c1', ?, ?, 'public', 'draft text', 'draft', ?, ?)").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, NOW);
  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, posted_message_id, decided_by, created_at, decided_at) VALUES (2, 'r2', 'c2', ?, ?, 'public', 'posted text', 'posted', ?, '840000000000000001', ?, ?, ?)").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, OFFICER, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, decided_by, created_at, decided_at) VALUES (3, 'r3', 'c3', ?, ?, 'public', 'discarded text', 'discarded', ?, ?, ?, ?)").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, OFFICER, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, decided_by, created_at, decided_at, recovery_reason) VALUES (4, 'r4', 'c4', ?, ?, 'public', 'unknown text', 'unknown', ?, ?, ?, ?, 'unconfirmed')").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, OFFICER, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, decided_by, created_at, decided_at, attempt, claimed_at, head_before_post, scan_after, scan_match_id, recovery_attempts, recovery_reason) VALUES (5, 'r5', 'c5', ?, ?, 'public', 'inflight cursor', 'pending', ?, ?, ?, ?, 2, ?, '840000000000000100', '840000000000000200', NULL, 1, 'scanning')").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, OFFICER, NOW, NOW, NOW);
  db.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, status, preview_channel_id, decided_by, created_at, decided_at, attempt, claimed_at, head_before_post, scan_after, scan_match_id, recovery_attempts, recovery_reason) VALUES (6, 'r6', 'c6', ?, ?, 'public', 'inflight null', 'pending', ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, 0, NULL)").run(OFFICER, PROFESSIONS, REQUEST_CHANNEL, OFFICER, NOW, NOW, NOW);

  migrate(db, remaining);

  const attempts = db.prepare(`
    SELECT job_key, channel_id, head_before_post, scan_after, scan_match_id, origin
    FROM post_once_attempts
    WHERE job_key LIKE 'channel-post:%'
    ORDER BY job_key ASC
  `).all();

  assert.deepEqual(attempts.map(row => ({ ...row })), [
    { job_key: "channel-post:5", channel_id: PROFESSIONS, head_before_post: "840000000000000100", scan_after: "840000000000000200", scan_match_id: null, origin: "attempt" },
    { job_key: "channel-post:6", channel_id: PROFESSIONS, head_before_post: null, scan_after: null, scan_match_id: null, origin: "attempt" },
  ]);

  const baseReadByIdSql = "SELECT id, request_id, requester_id, target_channel_id, target_audience, content, ping_everyone, status, preview_channel_id, preview_message_id, posted_message_id, decided_by, attempt, claimed_at, head_before_post, scan_after, scan_match_id, recovery_attempts, recovery_reason FROM channel_posts WHERE id = ?";
  assert.throws(() => db.prepare(baseReadByIdSql).get(5), /no such column/iu);

  const fake = discord();
  const acceptedId = "840000000000000205";
  fake.history.push({ id: acceptedId, channel_id: PROFESSIONS, content: withHiddenMarker({ content: "inflight cursor" }, channelPostMarker(5)).content ?? "", author: { id: BOT } });
  const env: WithDb<ChannelPostEnv> = { DB: new SqliteD1(db), DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, DISCORD_GM_ROLE_ID: GM_ROLE, DISCORD_RANK_ROLE_IDS: JSON.stringify({ member: MEMBER_ROLE, officer: OFFICER_ROLE, gm: GM_ROLE }) };

  const summary = await runEffect(env, runChannelPostMaintenance(env, shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(summary, { scanned: 2, posted: 1, unknown: 1, deferred: 0, skipped: 0 });
  assert.equal(fake.posts.length, 0);
  assert.equal(fake.historyRequests[0]?.after, "840000000000000200");
  assert.deepEqual({ ...db.prepare("SELECT status, posted_message_id FROM channel_posts WHERE id = 5").get() }, { status: "posted", posted_message_id: acceptedId });
  assert.deepEqual({ ...db.prepare("SELECT status, posted_message_id, recovery_reason FROM channel_posts WHERE id = 6").get() }, { status: "unknown", posted_message_id: null, recovery_reason: "unconfirmed" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key LIKE 'channel-post:%'").get()?.["n"], 0);
});

const SNOWFLAKE_SEGMENT = /^\d{17,20}$/u;

interface ChannelPostParityMeasurement {
  readonly discord: readonly string[];
  readonly outcome: string;
}

interface ChannelPostParityReport {
  readonly happy_post: ChannelPostParityMeasurement;
  readonly lost_reply_send: ChannelPostParityMeasurement;
  readonly lost_reply_recover: ChannelPostParityMeasurement;
  readonly refusal_post: ChannelPostParityMeasurement;
}

function normalizeChannelPostDiscordPath(rawUrl: string): string {
  const url = new URL(rawUrl);
  const withoutApi = url.pathname.replace(/^\/api\/v\d+/u, "");

  const segments = withoutApi.split("/").map((segment, index, all) => {
    if (segment === GUILD) return ":guild";

    if (segment === PROFESSIONS) return ":target";

    if (segment === REQUEST_CHANNEL) return ":preview";

    if (segment === OFFICER) return ":officer";

    if (segment === BOT) return ":bot";

    if (SNOWFLAKE_SEGMENT.test(segment)) {
      const prev = all[index - 1];

      if (prev === "messages") return ":message";

      return ":id";
    }

    return segment;
  });

  const params = new URLSearchParams();

  for (const [key, value] of url.searchParams.entries()) {
    params.append(key, SNOWFLAKE_SEGMENT.test(value) ? ":id" : value);
  }

  const query = params.toString();

  return query.length > 0 ? `${segments.join("/")}?${query}` : segments.join("/");
}

async function measureChannelPostParity(): Promise<ChannelPostParityReport> {
  const openCounted = () => {
    const run = open();
    const counted = countD1(run.d1);
    const calls: string[] = [];
    const baseTransport = run.fake.transport;

    const recordingTransport: typeof fetch = async (input, init) => {
      const rawUrl = String(input instanceof Request ? input.url : input);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      calls.push(`${method} ${normalizeChannelPostDiscordPath(rawUrl)}`);

      return baseTransport(input, init);
    };

    const countedEnv: WithDb<ChannelPostEnv> = { ...run.env, DB: counted };

    const pressCounted = async () => {
      const preview = run.fake.posts.findLast(post => post.channel === REQUEST_CHANNEL);
      const customId = preview?.body.components?.[0]?.components.find(button => button.label === "Post")?.custom_id;

      assert.ok(customId);
      const input: CommandComponentInput = { id: "1", type: 3, actorId: OFFICER, token: "t", channelId: REQUEST_CHANNEL, customId, values: new Map(), selectedValues: [], messageId: null };
      const response = await runPrepared(countedEnv, prepareChannelPostComponent(input, { env: countedEnv, transport: withDiscordGlobalLimit(recordingTransport, createDiscordGlobalLimit()), now: NOW }));

      assert.ok(response);

      return decodeOptionalDataContent(await response.json()).data.content ?? "";
    };

    const recoverCounted = () => runEffect(
      countedEnv,
      runChannelPostMaintenance(countedEnv, shiftIso(NOW, CHANNEL_POST_LEASE_MS), withDiscordGlobalLimit(recordingTransport, createDiscordGlobalLimit())),
    );

    const drainCalls = (): readonly string[] => calls.splice(0, calls.length);

    return { run, counted, pressCounted, recoverCounted, drainCalls };
  };

  const happy = openCounted();

  try {
    await happy.run.tool(OFFICER, herbs);
    happy.drainCalls();

    const measured = await happy.counted.measure(async () => {
      const reply = await happy.pressCounted();

      return `${String(happy.run.status())}:${reply}`;
    });

    const happy_post: ChannelPostParityMeasurement = {
      discord: happy.drainCalls(),
      outcome: measured.value,
    };

    const lost = openCounted();

    try {
      lost.run.fake.setDedupeNonces(false);
      await lost.run.tool(OFFICER, herbs);
      lost.run.fake.nextPostHandlers.push((channel, body, allocateId) => {
        const id = allocateId();
        lost.run.fake.posts.push({ channel, body, status: 500, messageId: id });
        lost.run.fake.history.push({ id, channel_id: channel, content: body.content ?? "", author: { id: BOT } });

        return new Response(JSON.stringify({ message: "HTTP 500" }), { status: 500, headers: { "Content-Type": "application/json" } });
      });
      lost.drainCalls();

      const sendMeasured = await lost.counted.measure(async () => {
        await lost.pressCounted();

        return String(lost.run.status());
      });

      const lost_reply_send: ChannelPostParityMeasurement = {
        discord: lost.drainCalls(),
        outcome: sendMeasured.value,
      };

      const recoverMeasured = await lost.counted.measure(async () => {
        const summary = await lost.recoverCounted();

        return `posted=${summary.posted}:${String(lost.run.status())}`;
      });

      const lost_reply_recover: ChannelPostParityMeasurement = {
        discord: lost.drainCalls(),
        outcome: recoverMeasured.value,
      };

      const refusal = openCounted();

      try {
        await refusal.run.tool(OFFICER, herbs);
        refusal.run.fake.nextPostStatuses.push(403);
        refusal.drainCalls();

        const refusalMeasured = await refusal.counted.measure(async () => {
          await refusal.pressCounted();

          return String(refusal.run.status());
        });

        const refusal_post: ChannelPostParityMeasurement = {
          discord: refusal.drainCalls(),
          outcome: refusalMeasured.value,
        };

        return { happy_post, lost_reply_send, lost_reply_recover, refusal_post };
      } finally {
        refusal.run.database.close();
      }
    } finally {
      lost.run.database.close();
    }
  } finally {
    happy.run.database.close();
  }
}

const CHANNEL_POST_AFTER_PARITY: ChannelPostParityReport = {
  happy_post: {
    discord: [
      "GET /guilds/:guild/channels",
      "GET /guilds/:guild/roles",
      "GET /guilds/:guild/members/:officer",
      "GET /guilds/:guild",
      "GET /channels/:target/messages?limit=25",
      "POST /channels/:target/messages",
      "PATCH /channels/:preview/messages/:message",
    ],
    outcome: `posted:Posted in <#${PROFESSIONS}>.`,
  },
  lost_reply_send: {
    discord: [
      "GET /guilds/:guild/channels",
      "GET /guilds/:guild/roles",
      "GET /guilds/:guild/members/:officer",
      "GET /guilds/:guild",
      "GET /channels/:target/messages?limit=25",
      "POST /channels/:target/messages",
    ],
    outcome: "pending",
  },
  lost_reply_recover: {
    discord: [
      "GET /channels/:target/messages?limit=100&after=0",
      "PATCH /channels/:preview/messages/:message",
    ],
    outcome: "posted=1:posted",
  },
  refusal_post: {
    discord: [
      "GET /guilds/:guild/channels",
      "GET /guilds/:guild/roles",
      "GET /guilds/:guild/members/:officer",
      "GET /guilds/:guild",
      "GET /channels/:target/messages?limit=25",
      "POST /channels/:target/messages",
    ],
    outcome: "draft",
  },
};

test("K9-1 channel posts keep their Discord calls and outcomes", async () => {
  const actual = await measureChannelPostParity();
  assert.deepEqual(actual, CHANNEL_POST_AFTER_PARITY);
});

test("Post on a preview that missed an edit refuses and shows the new text first", async () => {
  const run = open();
  assert.equal((await run.tool(OFFICER, herbs)).outcome, "preview");
  const card = run.fake.posts.findLast(post => post.channel === REQUEST_CHANNEL)?.body;
  const button = (label: string) => card?.components?.[0]?.components.find(item => item.label === label)?.custom_id ?? "";
  const text = "Herb call-out for flasks: bring 80 Felweed.";

  const invokeComponent = async (actorId: string, customId: string, type: 3 | 5, values = new Map<string, string>()) => {
    const input: CommandComponentInput = { id: "1", type, actorId, token: "t", channelId: REQUEST_CHANNEL, customId, values, selectedValues: [], messageId: null };
    const response = await runPrepared(run.env, prepareChannelPostComponent(input, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
    assert.ok(response);

    return response.json();
  };

  const send = async (actorId: string, customId: string, type: 3 | 5, values = new Map<string, string>()) =>
    decodeOptionalDataContent(await invokeComponent(actorId, customId, type, values)).data.content ?? "";

  const modal = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await invokeComponent(OFFICER, button("Edit"), 3));
  run.fake.nextPatchStatuses.push(500);
  await send(OFFICER, modal.data.custom_id, 5, new Map([["text", text]]));
  assert.equal(run.fake.edits.length, 0, "the preview still shows the old text");

  assert.equal(await send(GM, button("Post"), 3), "The draft changed. Check the new text before you press Post again.");
  assert.equal(run.status(), "draft");
  assert.equal(run.fake.posts.filter(post => post.channel === PROFESSIONS).length, 0);

  const refreshed = run.fake.edits.at(-1)?.body;
  assert.equal(refreshed?.embeds?.[0]?.description, text);
  const post = refreshed?.components?.[0]?.components.find(item => item.label === "Post")?.custom_id ?? "";
  assert.equal(await send(GM, post, 3), `Posted in <#${PROFESSIONS}>.`);
  assert.ok(run.fake.posts.findLast(item => item.channel === PROFESSIONS)?.body.content?.startsWith(text));
});

test("concurrent channel draft edits reject stale, racing, and unsigned modal submissions", async () => {
  const run = open();
  assert.equal((await run.tool(OFFICER, herbs)).outcome, "preview");
  const card = run.fake.posts.findLast(post => post.channel === REQUEST_CHANNEL)?.body;
  const editButton = card?.components?.[0]?.components.find(item => item.label === "Edit")?.custom_id ?? "";

  const openModal = async (actorId: string) => {
    const input: CommandComponentInput = { id: "1", type: 3, actorId, token: "t", channelId: REQUEST_CHANNEL, customId: editButton, values: new Map(), selectedValues: [], messageId: null };
    const response = await runPrepared(run.env, prepareChannelPostComponent(input, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
    assert.ok(response);

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await response.json()).data.custom_id;
  };

  const submit = async (actorId: string, customId: string, text: string) => {
    const input: CommandComponentInput = { id: "1", type: 5, actorId, token: "t", channelId: REQUEST_CHANNEL, customId, values: new Map([["text", text]]), selectedValues: [], messageId: null };
    const response = await runPrepared(run.env, prepareChannelPostComponent(input, { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: NOW }));
    assert.ok(response);

    return decodeOptionalDataContent(await response.json()).data.content ?? "";
  };

  const modalOne = await openModal(OFFICER);
  const modalTwo = await openModal(GM);

  const legacyReply = await submit(OFFICER, editButton, "Legacy overwrite");
  assert.match(legacyReply, /open edit again/iu);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = 1").get()?.["content"], herbs.text);

  assert.equal(await submit(OFFICER, modalOne, "First officer edit."), "Saved. Press Post when it looks right.");
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = 1").get()?.["content"], "First officer edit.");

  const staleReply = await submit(GM, modalTwo, "Second officer overwrite.");
  assert.match(staleReply, /open edit again/iu);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = 1").get()?.["content"], "First officer edit.");
  assert.equal(run.fake.edits.at(-1)?.body.embeds?.[0]?.description, "First officer edit.");

  const racingModal = await openModal(GM);
  let raced = false;
  const originalTransport = run.fake.transport;

  const racingTransport: typeof fetch = async (input, init) => {
    const response = await originalTransport(input, init);
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;

    if (!raced && path.endsWith(`/guilds/${GUILD}`)) {
      raced = true;
      run.database.prepare("UPDATE channel_posts SET content = ? WHERE id = 1").run("Competing update after audience check.");
    }

    return response;
  };

  const raceInput: CommandComponentInput = { id: "1", type: 5, actorId: GM, token: "t", channelId: REQUEST_CHANNEL, customId: racingModal, values: new Map([["text", "Loser after audience check."]]), selectedValues: [], messageId: null };
  const raceResponse = await runPrepared(run.env, prepareChannelPostComponent(raceInput, { env: run.env, transport: withDiscordGlobalLimit(racingTransport, createDiscordGlobalLimit()), now: NOW }));
  assert.ok(raceResponse);
  assert.match(decodeOptionalDataContent(await raceResponse.json()).data.content ?? "", /open edit again/iu);
  assert.equal(run.database.prepare("SELECT content FROM channel_posts WHERE id = 1").get()?.["content"], "Competing update after audience check.");
  assert.equal(run.fake.edits.at(-1)?.body.embeds?.[0]?.description, "Competing update after audience check.");
});

test("readChannelAudience unwraps D1Failed wrapping LeaseLost instead of falling back to public", async t => {
  const run = open();
  t.after(() => run.database.close());

  const wrappedTransport = withDiscordGlobalLimit(async () => {
    throw new D1Failed({ operation: "test.readCachedRunRead", cause: new LeaseLost("The run is closed.") });
  }, createDiscordGlobalLimit());

  await assert.rejects(
    runEffect(run.env, readChannelAudience(run.env, wrappedTransport, OFFICER_CHAT)),
    LeaseLost,
  );
  await assert.rejects(
    runEffect(run.env, resolveChannelAudience(run.env, wrappedTransport, OFFICER_CHAT)),
    LeaseLost,
  );

  const nestedTransport = withDiscordGlobalLimit(async () => {
    throw new D1Failed({
      operation: "test.outer",
      cause: new D1Failed({ operation: "test.inner", cause: new LeaseLost("The run is closed.") }),
    });
  }, createDiscordGlobalLimit());

  await assert.rejects(
    runEffect(run.env, readChannelAudience(run.env, nestedTransport, OFFICER_CHAT)),
    LeaseLost,
  );
  await assert.rejects(
    runEffect(run.env, resolveChannelAudience(run.env, nestedTransport, OFFICER_CHAT)),
    LeaseLost,
  );
});
