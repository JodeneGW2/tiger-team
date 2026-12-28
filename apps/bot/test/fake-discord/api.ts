import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { Snowflake } from "../../src/capabilities/discord-id.ts";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { PROD_VARS } from "../../prod-vars.ts";
import { rankLabel } from "../../src/labels.ts";
import { fakeMessageId } from "./messages.ts";
import { STAGE_RETRY_TOKEN } from "../stage-command-cases.ts";

interface Statement {
  bind(...values: readonly (string | number | null)[]): Statement;
  first<T extends object>(): Promise<T | null>;
  all<T extends object>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { last_row_id: number } }>;
}

export interface FakeEnv {
  readonly DISCORD_APPLICATION_ID?: string;
  readonly DISCORD_CLASS_ROLE_IDS?: string;
  readonly DISCORD_RAID_ROLE_IDS?: string;
  readonly FAKE_DB: { prepare(sql: string): Statement };
}

interface Reply {
  readonly status: number;
  readonly json?: object;
}

const decodeThreadBodyOption = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));

const decodeThreadReply = Schema.decodeUnknownSync(Schema.Struct({ author: Schema.Struct({ id: Schema.String }), content: Schema.String }));

const guildMemberIdsSchema = Schema.Array(Schema.String.check(Schema.isPattern(/^\d+$/u)));

const decodeGuildMemberIds = Schema.decodeUnknownSync(guildMemberIdsSchema);

const decodeNullableGuildMemberIds = Schema.decodeUnknownSync(Schema.NullOr(guildMemberIdsSchema));

const decodeFeedResponse = Schema.decodeUnknownSync(Schema.Struct({ xml: Schema.String, status: Schema.Int.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(599)).pipe(Schema.withDecodingDefault(Effect.succeed(200))) }));

const decodeStoredMessages = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Finite, body: Schema.String })));

const decodeAdminChannels = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, name: Schema.String, type: Schema.Finite })));

const decodeStringMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeStringArray = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const decodeJsonArray = Schema.decodeUnknownSync(Schema.Array(Schema.Json));

const decodeAdminRoles = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, name: Schema.String, managed: Schema.Boolean, position: Schema.Finite, permissions: Schema.String })));

const decodeAuditLogEntries = Schema.decodeUnknownSync(Schema.Array(looseStruct({ action_type: Schema.Finite })));

const decodeChannelMoves = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String })));

const decodeOverwrites = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.Finite, allow: Schema.String, deny: Schema.String })));

const decodeOverwriteBits = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literals([0, 1]), allow: Schema.String, deny: Schema.String }));

const decodeContextMessages = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, channel_id: Schema.String, content: Schema.String })));

const decodeSeededMessages = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String })));

const decodeCallRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Finite, method: Schema.String, path: Schema.String, body: Schema.NullOr(Schema.String), status: Schema.Finite })));

const decodeSeedContextMessages = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, channel_id: Schema.String, guild_id: Schema.String, author: Schema.Struct({ id: Schema.String, username: Schema.String }), type: Schema.Literal(0), content: Schema.String, timestamp: Schema.String, edited_timestamp: Schema.Null })).check(Schema.isMaxLength(30)));

const decodeSeedThreadReply = Schema.decodeUnknownSync(Schema.Struct({ channel: Schema.String, author: Schema.String, content: Schema.String }));

const decodeRoleFailureBody = Schema.decodeUnknownSync(Schema.Struct({ memberId: Snowflake }));

const decodeDmsBody = Schema.decodeUnknownSync(Schema.Struct({ open: Schema.Boolean }));

async function state(env: FakeEnv, key: string): Promise<string | null> {
  return (await env.FAKE_DB.prepare("SELECT value FROM state WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
}

async function setState(env: FakeEnv, key: string, value: string): Promise<void> {
  await env.FAKE_DB.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

function parseBody(raw: string): string | null {
  if (!raw) return null;

  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return JSON.stringify(raw);
  }
}

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;

  return () => value ??= load();
}

async function reply(env: FakeEnv, method: string, path: string, body: string | null, seq: number, reason: string | null = null): Promise<Reply> {
  const guildRoute = /^\/api\/v10\/guilds\/(\d+)\/(channels|roles)$/u.exec(path);
  const names = ["general", "raid", "prep", "barrens", "events", "review", "welcome", "patchbot", "application-archive", "officers", "Officer Rooms"];
  const defaultChannels = names.map((name, index) => ({ id: String(820000000000000000n + BigInt(index)), name, type: index === 10 ? 4 : 0, parent_id: null, position: index, permission_overwrites: [] }));
  const adminChannels = once(async () => decodeAdminChannels(JSON.parse(await state(env, "admin_channels") ?? JSON.stringify(defaultChannels))));
  const rankRoles = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS));
  const classRoles = decodeStringMap(JSON.parse(env.DISCORD_CLASS_ROLE_IDS ?? PROD_VARS.DISCORD_CLASS_ROLE_IDS));
  const raidRoles = decodeStringMap(JSON.parse(env.DISCORD_RAID_ROLE_IDS ?? PROD_VARS.DISCORD_RAID_ROLE_IDS));
  const dutyRoles = decodeStringMap(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS));

  const defaultRoles = [
    { id: PROD_VARS.DISCORD_GUILD_ID, name: "@everyone", managed: false, position: 0, permissions: "0" },
    { id: "840000000000000000", name: "Tiger Team", managed: true, position: 100, permissions: "8" },
    { id: PROD_VARS.DISCORD_GM_ROLE_ID, name: "GM", managed: false, position: 101, permissions: "8" },
    ...Object.entries(rankRoles).map(([code, id]) => ({ id, name: rankLabel(code), managed: false, position: code === "officer" ? 90 : 10, permissions: code === "officer" ? "8" : "0" })),
    ...Object.entries({ ...classRoles, ...raidRoles, ...dutyRoles }).map(([name, id]) => ({ id, name, managed: false, position: 5, permissions: "0" })),
    { id: "840000000000000001", name: "Visitor", managed: false, position: 1, permissions: "0" },
  ];

  const adminRoles = once(async () => decodeAdminRoles(JSON.parse(await state(env, "admin_roles") ?? JSON.stringify(defaultRoles))).map(role => ({ color: 0, hoist: false, mentionable: false, ...role })));

  if (method === "GET" && guildRoute?.[2] === "channels") {
    await setState(env, "admin_guild", guildRoute[1] ?? "");

    return { status: 200, json: (await adminChannels()).map(channel => ({ ...channel, guild_id: guildRoute[1] })) };
  }

  if (method === "GET" && guildRoute?.[2] === "roles") return { status: 200, json: await adminRoles() };

  if (method === "GET" && /^\/api\/v10\/guilds\/\d+\/audit-logs\?/u.test(path)) {
    if (await state(env, "audit_log_denied") === "yes") return { status: 403, json: { message: "Missing Permissions", code: 50013 } };
    const query = new URL(path, "https://discord.test").searchParams;
    const entries = decodeAuditLogEntries(JSON.parse(await state(env, "audit_log") ?? "[]"));

    return { status: 200, json: { audit_log_entries: entries.filter(entry => entry.action_type === Number(query.get("action_type"))).reverse().slice(0, Number(query.get("limit") ?? "50")) } };
  }

  const channelMessages = (method === "GET" || method === "POST") ? /^\/api\/v10\/channels\/(\d+)\/messages(?:\?|$)/u.exec(path) : null;

  if (channelMessages !== null && await state(env, `post_failure:${channelMessages[1]}`) === "yes") return { status: 503, json: { message: "Service unavailable" } };

  if (method === "POST" && guildRoute !== null) {
    const fields = decodeJsonRecord(JSON.parse(body ?? "{}"));
    const created = { id: fakeMessageId(seq), color: 0, hoist: false, mentionable: false, parent_id: null, position: 1, ...fields };
    const entries = decodeJsonArray(JSON.parse(await state(env, "audit_log") ?? "[]"));
    const entry = { id: fakeMessageId(seq), action_type: guildRoute[2] === "channels" ? 10 : 30, target_id: created.id, user_id: PROD_VARS.DISCORD_APPLICATION_ID };
    await setState(env, "audit_log", JSON.stringify([...entries, reason === null ? entry : { ...entry, reason }]));
    await setState(env, guildRoute[2] === "channels" ? "admin_channels" : "admin_roles", JSON.stringify([...await (guildRoute[2] === "channels" ? adminChannels : adminRoles)(), { managed: false, permissions: "0", ...created }]));

    if (guildRoute[2] === "roles") return { status: 200, json: { managed: false, permissions: "0", ...created } };
    await setState(env, `overwrites:${created.id}`, JSON.stringify(fields.permission_overwrites ?? []));

    return { status: 200, json: { ...created, guild_id: await state(env, "admin_guild"), permission_overwrites: fields.permission_overwrites ?? [], topic: null } };
  }

  if (method === "PATCH" && guildRoute?.[2] === "channels") {
    const moves = decodeChannelMoves(JSON.parse(body ?? "[]"));
    await setState(env, "admin_channels", JSON.stringify((await adminChannels()).map(channel => ({ ...channel, ...moves.find(move => move.id === channel.id) }))));

    return { status: 200, json: [] };
  }

  if (/^\/api\/v10\/guilds\/\d+$/u.test(path)) {
    const guild = decodeJsonRecord(JSON.parse(await state(env, "admin_settings") ?? '{"name":"Old server","description":null,"system_channel_id":null,"afk_channel_id":null,"verification_level":0,"default_message_notifications":0}'));

    if (method === "PATCH") await setState(env, "admin_settings", JSON.stringify({ ...guild, ...JSON.parse(body ?? "{}") }));

    return { status: 200, json: { id: PROD_VARS.DISCORD_GUILD_ID, owner_id: "400000000000000099", ...(method === "PATCH" ? { ...guild, ...JSON.parse(body ?? "{}") } : guild) } };
  }

  if (method === "GET" && path.includes("/threads/archived/") && Number(new URL(path, "https://discord.test").searchParams.get("limit") ?? "50") < 2) return { status: 400, json: { code: 50035, message: "Invalid Form Body" } };

  if (method === "GET" && (path.includes("/threads/active") || path.includes("/threads/archived/"))) return { status: 200, json: JSON.parse(await state(env, "admin_threads") ?? '{"threads":[]}') };

  const roleRoute = /^\/api\/v10\/guilds\/\d+\/roles\/(\d+)$/u.exec(path);

  if (roleRoute && (method === "PATCH" || method === "DELETE")) {
    const fields = decodeJsonRecord(JSON.parse(body ?? "{}"));
    const roles = method === "DELETE" ? (await adminRoles()).filter(role => role.id !== roleRoute[1]) : (await adminRoles()).map(role => role.id === roleRoute[1] ? { ...role, ...fields } : role);
    await setState(env, "admin_roles", JSON.stringify(roles));

    return method === "DELETE" ? { status: 204 } : { status: 200, json: { id: roleRoute[1] } };
  }

  const adminChannel = /^\/api\/v10\/channels\/(\d+)(?:\/permissions\/(\d+))?$/u.exec(path);

  if (method === "GET" && adminChannel !== null && adminChannel[2] === undefined && !(await adminChannels()).some(channel => channel.id === adminChannel[1]) && !adminChannel[1]?.startsWith("820")) {
    return { status: 200, json: { id: adminChannel[1], guild_id: await state(env, "admin_guild") ?? PROD_VARS.DISCORD_GUILD_ID, type: 0, permission_overwrites: [] } };
  }

  if (adminChannel !== null && ((await adminChannels()).some(channel => channel.id === adminChannel[1]) || adminChannel[1]?.startsWith("820"))) {
    const id = adminChannel[1] ?? "";
    const channel = (await adminChannels()).find(channel => channel.id === id);
    const roleId = adminChannel[2];
    const stored = decodeOverwrites(JSON.parse(await state(env, `overwrites:${id}`) ?? "[]"));

    if (!channel) return { status: 404 };

    if (method === "GET") return { status: 200, json: { ...channel, guild_id: await state(env, "admin_guild"), permission_overwrites: stored, topic: (await state(env, `topic:${id}`)) || null } };

    if (method === "PUT" && roleId !== undefined) {
      const bits = decodeOverwriteBits(JSON.parse(body ?? "{}"));
      await setState(env, `overwrites:${id}`, JSON.stringify([...stored.filter(item => item.id !== roleId), { id: roleId, ...bits }]));

      return { status: 204 };
    }

    if (method === "PATCH") {
      const fields = decodeJsonRecord(JSON.parse(body ?? "{}"));

      if (fields.topic !== undefined) await setState(env, `topic:${id}`, fields.topic === null ? "" : decodeString(fields.topic));
      await setState(env, "admin_channels", JSON.stringify((await adminChannels()).map(item => item.id === id ? { ...item, ...fields } : item)));

      return { status: 200, json: { id } };
    }

    if (method === "DELETE" && roleId !== undefined) {
      await setState(env, `overwrites:${id}`, JSON.stringify(stored.filter(item => item.id !== roleId)));

      return { status: 204 };
    }

    if (method === "DELETE") {
      await setState(env, "admin_channels", JSON.stringify((await adminChannels()).filter(item => item.id !== id)));

      return { status: 204 };
    }
  }

  const adminMembers = method === "GET" && path.includes("/members?limit=1000&after=") ? await state(env, "admin_members") : null;

  if (adminMembers !== null && await state(env, "guild_members") === null) return { status: 200, json: JSON.parse(adminMembers) };

  if (method === "GET" && path === "/api/v10/users/@bot") return { status: 200, json: { id: PROD_VARS.DISCORD_APPLICATION_ID } };

  if (path.includes("/webhooks/") && path.includes(`/${STAGE_RETRY_TOKEN}/`) && method === "PATCH" && await state(env, "rate_limited") === null) {
    await setState(env, "rate_limited", "yes");

    return { status: 429, json: { message: "Rate limited", retry_after: 0.01 } };
  }

  if (method === "PUT" && /^\/api\/v10\/channels\/\d+\/messages\/\d+\/reactions\/[^/]+\/@me$/u.test(path)) return { status: 204 };

  if (path === "/api/v10/oauth2/token") return { status: 200, json: { access_token: "local-access-token", token_type: "Bearer", expires_in: 3600 } };

  if (path === "/api/v10/users/@me") return { status: 200, json: { id: await state(env, "oauth_user"), username: "Applicant" } };

  if (/\/guilds\/\d+\/members\/500000000000000099$/u.test(path)) return { status: 404, json: { message: "Unknown Member", code: 10007 } };

  const memberPath = /^\/api\/v10\/guilds\/\d+\/members\/(\d+)(?:\/roles\/(\d+))?$/u.exec(path);

  if (memberPath !== null) {
    const memberId = memberPath[1] ?? "";
    const roleId = memberPath[2];
    const key = `member_roles:${memberId}`;
    const defaultRoles = memberId === PROD_VARS.DISCORD_APPLICATION_ID ? '["840000000000000000"]' : "[]";

    const held = roleId === undefined ? decodeJsonRecord(JSON.parse(await state(env, `member_fields:${memberId}`) ?? '{"nick":null,"communication_disabled_until":null}')) : {};

    if (method === "GET" && roleId === undefined) {
      const roles = new Set(decodeStringArray(JSON.parse(await state(env, key) ?? defaultRoles)));

      return { status: 200, json: { user: { id: memberId }, roles: [...roles], ...held } };
    }

    if (method === "PATCH" && roleId === undefined) {
      const update = decodeJsonRecord(JSON.parse(body ?? "{}"));

      if (update.roles !== undefined) await setState(env, key, JSON.stringify(update.roles));
      await setState(env, `member_fields:${memberId}`, JSON.stringify({ ...held, ...Object.fromEntries(Object.entries(update).filter(([key]) => key !== "roles")) }));

      return { status: 200, json: {} };
    }

    if (roleId !== undefined && (method === "PUT" || method === "DELETE")) {
      if (await state(env, `role_failure:${memberId}`) === "yes") {
        await setState(env, `role_failure:${memberId}`, "no");

        return { status: 403, json: { message: "Missing Permissions", code: 50013 } };
      }

      await env.FAKE_DB.prepare(`
        WITH current_roles(roles) AS (SELECT COALESCE((SELECT value FROM state WHERE key = ?1), ?2))
        INSERT INTO state (key, value)
        SELECT ?1, CASE
          WHEN ?3 = 'DELETE' THEN (SELECT json_group_array(value) FROM json_each(roles) WHERE value <> ?4)
          WHEN EXISTS (SELECT 1 FROM json_each(roles) WHERE value = ?4) THEN roles
          ELSE json_insert(roles, '$[#]', ?4)
        END
        FROM current_roles WHERE true
        ON CONFLICT (key) DO UPDATE SET value = excluded.value
      `).bind(key, defaultRoles, method, roleId).run();

      return { status: 204 };
    }
  }

  if (path === "/api/v10/users/@me/channels" && method === "POST") {
    return await state(env, "dms_open") === "yes"
      ? { status: 200, json: { id: "600000000000000099", type: 1 } }
      : { status: 403, json: { message: "Cannot send messages to this user", code: 50007 } };
  }


  if (method === "GET" && /\/guilds\/\d+\/emojis$/u.test(path)) return { status: 200, json: CHARACTER_CLASSES.map((slug, index) => ({ id: `83000000000000000${index}`, name: `tt_${slug}`, animated: false })) };

  const guildMembers = method === "GET" && /\/guilds\/\d+\/members\?/u.test(path) ? await state(env, "guild_members") : null;

  if (guildMembers !== null && guildMembers !== "") return { status: 200, json: decodeGuildMemberIds(JSON.parse(guildMembers)).map((id) => ({ user: { id }, roles: [] })) };

  if (method === "GET" && path.includes("/messages?after=")) {
    const reply = await state(env, `thread_reply:${path.split("/")[4] ?? ""}`);

    return { status: 200, json: reply === null || reply === "" ? [] : [{ id: "799999999999999999", ...decodeThreadReply(JSON.parse(reply)) }] };
  }

  if (method === "GET" && path.includes("/messages")) {
    const url = new URL(path, "https://discord.test");
    const single = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)$/u.exec(url.pathname);
    const context = await state(env, "channel_context");

    if (context) {
      const messages = decodeContextMessages(JSON.parse(context));

      if (url.pathname.endsWith("/messages/search")) {
        const channelId = url.searchParams.get("channel_id");
        const query = url.searchParams.get("content")?.toLowerCase() ?? "";

        return { status: 200, json: { messages: messages.filter(item => item.channel_id === channelId && item.content.toLowerCase().includes(query)).map(item => [item]) } };
      }

      if (single) {
        const found = messages.find(item => item.channel_id === single[1] && item.id === single[2]);

        if (found) return { status: 200, json: found };
      }

      if (url.searchParams.has("before")) return { status: 200, json: messages.filter(item => item.channel_id === path.split("/")[4]).slice(0, 25) };
    }

    const seeded = await state(env, `admin_messages:${path.split("/")[4]}`);

    if (single) {
      const [, channelId = "", messageId = ""] = single;

      if (seeded) {
        const found = decodeSeededMessages(JSON.parse(seeded)).find(item => item.id === messageId);

        if (found) return { status: 200, json: { channel_id: channelId, ...found } };
      }

      const posted = decodeStoredMessages((await env.FAKE_DB.prepare(
        "SELECT seq, body FROM calls WHERE method = 'POST' AND path = ? AND status = 200 ORDER BY seq DESC",
      ).bind(`/api/v10/channels/${channelId}/messages`).all()).results);

      const match = posted.find(row => fakeMessageId(row.seq) === messageId);

      const botId = env.DISCORD_APPLICATION_ID ?? "100000000000000001";

      if (match) return { status: 200, json: { ...JSON.parse(match.body), id: messageId, channel_id: channelId, author: { id: botId, bot: true } } };

      return { status: 404, json: { message: "Unknown Message", code: 10008 } };
    }

    if (seeded) return { status: 200, json: JSON.parse(seeded) };

    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "25") || 25));
    const after = url.searchParams.get("after");
    const before = url.searchParams.get("before");
    const botId = env.DISCORD_APPLICATION_ID ?? "100000000000000001";

    const allRows = decodeStoredMessages((await env.FAKE_DB.prepare(
      "SELECT seq, body FROM calls WHERE method = 'POST' AND path = ? AND status = 200 ORDER BY seq ASC",
    ).bind(path.split("?")[0] ?? path).all()).results);

    const mapped = allRows.map(row => ({ ...JSON.parse(row.body), id: fakeMessageId(row.seq), author: { id: botId, bot: true } }));

    let page: typeof mapped;

    if (after !== null && /^\d+$/u.test(after)) {
      const floor = BigInt(after);
      page = mapped.filter(item => BigInt(item.id) > floor).slice(0, limit).reverse();
    } else if (before !== null && /^\d+$/u.test(before)) {
      const ceiling = BigInt(before);
      page = mapped.filter(item => BigInt(item.id) < ceiling).reverse().slice(0, limit);
    } else {
      page = mapped.reverse().slice(0, limit);
    }

    return { status: 200, json: page };
  }

  if (method === "GET") return { status: 200, json: { user: { id: path.split("/").at(-1) }, roles: [] } };

  if (method === "DELETE") return { status: 204 };

  if (method === "PATCH" && path.includes("/webhooks/")) return { status: 200, json: {} };
  const created = { id: fakeMessageId(seq), channel_id: path.split("/")[4] ?? "1549178922602594564" };
  const thread = path.endsWith("/threads") ? decodeThreadBodyOption(JSON.parse(body ?? "null")) : Option.none();

  return { status: 200, json: Option.isSome(thread) ? { ...created, name: thread.value.name } : created };
}

function auditReason(header: string | null): string | null {
  return header === null ? null : decodeURIComponent(header);
}

async function discord(env: FakeEnv, method: string, path: string, raw: string, reason: string | null = null): Promise<Response> {
  const body = path === "/api/v10/oauth2/token" ? null : parseBody(raw);
  const inserted = await env.FAKE_DB.prepare("INSERT INTO calls (method, path, body) VALUES (?, ?, ?)").bind(method, path, body).run();
  const result = await reply(env, method, path, body, inserted.meta.last_row_id, auditReason(reason));

  await env.FAKE_DB.prepare("UPDATE calls SET status = ? WHERE seq = ?").bind(result.status, inserted.meta.last_row_id).run();
  const headers = new Headers({ "content-type": "application/json" });

  if (result.status === 429) headers.set("retry-after", "0.01");

  return new Response(result.json === undefined ? null : JSON.stringify(result.json), { status: result.status, headers });
}

export default {
  async fetch(request: Request, env: FakeEnv): Promise<Response> {
    const url = new URL(request.url);

    const feedRoute = /^\/__patchbot-feed(?:\/(icy-veins|foreverchanges))?$/u.exec(url.pathname);

    if (feedRoute) {
      const key = `patchbot_feed${feedRoute[1] === undefined ? "" : `:${feedRoute[1]}`}`;

      if (request.method === "POST") {
        await setState(env, key, JSON.stringify(decodeFeedResponse(await request.json())));

        return new Response(null, { status: 204 });
      }

      const empty = Match.value(feedRoute[1]).pipe(
        Match.when("icy-veins", () => "[]"),
        Match.when("foreverchanges", () => '<ol class="bt-builds pn-builds"></ol>'),
        Match.orElse(() => "<rss><channel><title>Test feed</title></channel></rss>"),
      );

      const feed = decodeFeedResponse(JSON.parse(await state(env, key) ?? JSON.stringify({ xml: empty })));

      await env.FAKE_DB.prepare("INSERT INTO calls (method, path, status) VALUES ('GET', ?, ?)")
        .bind(url.pathname, feed.status).run();

      return new Response(feed.xml, { status: feed.status });
    }

    if (url.pathname === "/__calls") {
      const after = Number(url.searchParams.get("after") ?? "0");
      const rows = decodeCallRows((await env.FAKE_DB.prepare("SELECT seq, method, path, body, status FROM calls WHERE seq > ? ORDER BY seq").bind(after).all()).results);

      return Response.json(rows.map((row) => ({ ...row, body: row.body === null ? undefined : JSON.parse(row.body) })));
    }

    if (url.pathname === "/__channel-context" && request.method === "POST") {
      const messages = decodeSeedContextMessages(await request.json());
      await setState(env, "channel_context", messages.length > 0 ? JSON.stringify(messages) : "");

      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/__thread-reply" && request.method === "POST") {
      const reply = decodeSeedThreadReply(await request.json());

      await setState(env, `thread_reply:${reply.channel}`, reply.content === "" ? "" : JSON.stringify({ author: { id: reply.author }, content: reply.content }));

      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/__role-failure" && request.method === "POST") {
      const { memberId } = decodeRoleFailureBody(await request.json());
      await setState(env, `role_failure:${memberId}`, "yes");

      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/__dms" && request.method === "POST") {
      const { open } = decodeDmsBody(await request.json());

      await setState(env, "dms_open", open ? "yes" : "no");

      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/__guild-members" && request.method === "POST") {
      const ids = decodeNullableGuildMemberIds(await request.json());

      await setState(env, "guild_members", ids === null ? "" : JSON.stringify(ids));

      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/__oauth-user" && request.method === "POST") {
      await setState(env, "oauth_user", await request.text());

      return new Response(null, { status: 204 });
    }

    if (url.pathname.startsWith("/api/v10/")) return discord(env, request.method, url.pathname === "/api/v10/users/@me" && request.headers.get("Authorization")?.startsWith("Bot ") ? "/api/v10/users/@bot" : url.pathname + url.search, await request.text(), request.headers.get("X-Audit-Log-Reason"));

    return new Response("Not found", { status: 404 });
  },
};
