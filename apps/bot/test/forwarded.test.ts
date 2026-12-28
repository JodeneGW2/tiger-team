import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runReadCache } from "../src/agent-run-reads.ts";
import { forwardable, isForwardBefore, previousMessage } from "../src/forwarded.ts";
import { adoptForward, readIntake } from "../src/outside-content.ts";
import { readPreload } from "../src/channel-context.ts";
import { PROD_VARS } from "../prod-vars.ts";
import type { Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { run as runEffect } from "./run-effect.ts";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";

const decodeForwardable = Schema.decodeUnknownSync(forwardable);

const decodePreviousMessage = Schema.decodeUnknownSync(previousMessage);

const decodeReferenceRow = Schema.decodeUnknownSync(Schema.Struct({ reference_id: Schema.NullOr(Schema.String) }));

const MEMBER = "400000000000000001";

const OTHER = "400000000000000002";

const CHANNEL = "300000000000000001";

const BOT = "100000000000000001";

const LINK = "https://www.wowhead.com/news=383538/josh-greenfield-teases-possible-event";

const idAt = (ms: number) => String((BigInt(ms) - 1_420_070_400_000n) << 22n);

const T = Date.parse("2026-10-22T16:31:00.000Z");

const REQUEST = idAt(T);

const plain = (id: string, author: string, content: string) => ({ id, channel_id: CHANNEL, type: 0, author: { id: author, username: "Someone" }, content, attachments: [], embeds: [], timestamp: new Date(T).toISOString(), edited_timestamp: null });

const forward = (id: string, author = MEMBER, copy: { content: string; embeds?: object[] } = { content: "", embeds: [{ title: "Josh Greenfield Teases Possible Event", url: LINK, description: "Log in to the beta." }] }) => ({
  ...plain(id, author, ""),
  message_reference: { type: 1, message_id: "500000000000000001", channel_id: "300000000000000009" },
  message_snapshots: [{ message: { content: copy.content, attachments: [], embeds: copy.embeds ?? [] } }],
});

test("a forward is read like its forwarded message; another message is unchanged", () => {
  const card = decodeForwardable(forward(idAt(T - 5_000)));

  assert.equal(card.content, `[forwarded message]\nJosh Greenfield Teases Possible Event\nLog in to the beta.\n${LINK}`);
  assert.equal(card.embeds.length, 1);

  const text = decodeForwardable(forward(idAt(T - 5_000), MEMBER, { content: `look ${LINK}` }));

  assert.equal(text.content, `[forwarded message]\nlook ${LINK}`);

  const tagged = decodeForwardable(forward(idAt(T - 5_000), MEMBER, { content: "\u2060\u200c\u200b\u200c", embeds: [{ title: "Blizzard Teases Raid Philosophy", description: `What to expect.\n${LINK}` }] }));

  assert.equal(tagged.content, `[forwarded message]\nBlizzard Teases Raid Philosophy\nWhat to expect.\n${LINK}`);

  const preview = decodeForwardable(forward(idAt(T - 5_000), MEMBER, { content: `look ${LINK}`, embeds: [{ title: "Event", url: LINK }] }));

  assert.equal(preview.content, `[forwarded message]\nlook ${LINK}\nEvent`);

  const normal = plain(idAt(T - 5_000), MEMBER, "hello");

  assert.deepEqual(decodeForwardable(normal), normal);
});

test("a forward whose snapshot leaves out content, attachments or embeds is still read", () => {
  const base = plain(idAt(T - 5_000), MEMBER, "");
  const embedOnly = decodeForwardable({ ...base, message_snapshots: [{ message: { embeds: [{ title: "Event", url: LINK }] } }] });

  assert.equal(embedOnly.content, `[forwarded message]\nEvent\n${LINK}`);
  assert.equal(embedOnly.embeds.length, 1);

  const fileOnly = decodeForwardable({ ...base, message_snapshots: [{ message: { attachments: [{ url: "https://cdn.test/a.png" }] } }] });

  assert.equal(fileOnly.content, "");
  assert.deepEqual(fileOnly.attachments, [{ url: "https://cdn.test/a.png" }]);

  const textOnly = decodeForwardable({ ...base, message_snapshots: [{ message: { content: "plan" } }] });

  assert.equal(textOnly.content, "[forwarded message]\nplan");
});

test("only a recent forward by the same member in the same channel counts as the mention's target", () => {
  const mention = { id: REQUEST, channelId: CHANNEL, author: MEMBER };
  const check = (raw: Raw) => isForwardBefore(decodePreviousMessage(raw), mention);

  assert.equal(check(forward(idAt(T - 5_000))), true);
  assert.equal(check(forward(idAt(T - 5_000), OTHER)), false);
  assert.equal(check(forward(idAt(T - 61_000))), false);
  assert.equal(check({ ...forward(idAt(T - 5_000)), message_reference: { type: 0, message_id: "500000000000000001", channel_id: "300000000000000009" } }), false);
  assert.equal(check(plain(idAt(T - 5_000), MEMBER, LINK)), false);
});

type Raw = ReturnType<typeof plain> | ReturnType<typeof forward>;

interface ForwardFixtureOptions {
  readonly permissions?: string;
  readonly channelType?: number;
  readonly channelGuild?: string;
  readonly joined?: boolean;
  readonly memberStatus?: number;
  readonly channelStatus?: number;
  readonly rolesStatus?: number;
  readonly dmOwner?: string | null;
  readonly dmRecipients?: readonly string[];
  readonly dmGuild?: string;
}

function fixture(before: Raw, reference: string | null = null, options: ForwardFixtureOptions = {}) {
  const { database, d1 } = openMigratedDatabase();
  const env: Env = { ...BOT_ENV_DEFAULTS, AH_FILES: new MemoryAuctionBucket(), ...PROD_VARS, DB: d1, DISCORD_BOT_TOKEN: "synthetic-token", DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_APPLICATION_ID: BOT, FORM_SECRET: "synthetic-form-secret", PUBLIC_SITE_ORIGIN: "https://context.test", ASSETS: { async fetch() { return new Response(null, { status: 404 }); } }, FILES: { async get() { return null; } }, JOBS: { async send() {} }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq", AI: { async run() { return { response: "ready" }; } } };
  database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Nix', 'member', ?)").run(MEMBER, new Date(T).toISOString());
  database.prepare("INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reference_id) VALUES (?, ?, 'Nix', ?, 'what do you think he is alluding to?', ?, '2026-10-22', 'received', ?)").run(REQUEST, MEMBER, CHANNEL, new Date(T).toISOString(), reference);

  if (options.dmOwner !== undefined && options.dmOwner !== null) {
    database.prepare("INSERT INTO dm_channels(channel_id, user_id, created_at) VALUES (?, ?, ?)").run(CHANNEL, options.dmOwner, new Date(T).toISOString());
  }

  const guild = env.DISCORD_GUILD_ID;
  const parent = "300000000000000002";

  const { channelType = 0, channelGuild = guild, joined = true, memberStatus = 200, channelStatus = 200, rolesStatus = 200 } = options;
  const state = { permissions: options.permissions ?? "66560", paths: new Array<string>() };

  const transport: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    state.paths.push(path + url.search);

    if (path === `/guilds/${guild}/roles`) {
      return rolesStatus === 200
        ? Response.json([{ id: guild, name: "@everyone", managed: false, position: 0, permissions: state.permissions }])
        : new Response(null, { status: rolesStatus });
    }

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/guilds/${guild}`) return Response.json({ id: guild, owner_id: "400000000000000099" });

    if (path.includes("/members/")) {
      if (path.endsWith(BOT)) return Response.json({ user: { id: BOT }, roles: [] });

      return memberStatus === 200 ? Response.json({ user: { id: MEMBER }, roles: [] }) : new Response(null, { status: memberStatus });
    }

    if (path === `/guilds/${guild}/channels`) {
      return Response.json([
        { id: parent, type: 0, guild_id: guild, name: "parent", permission_overwrites: [] },
        { id: CHANNEL, type: 0, guild_id: guild, name: "general", permission_overwrites: [] },
      ]);
    }

    if (path === `/channels/${CHANNEL}`) {
      if (channelStatus !== 200) return new Response(null, { status: channelStatus });

      if (options.dmRecipients !== undefined) {
        const recipients = options.dmRecipients.map(id => ({ id, username: "dm" }));

        return Response.json(options.dmGuild === undefined
          ? { id: CHANNEL, type: channelType, recipients }
          : { id: CHANNEL, type: channelType, guild_id: options.dmGuild, recipients });
      }

      return Response.json({ id: CHANNEL, guild_id: channelGuild, type: channelType, parent_id: [10, 11, 12].includes(channelType) ? parent : null, permission_overwrites: [] });
    }

    if (path === `/channels/${CHANNEL}/thread-members/${MEMBER}`) {
      return joined ? Response.json({ id: CHANNEL, user_id: MEMBER }) : new Response(null, { status: 404 });
    }

    if (path === `/channels/${CHANNEL}/messages/${REQUEST}`) return Response.json(plain(REQUEST, MEMBER, "<@100000000000000001> what do you think he is alluding to?"));

    if (path === `/channels/${CHANNEL}/messages/${before.id}`) return Response.json(before);

    if (path === `/channels/${CHANNEL}/messages`) return Response.json([before]);

    return new Response(null, { status: 404 });
  };

  const referenceId = () => decodeReferenceRow(database.prepare("SELECT reference_id FROM bot_requests WHERE message_id = ?").get(REQUEST)).reference_id;

  return { env, transport, state, referenceId, close: () => database.close() };
}

test("a forward sent with a comment becomes the target, and its link reaches the intake and the preload", async () => {
  const forwardId = idAt(T - 3_000);
  const { env, transport, referenceId } = fixture(forward(forwardId));

  await runEffect(env, adoptForward(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
  assert.equal(referenceId(), forwardId);

  const intake = await runEffect(env, readIntake(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, MEMBER));

  assert.deepEqual(intake.links.map(link => link.url), [LINK]);
  assert.equal(intake.links[0]?.preview?.title, "Josh Greenfield Teases Possible Event");

  const preload = await runEffect(env, readPreload(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, MEMBER));

  assert.ok(!("error" in preload));
  assert.match(preload.replyTarget?.content ?? "", /\[forwarded message\]\nJosh Greenfield/u);
});

test("a real reply target, an old forward and another member's forward are not replaced", async () => {
  const reply = fixture(forward(idAt(T - 3_000)), "800000000000000005");

  await runEffect(reply.env, adoptForward(reply.env, withDiscordGlobalLimit(reply.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
  assert.equal(reply.referenceId(), "800000000000000005");

  for (const before of [forward(idAt(T - 120_000)), forward(idAt(T - 3_000), OTHER), plain(idAt(T - 3_000), MEMBER, LINK)]) {
    const other = fixture(before);

    await runEffect(other.env, adoptForward(other.env, withDiscordGlobalLimit(other.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
    assert.equal(other.referenceId(), null);
  }
});

test("adoptForward checks current guild and DM access before reading previous messages", async t => {
  const forwardId = idAt(T - 3_000);

  const blocked: readonly (readonly [string, ForwardFixtureOptions])[] = [
    ["no guild permissions", { permissions: "0" }],
    ["view without history", { permissions: "1024" }],
    ["history without view", { permissions: "65536" }],
    ["foreign guild", { channelGuild: "300000000000000099" }],
    ["unsupported channel type", { channelType: 2 }],
    ["left private thread", { channelType: 12, joined: false }],
    ["left guild", { memberStatus: 404 }],
    ["guild roles outage", { rolesStatus: 503 }],
    ["dm outage", { dmOwner: MEMBER, channelStatus: 503 }],
    ["other user dm owner row", { dmOwner: OTHER, channelType: 1, dmRecipients: [MEMBER] }],
    ["other user dm recipient", { dmOwner: MEMBER, channelType: 1, dmRecipients: [OTHER] }],
    ["group dm", { dmOwner: MEMBER, channelType: 3, dmRecipients: [MEMBER, OTHER] }],
    ["dm row pointing at guild channel", { dmOwner: MEMBER, channelType: 1, dmGuild: "300000000000000099", dmRecipients: [MEMBER] }],
    ["unregistered dm", { channelType: 1, dmRecipients: [MEMBER] }],
  ];

  for (const [label, options] of blocked) {
    const f = fixture(forward(forwardId), null, options);
    t.after(f.close);

    await runEffect(f.env, adoptForward(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
    assert.equal(f.referenceId(), null, label);
    assert.deepEqual(f.state.paths.filter(path => path.includes("/messages")), [], `${label} performs no message read`);

    if (label === "other user dm owner row") assert.deepEqual(f.state.paths, [], "other user DM row calls no Discord endpoint");
  }

  const ownDm = fixture(forward(forwardId), null, { permissions: "0", dmOwner: MEMBER, channelType: 1, dmRecipients: [MEMBER] });
  t.after(ownDm.close);

  await runEffect(ownDm.env, adoptForward(ownDm.env, withDiscordGlobalLimit(ownDm.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
  assert.equal(ownDm.referenceId(), forwardId, "own DM stays allowed even with zero guild channel permissions");
  assert.ok(!ownDm.state.paths.some(path => path.startsWith("/guilds/")), "own DM does not read guild permissions");

  const cachedFixture = fixture(forward(forwardId));
  t.after(cachedFixture.close);
  const cached = runReadCache(REQUEST, cachedFixture.env.DISCORD_GUILD_ID, withDiscordGlobalLimit(cachedFixture.transport, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => T });
  await cached(`https://discord.com/api/v10/guilds/${cachedFixture.env.DISCORD_GUILD_ID}/roles`);
  cachedFixture.state.permissions = "0";
  cachedFixture.state.paths.length = 0;

  await runEffect(cachedFixture.env, adoptForward(cachedFixture.env, cached, REQUEST, MEMBER));
  assert.equal(cachedFixture.referenceId(), null, "revoked access after cached roles is refused");
  assert.deepEqual(cachedFixture.state.paths.filter(path => path.includes("/messages")), [], "revoked cached access performs no message read");
});

test("two simultaneous guild channel reads in one run send one Discord request and both read the body", async t => {
  const f = fixture(forward("300000000000000009"));
  t.after(f.close);
  const cached = runReadCache(REQUEST, f.env.DISCORD_GUILD_ID, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => T });
  const url = `https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/channels`;
  f.state.paths.length = 0;

  const read = discordFetchWithRetry(cached, url, { method: "GET" }, { retryRateLimits: false }).pipe(Effect.orDie);
  const [first, second] = await runEffect(f.env, Effect.all([read, read], { concurrency: "unbounded" }));
  const channelReads = () => f.state.paths.filter(path => path.endsWith("/channels")).length;
  assert.equal(channelReads(), 1, "one request for two simultaneous reads");
  assert.deepEqual(await second.json(), await first.json(), "both callers read the same body");

  const later = await runEffect(f.env, read);
  assert.equal(later.status, 200);
  assert.equal(channelReads(), 1, "the saved read still serves a later call");
});

test("Warcraft Logs links and embeds keep their citation URL without exposing intake handles, preview text, or preview images", async t => {
  const wclUrl = "https://de.forever.warcraftlogs.com/reports/AbCdEfGh12345678";
  const wclImage = "https://assets.warcraftlogs.com/img/chart.png";
  const forwardId = idAt(T - 3_000);

  const forwarded = decodeForwardable(forward(forwardId, MEMBER, {
    content: `Compare ${wclUrl} with ${LINK}`,
    embeds: [
      { title: "Synthetic WCL Title", url: wclUrl, description: "Synthetic WCL Description" },
      { title: "Synthetic Guide Title", url: LINK, description: "Synthetic Guide Description" },
    ],
  }));

  assert.match(forwarded.content, new RegExp(wclUrl, "u"));
  assert.doesNotMatch(forwarded.content, /Synthetic WCL Title|Synthetic WCL Description/u);
  assert.match(forwarded.content, /Synthetic Guide Title/u);

  const f = fixture(forward(forwardId, MEMBER, {
    content: `Compare ${wclUrl} and ${wclImage} with ${LINK}`,
    embeds: [
      { title: "Synthetic WCL Title", url: wclUrl, description: "Synthetic WCL Description", image: { url: "https://images-ext-1.discordapp.net/external/abc/https/assets.rpglogs.com/logo.png" }, thumbnail: { url: "https://media.discordapp.net/attachments/1/2/thumb.png" } },
      { title: "Synthetic Guide Title", url: LINK, description: "Synthetic Guide Description", image: { url: "https://img.example.org/guide.png" } },
    ],
  }));

  t.after(f.close);

  await runEffect(f.env, adoptForward(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));
  const intake = await runEffect(f.env, readIntake(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, MEMBER));

  assert.deepEqual(intake.links.map(link => link.url), [LINK]);
  assert.equal(intake.links[0]?.preview?.title, "Synthetic Guide Title");
  assert.deepEqual(intake.images.map(image => image.url), ["https://img.example.org/guide.png"]);
});
