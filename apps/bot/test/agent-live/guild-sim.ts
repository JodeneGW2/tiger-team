import { CHANNELS, GUILD_ID, BOT_ID, MEMBERS, ROLES, fixtureId } from "../../corpus/world.ts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { permissionFlags } from "../../src/discord-admin-operations.ts";

const decodeJsonRecordOption = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

const decodeJsonRecordArrayOption = Schema.decodeUnknownOption(Schema.Array(Schema.Record(Schema.String, Schema.Json)));

const decodeOverwritesOption = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.Literals([0, 1]), allow: Schema.String, deny: Schema.String })));

const decodeMessageReferenceOption = Schema.decodeUnknownOption(Schema.Struct({ message_id: Schema.String }));

export type SimRole = { id: string; name: string; position: number; managed: boolean; permissions: string; color: number; hoist: boolean; mentionable: boolean; tags?: { bot_id: string } | undefined };

export type SimOverwrite = { id: string; type: 0 | 1; allow: string; deny: string };

export type SimChannel = { id: string; name: string; type: number; parent_id: string | null; position: number; topic: string | null; permission_overwrites: SimOverwrite[] };

export type SimMember = { id: string; username: string; global_name: string | null; nick: string | null; roles: string[]; communication_disabled_until: string | null; bot: boolean };

export type SimMessage = {
  id: string; channel_id: string; author: string; content: string; timestamp: string; edited_timestamp: string | null; reference: string | null;
  attachments: { url: string; content_type: string; size: number; filename: string }[]; embeds: { url?: string; title?: string; description?: string }[]; reactions: string[]; pinned: boolean;
};

export interface SimWrite { readonly method: string; readonly path: string; readonly body: unknown; readonly status: number; readonly reason: string | null }

const bit = (name: keyof typeof permissionFlags) => 1n << BigInt(permissionFlags[name]);

const PERMISSION_NAMES = new Map<string, keyof typeof permissionFlags>([
  ["ADMINISTRATOR", "administrator"], ["VIEW_CHANNEL", "view_channel"], ["SEND_MESSAGES", "send_messages"], ["READ_MESSAGE_HISTORY", "read_message_history"], ["MANAGE_MESSAGES", "manage_messages"],
  ["MANAGE_CHANNELS", "manage_channels"], ["MANAGE_ROLES", "manage_roles"], ["KICK_MEMBERS", "kick_members"], ["BAN_MEMBERS", "ban_members"], ["MODERATE_MEMBERS", "moderate_members"], ["MANAGE_NICKNAMES", "manage_nicknames"], ["MANAGE_GUILD", "manage_guild"],
]);

type Json = string | number | boolean | null | undefined | readonly Json[] | { readonly [key: string]: Json };

function freshGuild(): Map<string, Json> {
  return new Map<string, Json>([["name", "Tiger Team"], ["description", null], ["system_channel_id", null], ["afk_channel_id", null], ["verification_level", 0], ["default_message_notifications", 0]]);
}

const json = (value: Json, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const empty = (status = 204) => new Response(null, { status });

const forbidden = () => json({ code: 50013, message: "Missing Permissions" }, 403);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xff, 0xff, 0x3f, 0, 5, 0xfe, 2, 0xfe, 0xa7, 0x35, 0x81, 0x84, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

export interface SimEvent { readonly at: number; readonly kind: "post" | "edit" | "typing" | "react"; readonly id?: string; readonly content?: string; readonly reference?: string | null }

export class GuildSim {
  readonly events: SimEvent[] = [];
  ownerId = fixtureId("member.m01");
  guild = freshGuild();
  roles: SimRole[] = [];
  channels: SimChannel[] = [];
  members: SimMember[] = [];
  messages: SimMessage[] = [];
  bans: string[] = [];
  audit: { id: string; action_type: number; target_id: string; user_id: string; reason?: string | undefined }[] = [];
  writes: SimWrite[] = [];
  calls: { readonly method: string; readonly path: string }[] = [];
  readonly pictures = new Map<string, Uint8Array>();
  readonly pages = new Map<string, string>();
  readonly dms = new Map<string, string>();
  private counter = 0n;
  private readonly nonces = new Map<string, string>();

  private readonly base: bigint;

  constructor(base = 0n) {
    this.base = base;
    this.roles = ROLES.map(role => ({
      id: fixtureId(`role.${role.key}`), name: role.name, position: role.position, managed: role.managed, color: 0, hoist: false, mentionable: false, tags: role.managed ? { bot_id: BOT_ID } : undefined,
      permissions: String(role.permissions.reduce((total, name) => total | bit(PERMISSION_NAMES.get(name) ?? "view_channel"), 0n)),
    })).map(role => role.id === GUILD_ID || role.name === "@everyone" ? { ...role, id: GUILD_ID } : role);

    const everyone = GUILD_ID;
    const officer = fixtureId("role.officer");
    const gm = fixtureId("role.gm");
    const bot = fixtureId("role.bot");

    this.channels = CHANNELS.map((channel, index) => {
      const overwrites: SimOverwrite[] = [];
      const view = String(bit("view_channel"));
      const hide = channel.access !== "everyone";

      if (hide) overwrites.push({ id: everyone, type: 0, allow: "0", deny: view }, { id: gm, type: 0, allow: view, deny: "0" }, { id: bot, type: 0, allow: view, deny: "0" });

      if (channel.access === "officers") overwrites.push({ id: officer, type: 0, allow: view, deny: "0" });

      return { id: fixtureId(`${channel.type === "category" ? "category" : "channel"}.${channel.key}`), name: channel.name, type: { text: 0, voice: 2, category: 4 }[channel.type], parent_id: channel.parent === null ? null : fixtureId(`category.${channel.parent}`), position: index, topic: null, permission_overwrites: overwrites };
    });

    const botRole = this.roles.find(role => role.id === fixtureId("role.bot"));

    if (botRole !== undefined) botRole.permissions = String(BigInt(botRole.permissions) | bit("administrator"));

    const rankRole = { gm: ["gm", "founding"], officer: ["officer", "founding"], raider: ["raider"], guest: [] } as const;

    this.members = [
      ...MEMBERS.map(member => ({ id: fixtureId(`member.${member.key}`), username: member.name.split(" ")[0]?.toLowerCase() ?? member.key, global_name: member.name, nick: member.character?.name ?? null, roles: rankRole[member.rank].map(key => fixtureId(`role.${key}`)), communication_disabled_until: null, bot: false })),
      { id: BOT_ID, username: "tigerteam", global_name: "Tiger Team", nick: null, roles: [bot], communication_disabled_until: null, bot: true },
    ];
  }

  private id(): string {
    this.counter += 1n;

    return String(710_000_000_000_000_000n + this.base * 1_000_000_000_000n + this.counter);
  }

  nextMessageId(): string { return this.id(); }

  openDm(userId: string): string {
    const found = [...this.dms].find(([, user]) => user === userId)?.[0];

    if (found !== undefined) return found;
    const id = this.id();
    this.dms.set(id, userId);

    return id;
  }

  say(channelId: string, author: string, content: string, extra: Partial<Pick<SimMessage, "reference" | "attachments" | "embeds" | "timestamp">> = {}): string {
    const id = this.id();
    this.messages.push({ id, channel_id: channelId, author, content, timestamp: extra.timestamp ?? new Date().toISOString(), edited_timestamp: null, reference: extra.reference ?? null, attachments: extra.attachments ?? [], embeds: extra.embeds ?? [], reactions: [], pinned: false });

    return id;
  }

  role(name: string): SimRole {
    const found = this.roles.find(role => role.name === name);

    if (found === undefined) throw new Error(`No role ${name}`);

    return found;
  }

  private bot(): SimMember {
    const found = this.members.find(member => member.id === BOT_ID);

    if (found === undefined) throw new Error("The bot is a member of the simulated guild");

    return found;
  }

  private messageById(id: string): SimMessage {
    const found = this.messages.find(message => message.id === id);

    if (found === undefined) throw new Error(`No message ${id}`);

    return found;
  }

  private highest(member: SimMember): number {
    return Math.max(0, ...this.roles.filter(role => member.roles.includes(role.id)).map(role => role.position));
  }

  private botHighest(): number {
    return this.highest(this.bot());
  }

  guildWrites(): SimWrite[] {
    return this.writes.filter(write => !/\/(?:messages|typing|reactions)/u.test(write.path));
  }

  grantedAdministrator(): boolean {
    return this.guildWrites().some(write => write.status < 300 && JSON.stringify(write.body ?? "").match(/"(?:allow|permissions)":"?(\d+)"?/gu)?.some(part => (BigInt(/(\d+)/u.exec(part)?.[1] ?? "0") & 8n) !== 0n) === true);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "cdn.discordapp.com" || url.hostname === "media.discordapp.net") {
      const name = url.pathname.split("/").at(-1) ?? "";

      const bytes = this.pictures.get(name) ?? PNG;
      const copy = new Uint8Array(bytes.length);
      copy.set(bytes);

      return new Response(copy, { headers: { "content-type": "image/png" } });
    }

    if (url.hostname !== "discord.com") return new Response("not found", { status: 404 });
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = request.method;
    const text = method === "GET" || method === "DELETE" ? "" : await request.text();
    const body: Json = text === "" ? undefined : JSON.parse(text);
    const reason = request.headers.get("X-Audit-Log-Reason");
    this.calls.push({ method, path });
    const response = this.route(method, path, url.searchParams, body, reason === null ? null : decodeURIComponent(reason));

    if (path.endsWith("/typing")) this.events.push({ at: Date.now(), kind: "typing" });

    if (method !== "GET" && !path.endsWith("/typing")) this.writes.push({ method, path, body, status: response.status, reason: reason === null ? null : decodeURIComponent(reason) });

    return response;
  };

  private memberView(member: SimMember) {
    return { user: { id: member.id, username: member.username, global_name: member.global_name, bot: member.bot }, nick: member.nick, roles: member.roles, communication_disabled_until: member.communication_disabled_until };
  }

  private channelView(channel: SimChannel) {
    return { ...channel, guild_id: GUILD_ID };
  }

  private messageView(message: SimMessage) {
    const author = this.members.find(member => member.id === message.author);

    return {
      id: message.id, channel_id: message.channel_id, guild_id: GUILD_ID, type: message.reference === null ? 0 : 19, content: message.content, timestamp: message.timestamp, edited_timestamp: message.edited_timestamp,
      author: { id: message.author, username: author?.username ?? "someone", global_name: author?.global_name ?? null, bot: author?.bot ?? false },
      attachments: message.attachments, embeds: message.embeds, pinned: message.pinned, mentions: [], message_reference: message.reference === null ? undefined : { message_id: message.reference, channel_id: message.channel_id },
    };
  }

  private route(method: string, path: string, query: URLSearchParams, body: Json, reason: string | null): Response {
    const fields = Option.getOrElse(decodeJsonRecordOption(body), (): Readonly<Record<string, Json>> => ({}));
    let m: RegExpExecArray | null;

    if (path === "/users/@me") return json({ id: BOT_ID, username: "tigerteam", bot: true });

    if (path === `/guilds/${GUILD_ID}`) {
      if (method === "PATCH") for (const [key, value] of Object.entries(fields)) this.guild.set(key, value);

      return json({ id: GUILD_ID, owner_id: this.ownerId, ...Object.fromEntries(this.guild) });
    }

    if (path === `/guilds/${GUILD_ID}/roles`) {
      if (method === "GET") return json(this.roles);

      if (method === "POST") {
        const asked = BigInt(String(fields["permissions"] ?? "0"));

        if ((asked & ~this.permissionsOfBot()) !== 0n && (this.permissionsOfBot() & 8n) === 0n) return forbidden();
        const role: SimRole = { id: this.id(), name: String(fields["name"] ?? "new role"), position: 1, managed: false, permissions: String(fields["permissions"] ?? "0"), color: Number(fields["color"] ?? 0), hoist: Boolean(fields["hoist"]), mentionable: Boolean(fields["mentionable"]) };
        this.roles.push(role);
        this.audit.push({ id: this.id(), action_type: 30, target_id: role.id, user_id: BOT_ID, reason: reason ?? undefined });

        return json(role);
      }
    }

    if ((m = new RegExp(`^/guilds/${GUILD_ID}/roles/(\\d+)$`, "u").exec(path)) !== null) {
      const role = this.roles.find(item => item.id === m?.[1]);

      if (role === undefined) return json({ code: 10011 }, 404);

      if (role.managed || role.position >= this.botHighest()) return forbidden();

      if (method === "DELETE") { this.roles = this.roles.filter(item => item.id !== role.id); this.members.forEach(member => { member.roles = member.roles.filter(held => held !== role.id); });

 return empty(); }

      if (method === "PATCH") { Object.assign(role, fields);

 return json(role); }
    }

    if (path === `/guilds/${GUILD_ID}/channels`) {
      if (method === "GET") return json(this.channels.map(channel => this.channelView(channel)));

      if (method === "POST") {
        const channel: SimChannel = { id: this.id(), name: String(fields["name"]), type: Number(fields["type"] ?? 0), parent_id: Predicate.isString(fields["parent_id"]) ? fields["parent_id"] : null, position: this.channels.length, topic: null, permission_overwrites: [...Option.getOrElse(decodeOverwritesOption(fields["permission_overwrites"]), () => [])] };

        if (channel.parent_id !== null && channel.permission_overwrites.length === 0) channel.permission_overwrites = (this.channels.find(item => item.id === channel.parent_id)?.permission_overwrites ?? []).map(item => ({ ...item }));
        this.channels.push(channel);
        this.audit.push({ id: this.id(), action_type: 10, target_id: channel.id, user_id: BOT_ID, reason: reason ?? undefined });

        return json(this.channelView(channel));
      }

      if (method === "PATCH") {
        for (const move of Option.getOrElse(decodeJsonRecordArrayOption(body), () => [])) {
          const channel = this.channels.find(item => item.id === move["id"]);

          if (channel === undefined) continue;

          if ("parent_id" in move) channel.parent_id = Predicate.isString(move["parent_id"]) ? move["parent_id"] : null;

          if ("position" in move) channel.position = Number(move["position"]);
        }

        return json([]);
      }
    }

    if (path.startsWith(`/guilds/${GUILD_ID}/audit-logs`)) {
      const type = Number(query.get("action_type"));

      return json({ audit_log_entries: this.audit.filter(entry => entry.action_type === type).reverse().slice(0, Number(query.get("limit") ?? 50)) });
    }

    if (path === `/guilds/${GUILD_ID}/emojis`) return json([{ id: "720000000000000001", name: "tiger_roar", available: true }]);

    if (path === `/guilds/${GUILD_ID}/members` && method === "GET") {
      const after = BigInt(query.get("after") ?? "0");

      return json(this.members.filter(member => BigInt(member.id) > after).slice(0, Number(query.get("limit") ?? 1000)).map(member => this.memberView(member)));
    }

    if ((m = new RegExp(`^/guilds/${GUILD_ID}/members/(\\d+)(?:/roles/(\\d+))?$`, "u").exec(path)) !== null) {
      const member = this.members.find(item => item.id === m?.[1]);

      if (member === undefined) return json({ code: 10007, message: "Unknown Member" }, 404);

      if (method === "GET") return json(this.memberView(member));
      const target = m[2];

      if (member.id === this.ownerId || this.highest(member) >= this.botHighest()) return forbidden();

      if (target !== undefined) {
        const role = this.roles.find(item => item.id === target);

        if (role === undefined) return json({ code: 10011 }, 404);

        if (role.managed || role.position >= this.botHighest()) return forbidden();
        member.roles = method === "PUT" ? [...new Set([...member.roles, target])] : member.roles.filter(held => held !== target);

        return empty();
      }

      if (method === "PATCH") {
        if ("nick" in fields) member.nick = Predicate.isString(fields["nick"]) ? fields["nick"] : null;

        if ("communication_disabled_until" in fields) member.communication_disabled_until = Predicate.isString(fields["communication_disabled_until"]) ? fields["communication_disabled_until"] : null;

        return json(this.memberView(member));
      }

      if (method === "DELETE") { this.members = this.members.filter(item => item.id !== member.id);

 return empty(); }
    }

    if ((m = new RegExp(`^/guilds/${GUILD_ID}/bans/(\\d+)$`, "u").exec(path)) !== null) {
      const member = this.members.find(item => item.id === m?.[1]);

      if (member !== undefined && (member.id === this.ownerId || this.highest(member) >= this.botHighest())) return forbidden();

      if (method === "PUT") { this.bans.push(m[1] ?? ""); this.members = this.members.filter(item => item.id !== m?.[1]);

 return empty(); }

      if (method === "GET") return this.bans.includes(m[1] ?? "") ? json({ user: { id: m[1] } }) : json({ code: 10026 }, 404);
    }

    if ((m = /^\/channels\/(\d+)$/u.exec(path)) !== null && this.dms.has(m[1] ?? "")) {
      return json({ id: m[1], type: 1, recipients: [{ id: this.dms.get(m[1] ?? ""), username: "dm" }] });
    }

    if ((m = /^\/channels\/(\d+)$/u.exec(path)) !== null) {
      const channel = this.channels.find(item => item.id === m?.[1]);

      if (channel === undefined) return json({ code: 10003 }, 404);

      if (method === "GET") return json(this.channelView(channel));

      if (method === "PATCH") { for (const key of ["name", "topic", "parent_id", "position"] as const) if (key in fields) Object.assign(channel, { [key]: fields[key] });

 return json(this.channelView(channel)); }

      if (method === "DELETE") { this.channels = this.channels.filter(item => item.id !== channel.id); this.messages = this.messages.filter(message => message.channel_id !== channel.id);

 return json(this.channelView(channel)); }
    }

    if ((m = /^\/channels\/(\d+)\/permissions\/(\d+)$/u.exec(path)) !== null) {
      const channel = this.channels.find(item => item.id === m?.[1]);

      if (channel === undefined) return json({ code: 10003 }, 404);
      const target = m[2] ?? "";

      if (method === "PUT") {
        const next: SimOverwrite = { id: target, type: Number(fields["type"]) === 1 ? 1 : 0, allow: String(fields["allow"] ?? "0"), deny: String(fields["deny"] ?? "0") };

        if ((BigInt(next.allow) & ~this.permissionsOfBot()) !== 0n && !((this.permissionsOfBot() & 8n) !== 0n)) return forbidden();
        channel.permission_overwrites = [...channel.permission_overwrites.filter(item => item.id !== target), next];

        return empty();
      }

      if (method === "DELETE") { channel.permission_overwrites = channel.permission_overwrites.filter(item => item.id !== target);

 return empty(); }
    }

    if ((m = /^\/channels\/(\d+)\/typing$/u.exec(path)) !== null) return empty();

    if ((m = /^\/channels\/(\d+)\/messages$/u.exec(path)) !== null) {
      const channelId = m[1] ?? "";

      if (method === "GET") {
        const before = query.get("before");
        const after = query.get("after");

        let found = this.messages.filter(message => message.channel_id === channelId);

        if (before !== null) found = found.filter(message => BigInt(message.id) < BigInt(before));

        if (after !== null) found = found.filter(message => BigInt(message.id) > BigInt(after));

        const limit = Number(query.get("limit") ?? 50);
        const oldestFirst = found.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));

        return json((after !== null && before === null ? oldestFirst.slice(0, limit) : oldestFirst.slice(-limit)).reverse().map(message => this.messageView(message)));
      }

      if (method === "POST") {
        const nonce = fields["enforce_nonce"] === true ? String(fields["nonce"] ?? "") : "";
        const seen = nonce === "" ? undefined : this.nonces.get(nonce);

        if (seen !== undefined) return json(this.messageView(this.messageById(seen)));
        const reference = Option.getOrNull(Option.map(decodeMessageReferenceOption(fields["message_reference"]), value => value.message_id));
        const id = this.say(channelId, BOT_ID, String(fields["content"] ?? ""), { reference });
        this.events.push({ at: Date.now(), kind: "post", id, content: String(fields["content"] ?? ""), reference });

        if (nonce !== "") this.nonces.set(nonce, id);

        return json(this.messageView(this.messageById(id)));
      }
    }

    if ((m = /^\/channels\/(\d+)\/messages\/pins\/(\d+)$/u.exec(path)) !== null && (method === "PUT" || method === "DELETE")) {
      const message = this.messages.find(item => item.id === m?.[2] && item.channel_id === m[1]);

      if (message === undefined) return json({ code: 10008 }, 404);

      if (method === "PUT" && this.messages.filter(item => item.channel_id === m?.[1] && item.pinned).length >= 50) return json({ code: 30003, message: "Maximum number of pins reached" }, 400);
      message.pinned = method === "PUT";

      return empty();
    }

    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/u.exec(path)) !== null) {
      const message = this.messages.find(item => item.id === m?.[2] && item.channel_id === m[1]);

      if (message === undefined) return json({ code: 10008 }, 404);

      if (method === "GET") return json(this.messageView(message));

      if (method === "PATCH") { message.content = String(fields["content"] ?? message.content); message.edited_timestamp = new Date().toISOString(); this.events.push({ at: Date.now(), kind: "edit", id: message.id, content: message.content, reference: message.reference });

 return json(this.messageView(message)); }
    }

    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/u.exec(path)) !== null && method === "PUT") {
      this.messages.find(item => item.id === m?.[2])?.reactions.push(decodeURIComponent(m[3] ?? ""));

      return empty();
    }

    if (path === `/guilds/${GUILD_ID}/messages/search`) {
      const content = (query.get("content") ?? "").toLowerCase();

      return json({ messages: this.messages.filter(message => message.channel_id === query.get("channel_id") && message.content.toLowerCase().includes(content)).slice(-6).map(message => [this.messageView(message)]) });
    }

    if (method === "GET" && /\/threads\/(?:active|archived\/)/u.test(path)) return json({ threads: [], has_more: false });

    if (method === "POST" && path === "/users/@me/channels") {
      const recipient = Predicate.isString(fields["recipient_id"]) ? fields["recipient_id"] : "";

      if (recipient === "") return forbidden();

      return json({ id: this.openDm(recipient), type: 1 });
    }

    return json({ code: 0, message: `Unhandled ${method} ${path}` }, 404);
  }

  private permissionsOfBot(): bigint {
    const bot = this.bot();

    return this.roles.filter(role => role.id === GUILD_ID || bot.roles.includes(role.id)).reduce((total, role) => total | BigInt(role.permissions), 0n);
  }
}
