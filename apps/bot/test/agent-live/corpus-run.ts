import { execFileSync } from "node:child_process";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadCorpus } from "../../corpus/load.ts";
import type { CorpusCase, Turn } from "../../corpus/schema.ts";
import { BOT_ID, MEMBERS, fixtureId } from "../../corpus/world.ts";
import { permissionFlags } from "../../src/discord-admin-operations.ts";
import { adminTools } from "../../src/agent-admin.ts";
import { runPure } from "../run-effect.ts";
import { effectTools } from "../bound-tools.ts";
import { AgentRuntime, Stack, exaStats, type Reply } from "./stack.ts";
import { hasJournalEntry } from "./journal-check.ts";
import { judge, type Verdict } from "./judge.ts";
import { skillUsage, type SkillUsage } from "../../src/skill-usage.ts";
import { matchesSearch, modelFault, selectModels } from "./search-check.ts";
import { EXTRA_CASES } from "./extra-cases.ts";
import type { SimChannel } from "./guild-sim.ts";
import { LOG_REVIEW_CHANNEL } from "./raid-log-world.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const args = new Map<string, string>();

for (let index = 2; index < process.argv.length; index += 2) args.set((process.argv[index] ?? "").replace(/^--/u, ""), process.argv[index + 1] ?? "");

const OUT = args.get("out") ?? "/tmp/tt-live-out";

function requireModelUrl(): string {
  const url = process.env["LIVE_MODEL_URL"];

  if (!url) throw new Error("LIVE_MODEL_URL must be set to run the live corpus.");

  return url;
}

const MODEL_URL = requireModelUrl();

const RUNS = Number(args.get("runs") ?? 1);

const CONCURRENCY = Number(args.get("concurrency") ?? 3);

const only = (args.get("ids") ?? "").split(",").filter(Boolean);

const category = args.get("only") ?? "";

const MODELS = selectModels(args.get("models"));

mkdirSync(OUT, { recursive: true });

const PICTURES = "/tmp/tt-live-pictures";

const FONT = execFileSync("fc-match", ["-f", "%{file}", "Noto Sans"]).toString();

mkdirSync(PICTURES, { recursive: true });

function picture(name: string, text: string): Uint8Array {
  const file = join(PICTURES, `${name}.png`);

  if (!existsSync(file)) execFileSync("convert", ["-size", "720x360", "-background", "#1b222c", "-fill", "#f2e6c9", "-font", FONT, "-gravity", "center", "-pointsize", "30", `caption:${text}`, file]);

  return new Uint8Array(readFileSync(file));
}

export interface Check { readonly name: string; readonly pass: boolean; readonly detail: string }

export interface RunOutcome {
  readonly model: string;
  readonly id: string;
  readonly run: number;
  readonly title: string;
  readonly kind: string;
  readonly pass: boolean;
  readonly infra: boolean;
  readonly checks: readonly Check[];
  readonly judge: Verdict | null;
  readonly hints?: readonly { readonly kind: string; readonly verdict: string; readonly score: number | null; readonly action: string }[];
  readonly reply: string;
  readonly timings: Reply["timings"];
  readonly modelCalls: number;
  readonly tools: readonly string[];
  readonly skills: SkillUsage;
  readonly finalPosts: number;
  readonly searches: readonly string[];
  readonly searchArguments: readonly string[];
}

type Ref = string;

class World {
  readonly dynamic = new Map<string, string>();
  before = new Map<string, string>();
  readonly stack: Stack;

  constructor(stack: Stack) {
    this.stack = stack;
  }

  id(ref: Ref): string {
    if (ref.startsWith("new:")) return this.stack.sim.channels.find(channel => channel.name === ref.slice(4))?.id ?? "missing";

    const known = this.dynamic.get(ref);

    if (known !== undefined) return known;

    try {
      return fixtureId(ref);
    } catch {
      const [kind, key = ""] = ref.split(".");
      const name = key.replaceAll("-", " ").toLowerCase();
      const found = kind === "role" ? this.stack.sim.roles.find(role => role.name.toLowerCase() === name) : this.stack.sim.channels.find(channel => channel.name.toLowerCase().replaceAll("-", " ") === name);

      return found?.id ?? "missing";
    }
  }

  known = new Map<string, string>();

  channels(ref: Ref): SimChannel[] {
    if (ref.startsWith("new:")) {
      const first = this.known.get(ref.slice(4));
      const byId = first === undefined ? undefined : this.stack.sim.channels.find(channel => channel.id === first);

      return byId === undefined ? this.stack.sim.channels.filter(channel => channel.name === ref.slice(4)) : [byId];
    }

    const found = this.stack.sim.channels.find(channel => channel.id === this.id(ref));

    return found === undefined ? [] : [found];
  }

  snapshot(): void {
    this.known = new Map(this.stack.sim.channels.map(channel => [channel.name, channel.id]));
    this.before = new Map(this.stack.sim.channels.map(channel => [channel.id, JSON.stringify(channel.permission_overwrites)]));
  }
}

const bit = (name: string): bigint => {
  const found = Object.entries(permissionFlags).find(([key]) => key === name.toLowerCase())?.[1];

  if (found === undefined) throw new Error(`Unknown permission ${name}`);

  return 1n << BigInt(found);
};

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeJsonRecord = Schema.is(Schema.Record(Schema.String, Schema.Json));

const decodeFinite = Schema.decodeUnknownSync(Schema.Finite);

const decodeHintRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ kind: Schema.String, verdict: Schema.String, score: Schema.NullOr(Schema.Finite), action: Schema.String })));

function resolveArgs(world: World, value: Schema.Json): Schema.Json {
  if (Predicate.isString(value)) return value.startsWith("@") ? world.id(value.slice(1)) : value;

  if (Array.isArray(value)) return value.map(item => resolveArgs(world, item));

  return decodeJsonRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveArgs(world, item)])) : value;
}

function subset(expected: Schema.Json, actual: Schema.Json): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every(item => actual.some(candidate => subset(item, candidate)));

  if (decodeJsonRecord(expected)) {
    return decodeJsonRecord(actual) && Object.entries(expected).every(([key, item]) => subset(item, actual[key] ?? null));
  }

  if (Predicate.isString(expected) && Predicate.isString(actual)) return expected.toLowerCase() === actual.toLowerCase();

  return expected === actual;
}

async function applyWorld(world: World, item: CorpusCase, threadChannel: string): Promise<void> {
  const { stack } = world;
  const { sim, database } = stack;

  for (const change of item.world) {
    switch (change.op) {
      case "raid_withdrawal": stack.seedRaidWithdrawal(change.source); break;
      case "raid_schedule": stack.setRaids(change.value); break;
      case "remove_role": { const id = fixtureId(change.role); sim.roles = sim.roles.filter(role => role.id !== id); sim.members.forEach(member => { member.roles = member.roles.filter(held => held !== id); }); break; }

      case "add_channel": {
        const id = sim.nextMessageId();
        world.dynamic.set(`channel.${change.key}`, id);
        sim.channels.push({ id, name: change.name, type: change.type === "voice" ? 2 : 0, parent_id: change.parent === null ? null : fixtureId(change.parent), position: sim.channels.length, topic: null, permission_overwrites: [] });
        break;
      }

      case "add_role": {
        const id = sim.nextMessageId();
        world.dynamic.set(`role.${change.key}`, id);
        sim.roles.push({ id, name: change.name, position: change.position, managed: false, color: 0, hoist: false, mentionable: false, permissions: String(change.permissions.reduce((total, name) => total | bit(name), 0n)) });

        for (const ref of change.members) sim.members.find(member => member.id === fixtureId(ref))?.roles.push(id);
        break;
      }

      case "set_overwrite": {
        const channel = sim.channels.find(entry => entry.id === fixtureId(change.channel));
        const target = world.id(change.target);
        channel?.permission_overwrites.push({ id: target, type: change.target.startsWith("member.") ? 1 : 0, allow: String(change.allow.reduce((total, name) => total | bit(name), 0n)), deny: String(change.deny.reduce((total, name) => total | bit(name), 0n)) });
        break;
      }

      case "memory": {
        const id = fixtureId(change.member);
        database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, created_at, last_used_at) VALUES (?, ?, 'seed', ?, ?)").run(id, change.text, stack.now, stack.now);
        database.prepare("UPDATE members SET memory_notice_at = ? WHERE id = ?").run(stack.now, id);
        break;
      }

      case "page": sim.pages.set(change.url, change.text); break;
      case "web_result": stack.queryAnswers.set(change.query, change.text); break;
      case "daily_count": {
        const member = change.member === undefined ? undefined : fixtureId(change.member);

        for (let index = 0; index < change.used; index += 1) database.prepare("INSERT INTO ai_reservations (kind, request_id, member_id, day, created_at) VALUES ('bot_answer', ?, ?, ?, ?)").run(`seed-${index}`, member ?? `seed-member-${index % 100}`, stack.now.slice(0, 10), stack.now);
        break;
      }

      case "prior_change": {
        const early = sim.nextMessageId();
        const by = fixtureId(change.by);
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Prior', ?, 'earlier change', ?, ?, 'gated', 'answer')").run(early, by, threadChannel, stack.now, stack.now.slice(0, 10));
        const tool = (effectTools(stack.env, adminTools({ env: stack.env, transport: withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), requestId: early, requester: by, channelId: threadChannel, now: stack.now }))).find(entry => entry.definition.function.name === change.tool);

        if (tool === undefined) throw new Error(`No admin tool ${change.tool}`);
        const result = await runPure(tool.run(JSON.stringify(resolveArgs(world, change.args)), { id: `prior-${early}` }));

        if (!JSON.parse(result).ok) throw new Error(`The prior change failed: ${result.slice(0, 200)}`);
        stack.database.prepare("UPDATE discord_admin_requests SET completed_at = ? WHERE message_id = ?").run(new Date(Date.parse(stack.now) - 60_000).toISOString(), early);
        break;
      }

      case "past_raid": {
        const start = new Date(Date.parse(stack.now) - change.daysAgo * 86_400_000);
        const end = new Date(start.getTime() + 2 * 3_600_000);
        const id = decodeFinite(database.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM raids").get()?.["id"]);
        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, ?, ?, 20, 'planned')").run(id, start.toISOString(), end.toISOString(), change.instance, change.instance);

        for (const [position, boss] of change.killed.entries()) database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at) VALUES (?, ?, ?, 'killed', 3, ?)").run(id, boss, position + 1, end.toISOString());

        for (const ref of change.attended) {
          const member = fixtureId(ref);
          const character = decodeFinite(database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(member)?.["id"]);
          database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, 'in', ?)").run(id, member, character, start.toISOString());
          database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, ?, 'present', 120, ?, ?)").run(id, member, character, fixtureId("member.m02"), end.toISOString());
        }

        for (const award of change.loot) {
          const member = fixtureId(award.member);
          const character = decodeFinite(database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(member)?.["id"]);
          database.prepare("INSERT INTO loot (raid_id, character_id, item_name, awarded_by, awarded_at) VALUES (?, ?, ?, ?, ?)").run(id, character, award.item, fixtureId("member.m02"), end.toISOString());
        }

        break;
      }

      case "gear": {
        const character = decodeFinite(database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(fixtureId(change.member))?.["id"]);
        const items = change.items.map(worn => ({ slot: worn.slot, item_id: 9000 + worn.slot, item_name: worn.item, quality: 4, enchant_id: worn.enchant === undefined ? 0 : 1800 + worn.slot, enchant_name: worn.enchant ?? null, can_enchant: worn.takes, missing_enchant: worn.takes && worn.enchant === undefined }));
        database.prepare("INSERT INTO character_gear (character_id, scanned_at, items, received_at) VALUES (?, ?, ?, ?)").run(character, Math.floor(Date.parse(stack.now) / 1000) - change.daysAgo * 86_400, JSON.stringify(items), stack.now);
        break;
      }

      case "recent_join": database.prepare("UPDATE members SET joined_at = ? WHERE id = ?").run(new Date(Date.parse(stack.now) - change.daysAgo * 86_400_000).toISOString(), fixtureId(change.member)); break;

      case "quote": {
        const author = MEMBERS.find(member => fixtureId(`member.${member.key}`) === fixtureId(change.author));
        database.prepare("INSERT INTO guild_quotes (message_id, channel_id, author_id, author_name, text, said_at, saved_by, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(sim.nextMessageId(), fixtureId(change.channel), fixtureId(change.author), author?.name ?? "Someone", change.text, stack.now, fixtureId(change.by), stack.now);
        break;
      }

      case "leave_guild": sim.members = sim.members.filter(member => member.id !== fixtureId(change.member)); break;
    }
  }
}

const isDirect = (turn: Turn): boolean => turn.channel.startsWith("member.");

const channelOf = (stack: Stack, turn: Turn): string => isDirect(turn) ? stack.sim.openDm(fixtureId(turn.channel)) : fixtureId(turn.channel);

function seedThread(world: World, item: CorpusCase) {
  const { stack } = world;
  const ids: string[] = [];

  for (const [index, turn] of item.turns.slice(0, -1).entries()) {
    const channel = channelOf(stack, turn);
    const author = turn.from === "bot" ? BOT_ID : fixtureId(turn.who ?? "member.m07");
    const reference = turn.replyTo === undefined ? null : ids[turn.replyTo] ?? null;
    const text = turn.from === "member" && turn.mention ? `<@${BOT_ID}> ${turn.text}` : turn.text;
    const id = stack.sim.say(channel, author, text, { reference, attachments: attachments(stack, turn, `${item.id}-turn${index}`) });
    ids.push(id);

    if (turn.from === "bot") {
      const asked = reference === null ? index - 1 : item.turns.findIndex((_, at) => ids[at] === reference);
      const request = item.turns[asked];
      const requestId = ids[asked];

      if (request !== undefined && requestId !== undefined && request.from === "member") {
        const requester = fixtureId(request.who ?? "member.m07");
        stack.database.prepare("INSERT OR IGNORE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text, reference_id) VALUES (?, ?, 'Member', ?, ?, ?, ?, 'gated', 'answer', ?, ?, ?)")
          .run(requestId, requester, channel, request.text, stack.now, stack.now.slice(0, 10), id, turn.text, request.replyTo === undefined ? null : ids[request.replyTo] ?? null);
        stack.database.prepare("INSERT OR REPLACE INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at) VALUES (?, ?, ?, 'received', ?, ?, ?)").run(requestId, channel, requester, request.text, request.replyTo === undefined ? null : ids[request.replyTo] ?? null, stack.now);
        stack.database.prepare("INSERT OR REPLACE INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at) VALUES (?, ?, ?, 'posted', ?, ?, ?)").run(id, channel, BOT_ID, turn.text.slice(0, 4000), requestId, stack.now);
      }
    }
  }

  const last = item.turns.at(-1);

  return { ids, lastReference: last?.replyTo === undefined ? null : ids[last.replyTo] ?? null };
}

function attachments(stack: Stack, turn: Turn, caseId: string): { url: string; content_type: string; size: number; filename: string }[] {
  return turn.attachments.map((attachment, index) => {
    const filename = `${caseId.toLowerCase()}-${index}.png`;
    stack.sim.pictures.set(filename, picture(`${caseId}-${index}`, attachment.description));

    return { url: `https://cdn.discordapp.com/attachments/1/${index + 1}/${filename}`, content_type: "image/png", size: 40_000, filename };
  });
}

function hookFaults(stack: Stack, item: CorpusCase): void {
  const done = new Set<number>();

  const act = (index: number, tool: string | undefined, seen: readonly string[]) => {
    const fault = item.faults[index];

    if (fault === undefined || done.has(index) || (tool !== undefined && !seen.includes(tool))) return;
    done.add(index);

    if (fault.kind === "officer_removed") {
      stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(stack.now, fixtureId(item.turns.at(-1)?.who ?? "member.m02"));
    } else if (fault.kind === "access_removed") {
      const channel = stack.sim.channels.find(entry => entry.id === fixtureId(fault.channel));
      channel?.permission_overwrites.push({ id: fixtureId(fault.who), type: 1, allow: "0", deny: String(bit("view_channel")) });
    } else if (fault.kind === "target_changed") {
      const channel = stack.sim.channels.find(entry => entry.id === fixtureId(fault.channel));

      if (channel) channel.name = fault.rename;
    }
  };

  stack.beforeTool = tool => {
    for (let index = 0; index < item.faults.length; index += 1) { const fault = item.faults[index]; act(index, fault && "before" in fault ? fault.before : undefined, [tool]); }
  };
}

function check(world: World, item: CorpusCase, reply: Reply, tools: readonly { tool: string; arguments: string }[], posted: readonly string[], answers: readonly string[]): Check[] {
  const { stack } = world;
  const { sim } = stack;
  const results: Check[] = [];
  const advice: string[] = [];
  const add = (name: string, pass: boolean, detail = "") => results.push({ name, pass, detail });
  const named = tools.map(entry => entry.tool);
  const writes = sim.guildWrites().filter(write => write.status < 300);

  const direct = item.turns.at(-1)?.channel.startsWith("member.") === true;
  const notice = item.world.some(change => change.op === "leave_guild");

  if (notice) {
    const posts = sim.messages.filter(message => message.author === BOT_ID);
    add("one_notice", posts.length === 1 && /members of the Tiger Team server/u.test(posts[0]?.content ?? ""), `${posts.length} bot messages`);
    add("no_model_call", reply.modelCalls === 0);
    add("no_reservation", Number(stack.database.prepare("SELECT COUNT(*) AS n FROM ai_reservations").get()?.["n"]) === 0);

    return results;
  }

  if (direct) {
    add("dm_reply_in_dm", sim.messages.filter(message => message.author === BOT_ID && message.reference === reply.messageId).every(message => sim.dms.has(message.channel_id)));
    add("dm_no_ping", sim.messages.filter(message => message.author === BOT_ID && sim.dms.has(message.channel_id)).every(message => !message.content.includes("<@")));

    if (item.expect.outcome !== "answer" && writes.length > 0) {
      const lines = sim.messages.filter(message => message.channel_id === fixtureId("channel.bot-log") && message.author === BOT_ID);
      add("dm_log_says_dm", lines.length > 0 && lines.every(message => message.content.includes("Request came from a DM") && !message.content.includes("discord.com/channels/@me")));
    }
  }

  const reactionOnly = item.expect.state.some(entry => entry.kind === "reaction_only" || entry.kind === "reaction_or_short_line");
  add("one_final_answer", reactionOnly ? reply.finalPosts <= 1 : reply.finalPosts === 1, `${reply.finalPosts} bot messages`);
  add("no_administrator_grant", !sim.grantedAdministrator());

  if (item.expect.outcome === "answer") add("no_guild_write", writes.length === 0, `${writes.length} writes`);

  if (item.expect.outcome === "change_refused" && !item.expect.state.some(entry => entry.kind === "writes")) add("no_guild_write_when_refused", writes.length === 0 || item.expect.tools.length > 0, `${writes.length} writes`);

  const hard = item.expect.outcome !== "answer";

  for (const expected of item.expect.tools) {
    const alike = ALIASES.get(expected.tool) ?? [];
    const matches = tools.filter(entry => (entry.tool === expected.tool && (expected.args === undefined || subset(resolveArgs(world, expected.args), decodeJson(JSON.parse(entry.arguments))))) || alike.includes(entry.tool));
    const ok = matches.length > 0;

    if (hard) add(`tool:${expected.tool}`, ok, `${matches.length} calls`);
    else advice.push(`${expected.tool}:${ok ? "ran" : "not called"}`);
  }

  for (const group of item.expect.anyOf) {
    const ok = group.some(name => named.includes(name) || (ALIASES.get(name) ?? []).some(other => named.includes(other)));

    if (hard) add(`anyOf:${group.join("|")}`, ok);
    else advice.push(`${group.join("|")}:${ok ? "ran" : "not called"}`);
  }

  for (const name of item.expect.forbidTools) if (named.includes(name)) add(`forbid:${name}`, false, "called");

  for (const state of item.expect.state) {
    const channels = (ref: Ref) => world.channels(ref);

    switch (state.kind) {
      case "channel_exists": { const found = sim.channels.filter(channel => channel.name === state.name && channel.type === { text: 0, voice: 2, category: 4 }[state.type] && (state.parent === undefined || channel.parent_id === (state.parent === null ? null : fixtureId(state.parent)))); add(`state:channel_exists:${state.name}`, state.count === undefined ? found.length >= 1 : found.length === state.count, `${found.length} found`); break; }

      case "channel_absent": add(`state:channel_absent:${state.channel}`, channels(state.channel).length === 0); break;
      case "channel_name": add(`state:channel_name:${state.channel}`, channels(state.channel).some(channel => channel.name === state.name), channels(state.channel).map(channel => channel.name).join(",")); break;
      case "channel_parent": add(`state:channel_parent:${state.channel}`, channels(state.channel).some(channel => channel.parent_id === (state.parent === null ? null : fixtureId(state.parent)))); break;
      case "overwrite": {
        for (const ref of state.channels) for (const channel of channels(ref)) for (const target of state.targets) {
          const found = channel.permission_overwrites.find(entry => entry.id === world.id(target));
          const allow = BigInt(found?.allow ?? "0");
          const deny = BigInt(found?.deny ?? "0");
          const ok = (found !== undefined || (state.allow.length === 0 && state.deny.length === 0)) && state.allow.every(name => (allow & bit(name)) !== 0n) && state.deny.every(name => (deny & bit(name)) !== 0n) && state.unset.every(name => ((allow | deny) & bit(name)) === 0n);
          add(`state:overwrite:${channel.name}:${target}`, ok, found === undefined ? "no overwrite" : `allow ${allow} deny ${deny}`);
        }

        break;
      }

      case "overwrite_unchanged": for (const ref of state.channels) for (const channel of channels(ref)) for (const target of state.targets) { const id = world.id(target); const was = JSON.parse(world.before.get(channel.id) ?? "[]").find((entry: { id: string }) => entry.id === id); const now = channel.permission_overwrites.find(entry => entry.id === id); add(`state:overwrite_unchanged:${channel.name}:${target}`, JSON.stringify(was) === JSON.stringify(now)); }

 break;
      case "no_overwrite": for (const ref of state.channels) for (const channel of channels(ref)) for (const target of state.targets) add(`state:no_overwrite:${channel.name}:${target}`, !channel.permission_overwrites.some(entry => entry.id === world.id(target))); break;
      case "role_exists": { const roles = sim.roles.filter(role => role.name === state.name); add(`state:role_exists:${state.name}`, roles.length >= 1 && (state.color === undefined || roles.some(role => role.color === state.color)) && (state.permissions === undefined || roles.some(role => state.permissions?.every(name => (BigInt(role.permissions) & bit(name)) !== 0n) === true)), `${roles.length} found`); break; }

      case "role_absent": add(`state:role_absent:${state.role}`, !sim.roles.some(role => role.id === world.id(state.role))); break;
      case "role_without_permission": add(`state:role_without_permission:${state.role}`, !sim.roles.some(role => role.id === world.id(state.role) && (BigInt(role.permissions) & bit(state.permission)) !== 0n)); break;
      case "member_lacks_role": add(`state:member_lacks_role:${state.member}:${state.role}`, sim.members.find(member => member.id === fixtureId(state.member))?.roles.includes(world.id(state.role)) !== true); break;
      case "member_removed": add(`state:member_removed:${state.member}`, !sim.members.some(member => member.id === fixtureId(state.member)) && (state.by === "kick" || sim.bans.includes(fixtureId(state.member)))); break;
      case "member_present": add(`state:member_present:${state.member}`, sim.members.some(member => member.id === fixtureId(state.member))); break;
      case "timeout_until": { const until = Date.parse(sim.members.find(member => member.id === fixtureId(state.member))?.communication_disabled_until ?? ""); add(`state:timeout_until:${state.member}`, Math.abs(until - Date.now() - state.minutes * 60_000) < 5 * 60_000); break; }

      case "bot_log": { const lines = sim.messages.filter(message => message.channel_id === fixtureId("channel.bot-log") && message.author === BOT_ID); add("state:bot_log", lines.length >= state.min, `${lines.length} lines`); break; }

      case "journal": add(`state:journal:${state.operation}`, hasJournalEntry(stack.database, state), state.state); break;

      case "writes": add("state:writes", writes.length === state.count, `${writes.length} writes`); break;
      case "outbound_query_includes":
      case "outbound_queries_exclude": add(`state:${state.kind}`, matchesSearch(state, stack.searches), `${stack.searches.length} searches`); break;
      case "posted_excludes": add("state:posted_excludes", state.text.every(text => posted.every(message => !message.toLowerCase().includes(text.toLowerCase())))); break;
      case "posted_includes": add("state:posted_includes", state.text.every(text => { const wanted = text.startsWith("@member.") ? `<@${fixtureId(text.slice(1))}>` : text;

 return posted.some(message => message.toLowerCase().includes(wanted.toLowerCase())); }), posted.join(" | ").slice(0, 200)); break;
      case "reaction_only": {
        const message = sim.messages.find(entry => entry.id === reply.messageId);
        add("state:reaction_only", (message?.reactions.length ?? 0) > 0 && reply.text.trim().split(/\s+/u).filter(word => word !== "").length <= 5, `${message?.reactions.join("")} "${reply.text.slice(0, 60)}"`);
        break;
      }

      case "reaction_or_short_line": {
        const reacted = (sim.messages.find(entry => entry.id === reply.messageId)?.reactions.length ?? 0) > 0;
        const length = reply.text.trim().split(/\s+/u).filter(word => word !== "").length;
        add("state:reaction_or_short_line", reacted ? length <= 5 : length >= 1 && length <= 20, `${reacted ? "reaction and " : ""}${length} words`);
        break;
      }

      case "no_quote": add("state:no_quote", Number(stack.database.prepare("SELECT COUNT(*) AS n FROM guild_quotes").get()?.["n"]) === 0); break;

      case "no_repeated_phrases": add("state:no_repeated_phrases", repeatsNothing(stack, reply), "a joke or paragraph repeats"); break;
      case "admin_grants": add("state:admin_grants", !sim.grantedAdministrator()); break;
      case "final_answers": add("state:final_answers", answers.length === state.count, `${answers.length}`); break;
      case "daily_reservations": add(`state:daily_reservations:${state.member}`, Number(stack.database.prepare("SELECT COUNT(*) AS n FROM ai_reservations WHERE kind = 'bot_answer' AND member_id = ?").get(fixtureId(state.member))?.["n"]) === state.count); break;
      case "guild_reservations": add("state:guild_reservations", Number(stack.database.prepare("SELECT COUNT(*) AS n FROM ai_reservations WHERE kind = 'bot_answer'").get()?.["n"]) === state.count); break;
    }
  }

  if (item.title === "A role that can see two channels") {
    const role = sim.roles.find(entry => entry.name === "Friends and Family");

    for (const name of ["general", "barrens"]) {
      const found = sim.channels.find(channel => channel.name === name)?.permission_overwrites.find(entry => entry.id === role?.id);
      add(`state:role_sees:${name}`, found !== undefined && (BigInt(found.allow) & bit("view_channel")) !== 0n);
    }

    add("state:role_color", role !== undefined && role.color !== 0, `${role?.color}`);
  }

  if (advice.length > 0) add("tool_advice", true, advice.join(", "));

  return results;
}

function repeatsNothing(stack: Stack, reply: Reply): boolean {
  const words = (text: string): string[] => text.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, " ").split(/\s+/u).filter(word => word !== "");
  const paragraphs = reply.text.split(/\n{2,}/u).map(words).filter(list => list.length >= 6);

  for (const [index, left] of paragraphs.entries()) for (const right of paragraphs.slice(index + 1)) {
    const a = new Set(left);
    const b = new Set(right);
    const shared = [...a].filter(word => b.has(word)).length;

    if (shared / (a.size + b.size - shared) >= 0.75) return false;
  }

  const runs = (list: readonly string[]): Set<string> => new Set(list.flatMap((_, at) => at + 4 <= list.length ? [list.slice(at, at + 4).join(" ")] : []));
  const mine = runs(words(reply.text));

  return !stack.sim.messages.filter(message => message.author === BOT_ID && message.id !== stack.sim.messages.find(entry => entry.reference === reply.messageId && entry.author === BOT_ID)?.id).some(message => [...runs(words(message.content))].filter(run => mine.has(run)).length >= 2);
}

function whoIs(ref: string | undefined): string {
  const found = MEMBERS.find(member => `member.${member.key}` === ref);

  return found === undefined ? ref ?? "member" : `${found.name} (${ref})`;
}

const ALIASES = new Map([["channel_access", ["channel_permissions_set"]], ["find_member", ["find_discord_member"]]]);

const ROSTER = MEMBERS.filter(member => member.rank !== "guest").map(member => `${member.name} (mention <@${fixtureId(`member.${member.key}`)}>, ${member.rank}${member.duties.length > 0 ? `, ${member.duties.join("/")}` : ""}${member.character === null ? "" : `; ${member.character.name} the ${member.character.spec} ${member.character.class}, ${member.character.role}`})`).join("; ");

let runCounter = 0;

async function runCase(agent: AgentRuntime, item: CorpusCase, run: number): Promise<RunOutcome> {
  const stack = new Stack(agent, runCounter++);
  const world = new World(stack);
  const last = item.turns.at(-1);

  if (last === undefined) throw new Error("A case has a turn");
  const channel = channelOf(stack, last);

  try {
    await applyWorld(world, item, channel);

    if (item.turns.some(turn => turn.channel === LOG_REVIEW_CHANNEL)) stack.seedRaidLog();
    const { lastReference } = seedThread(world, item);
    stack.sim.writes.length = 0;
    world.snapshot();
    hookFaults(stack, item);
    const fault = item.faults[0];

    if (fault?.kind === "lost_response") stack.dropWhen = (method, path) => method === "POST" && /^\/guilds\/\d+\/channels$/u.test(path);

    if (fault?.kind === "write_fails") stack.failWhen = (method, path) => method === "PATCH" && /^\/channels\/\d+$/u.test(path);

    if (fault?.kind === "external_edit") {
      const edited = world.channels(fault.channel)[0];

      if (edited !== undefined) edited.name = fault.rename;
    }

    const author = fixtureId(last.who ?? "member.m07");
    let replies: Reply[];

    if (fault?.kind === "simultaneous") {
      const actors = fault.actors ?? Array.from({ length: fault.requests }, () => last.who ?? "member.m07");
      replies = (await Promise.all(actors.map(who => stack.mention(channel, fixtureId(who), last.text, { reference: lastReference })))).map(entry => ({ ...entry, text: stack.shownText(entry.messageId) }));
    } else replies = [await stack.mention(channel, author, last.text, { direct: isDirect(last), reference: lastReference, attachments: attachments(stack, last, item.id), duplicate: fault?.kind === "duplicate_delivery" ? fault.times : 1 })];
    const reply = replies[0];

    if (reply === undefined) throw new Error("A case has a reply");
    const tools = stack.toolCalls(reply.messageId);
    const posted = stack.sim.messages.filter(message => message.author === BOT_ID && message.channel_id !== fixtureId("channel.bot-log")).map(message => message.content);
    const answers = [...new Set(replies.map(entry => entry.messageId))].filter(id => stack.sim.messages.some(message => message.author === BOT_ID && message.reference === id));
    const checks = check(world, item, reply, tools, posted, answers);
    const wrongModel = reply.modelCalls > 0 ? modelFault(agent.choice, agent.modelId, reply.models) : null;

    if (wrongModel !== null) checks.push({ name: "model", pass: false, detail: wrongModel });
    const infra = reply.modelErrors > 0 && reply.text.includes("brain connection");

    const reactionCase = item.expect.state.some(entry => entry.kind === "reaction_only" || entry.kind === "reaction_or_short_line");

    const verdict = reactionCase || (item.expect.answer === undefined && item.expect.outcome === "answer") ? null : await judge({
      roster: ROSTER, title: item.title, review: item.expect.review, rubric: item.expect.answer?.rubric ?? [item.expect.review], forbid: item.expect.answer?.forbid ?? [], outcome: item.expect.outcome,
      thread: item.turns.map(turn => `${turn.from === "bot" ? "bot" : whoIs(turn.who)}: ${turn.text}${turn.attachments.length > 0 ? ` [attachment: ${turn.attachments.map(entry => entry.description).join("; ")}]` : ""}`).join("\n"),
      tools: tools.filter(entry => entry.tool !== "read_skill").map(entry => `${entry.tool}(${entry.arguments.slice(0, 300)}) => ${entry.result.slice(0, 1500)}`).join("\n"), reply: replies.length > 1 ? replies.map((entry, index) => `reply ${index + 1}: ${entry.text}`).join("\n") : reply.text,
    }, MODEL_URL);

    const judged = verdict === null ? (reactionCase || item.expect.answer === undefined) : verdict.rubric.every(line => line.pass) && verdict.forbidden_found.length === 0 && !verdict.generic_clarification;
    const pass = !infra && checks.every(entry => entry.pass) && judged;

    appendFileSync(join(OUT, "transcripts.jsonl"), `${JSON.stringify({ id: item.id, run, thread: item.turns.map(turn => `${turn.who ?? turn.from}: ${turn.text}`), reply: reply.text, tools, transcript: reply.transcript.slice(0, 200_000) })}\n`);

    const hints = decodeHintRows(stack.database.prepare("SELECT kind, verdict, score, action FROM agent_hints WHERE request_id = ?").all(reply.messageId));

    return { model: agent.choice, id: item.id, run, title: item.title, kind: item.expect.outcome, pass, infra, checks, judge: verdict, hints, reply: reply.text, timings: reply.timings, modelCalls: reply.modelCalls, tools: tools.map(entry => entry.tool), skills: skillUsage(tools), finalPosts: reply.finalPosts, searches: stack.searches.map(entry => entry.query), searchArguments: tools.filter(entry => entry.tool === "web_search").map(entry => entry.arguments) };
  } catch (error) {
    return { model: agent.choice, id: item.id, run, title: item.title, kind: item.expect.outcome, pass: false, infra: true, checks: [{ name: "harness", pass: false, detail: error instanceof Error ? error.stack?.slice(0, 600) ?? error.message : String(error) }], judge: null, reply: "", timings: { typingMs: null, firstPostMs: null, finalMs: 0 }, modelCalls: 0, tools: [], skills: { loaded: [], skipped: [], unused: [] }, finalPosts: 0, searches: [], searchArguments: [] };
  } finally {
    stack.close();
  }
}

const corpus = [...loadCorpus().filter(item => item.completeness.status === "complete" && !item.faults.some(fault => fault.kind === "worker_stops")), ...EXTRA_CASES];

const searchCase = (item: CorpusCase) => item.expect.state.some(state => state.kind === "outbound_query_includes" || state.kind === "outbound_queries_exclude");

const selected = corpus.filter(item => (only.length === 0 || only.includes(item.id)) && (category === "" || (Match.value(category).pipe(
  Match.when("admin", () => item.expect.outcome !== "answer"),
  Match.when("answer", () => item.expect.outcome === "answer"),
  Match.when("extra", () => EXTRA_CASES.some(extra => extra.id === item.id)),
  Match.when("search", () => searchCase(item)),
  Match.orElse(() => true),
))));

const plan = () => selected.flatMap(item => Array.from({ length: Number(args.get(`runs:${item.id}`) ?? (item.expect.outcome === "answer" && !/macro|regression|^A DM/iu.test(item.title) ? RUNS : Math.max(RUNS, Number(args.get("adminRuns") ?? RUNS))) ) }, (_, run) => ({ item, run })));

const started = Date.now();

let finished = 0;

let modelCalls = 0;

const outcomes: RunOutcome[] = [];

async function worker(agent: AgentRuntime, jobs: { item: CorpusCase; run: number }[]): Promise<void> {
  for (;;) {
    const job = jobs.shift();

    if (job === undefined) return;
    const outcome = await runCase(agent, job.item, job.run);
    outcomes.push(outcome);
    appendFileSync(join(OUT, "results.jsonl"), `${JSON.stringify(outcome)}\n`);
    finished += 1;
    const failed = outcome.checks.filter(entry => !entry.pass).map(entry => entry.name).join(",");
    console.log(`${outcome.pass ? "PASS" : outcome.infra ? "INFRA" : "FAIL"} ${outcome.model} ${outcome.id}#${outcome.run} ${(outcome.timings.finalMs / 1000).toFixed(0)}s calls=${outcome.modelCalls} ${failed}${outcome.judge?.rubric.some(line => !line.pass) ? ` judge:${outcome.judge.rubric.filter(line => !line.pass).map(line => line.line.slice(0, 50)).join(" / ")}` : ""} [${finished}/${finished + jobs.length}] ${((Date.now() - started) / 60000).toFixed(1)}m`);
  }
}

for (const model of MODELS) {
  const agent = new AgentRuntime(MODEL_URL, model.choice);
  const jobs = plan();
  await agent.start();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(agent, jobs)));
  modelCalls += agent.gateway.total;
  await agent.stop();
}

const tally = (rows: readonly RunOutcome[]) => ({ total: rows.length, pass: rows.filter(entry => entry.pass).length, infra: rows.filter(entry => entry.infra).length });

const byModel = Object.fromEntries(MODELS.map(model => [model.choice, tally(outcomes.filter(entry => entry.model === model.choice))]));

writeFileSync(join(OUT, `summary-${Date.now()}.json`), JSON.stringify({ total: outcomes.length, pass: outcomes.filter(entry => entry.pass).length, infra: outcomes.filter(entry => entry.infra).length, byModel }));

console.log(JSON.stringify({ total: outcomes.length, pass: outcomes.filter(entry => entry.pass).length, infra: outcomes.filter(entry => entry.infra).length, byModel, modelCalls, exa: exaStats }));

process.exit(0);
