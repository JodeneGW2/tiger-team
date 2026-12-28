import { toolFailure } from "./store-effects.ts";
import type { Operation } from "./capabilities/contract.ts";
import type { BotOperation } from "./operation-layer.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { withConsumableIds, type BossStrategy, type ConsumableId, type StrategyBody } from "@tiger/core/boss-strategy";
import { DiscordHttpError, type DiscordFetch } from "@tiger/core/discord";
import { foldName } from "@tiger/core/name-fold";
import { isServingOfficer } from "./domain/members.ts";
import { raidIsHeld } from "./domain/raid-commands.ts";
import { D1Failed } from "./stores/d1.ts";
import { StrategyStore, mapStrategyError } from "./stores/strategy-store.ts";
import { audienceAllowsPrivacy, audienceCovers, privacyForAudience, type ChannelAudience, type PrivacyClass } from "./agent-tool-registry.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { resolveChannelAudience, type ChannelAudienceEnv } from "./channel-posts.ts";
import { AdminHttpError } from "./discord-admin-http.ts";
import {
  DraftBossStrategy, draftBossStrategyAction, ReadStrategyPost, readStrategyPostAction,
  SetBossStrategySetup, setBossStrategySetupAction, type StrategyMessage,
} from "./capabilities/boss-strategy.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { Snowflake } from "./capabilities/discord-id.ts";
import { draftLine, postBossStrategyDraft, raidContext } from "./boss-strategy-commands.ts";
import { canDecidePrepDraft } from "./prep-draft-approval.ts";
import { foreverSearch, foreverUseSpell } from "./game-lookup.ts";
import { readRosterNames, shortenOwners, strategyNames, type StrategyNames } from "./strategy-names.ts";
import { ownersOf, readStrategyRoster, rosterView, rosterWarnings, seatClassOf, unseatedCooldownOwners, type StrategySeat } from "./strategy-roster.ts";
import { adminRead } from "./discord-calls.ts";

const SOURCE_WORDS = /\b(?:other guild|another guild|their (?:kill|pull|report|log|raid)|the way they|they did|compared? (?:with|to)|comparison|update from|based on (?:the |a )?(?:log|report|comparison)|from the (?:log|report|comparison)|this draft|fight \d+|report code|version \d+)\b|\bvs\.?\s|warcraftlogs\.com/iu;

const REPORT_CODE = /\b(?=[A-Za-z0-9]{0,15}\d)[A-Za-z0-9]{16}\b/u;

const PLACEHOLDER_OWNER = /\b(?:death knight|demon hunter|druid|evoker|hunter|mage|monk|paladin|priest|rogue|shaman|warlock|warrior|enh|ele|resto|prot|ret|fury|arms|tank|healer|dps)\s*#?\s*\d+\b|\bteam [a-z]\b/iu;

const CLASS_WORD = /\b(druid|hunter|mage|paladin|priest|rogue|shaman|warlock|warrior)s?\b/giu;

function classMismatches(content: StrategyBody, classOf: (owner: string) => string | undefined): string[] {
  return content.phases.flatMap(phase => phase.lines.flatMap(line => {
    const colon = line.indexOf(":");

    if (colon < 1) return [];
    const owners = ownersOf(line.slice(0, colon));
    const played = owners.map(owner => classOf(owner));

    if (owners.length === 0 || played.some(value => value === undefined)) return [];

    const wrong = [...line.matchAll(CLASS_WORD)].flatMap(match => {
      const word = (match[1] ?? "").toLowerCase();

      return played.includes(word) ? [] : [word];
    });

    return wrong.length === 0 ? [] : [`"${line}" calls ${owners.map((owner, i) => `${owner} (${played[i] ?? "?"})`).join(", ")} ${[...new Set(wrong)].join(", ")}.`];
  }));
}

async function exactName(transport: typeof fetch, name: string, kind: "spell" | "item"): Promise<{ readonly name: string; readonly itemIds: readonly number[]; readonly warning?: string }> {
  let found: Awaited<ReturnType<typeof foreverSearch>>;

  try {
    found = await foreverSearch(transport, name, kind);
  } catch (failure) {
    const lease = findLeaseLost(failure);

    if (lease !== null) throw lease;

    return { name, itemIds: [] };
  }

  const same = found.filter(match => foldName(match.name) === foldName(name));
  const [exact] = same;

  if (exact !== undefined) return { name: exact.name, itemIds: [...new Set(same.map(match => match.id))] };
  const close = [...new Set(found.map(match => match.name))].slice(0, 3);

  return { name, itemIds: [], warning: close.length === 0 ? `"${name}" is not ${kind === "item" ? "an item" : "a buff"} on Wowhead.` : `"${name}" is not the exact name of ${kind === "item" ? "an item" : "a buff"}. Wowhead has: ${close.join(", ")}.` };
}

async function consumableId(transport: typeof fetch, name: string, itemIds: readonly number[]): Promise<ConsumableId | null> {
  const [itemId, ...others] = itemIds;

  if (itemId === undefined || others.length > 0) return null;
  const spell = await foreverUseSpell(transport, itemId);

  return spell === null ? { name, item_id: itemId } : { name, item_id: itemId, aura_spell_id: spell };
}

async function exactPullCheck(strategy: BossStrategy, transport: typeof fetch): Promise<{ readonly strategy: BossStrategy; readonly warnings: string[] }> {
  const check = strategy.pull_check;

  const [buffs, consumables] = await Promise.all([
    Promise.all(check.buffs.map(async name => await exactName(transport, name, "spell"))),
    Promise.all(check.consumables.map(async name => await exactName(transport, name, "item"))),
  ]);

  const items = new Map(consumables.map(result => [result.name, result.itemIds]));
  const ids = await Promise.all([...items].map(async ([name, itemIds]) => await consumableId(transport, name, itemIds)));
  const wrong = [...buffs, ...consumables].flatMap(result => (result.warning === undefined ? [] : [result.warning]));
  const warnings = wrong.length === 0 ? [] : [`The pull check needs exact game names, because the addon matches them letter for letter: ${wrong.join(" ")} Use the exact name of one item or buff, never a plural or a group ("Nature resist potions"), then draft again.`];
  const named: BossStrategy = { ...strategy, pull_check: { ...check, buffs: buffs.map(result => result.name), consumables: consumables.map(result => result.name) } };

  return { strategy: withConsumableIds(named, ids.flatMap(id => (id === null ? [] : [id]))), warnings };
}

const POINTER_LINE = /\b(?:owners?|repeat|same as|again on|as above)\b/iu;

const MANA_COOLDOWN = /\b(?:innervate|mana tide|hymn of hope)\b/iu;

function cooldownLines(content: StrategyBody): string[] {
  const abilities = new Set(content.cooldowns.flatMap(cooldown => cooldown.ability.toLowerCase().split("+").flatMap(name => (name.trim().length > 2 ? [name.trim()] : []))));

  return content.phases.flatMap(phase => phase.lines.filter(line => {
    const lower = line.toLowerCase();

    return POINTER_LINE.test(line) || MANA_COOLDOWN.test(line) || [...abilities].some(ability => lower.includes(ability));
  }));
}

function draftWarnings(content: StrategyBody, names: StrategyNames, seats?: readonly StrategySeat[]): string[] {
  const warnings: string[] = [];

  const text = JSON.stringify(content);

  if (SOURCE_WORDS.test(text) || REPORT_CODE.test(text)) warnings.push("The note names its source or sets us against another guild (a phrase like 'other guild', 'the way they', 'update from', a fight number, a Warcraft Logs link or report code). Write plain instructions for our raiders only. The comparison belongs in your reply, not in the strategy.");

  if (PLACEHOLDER_OWNER.test(text)) warnings.push("The note has a label in place of a player (like 'Mage #21', 'Enh 1' or 'Team A'). Use real character names of our raid.");
  const owners = [...new Set(content.cooldowns.flatMap(cooldown => ownersOf(cooldown.player)))];
  const twins = owners.filter(name => names.shared.has(foldName(name)));
  const unknown = owners.filter(name => !names.owners.has(foldName(name)) && !names.shared.has(foldName(name)));

  if (twins.length > 0) warnings.push(`Two characters have the first name ${twins.join(", ")}. Write the full name of the one that you mean.`);

  if (unknown.length > 0) warnings.push(`These cooldown owners are not characters of the guild: ${unknown.join(", ")}. Use the first name of a character of our raid, or ask the raid lead.`);

  const moved = cooldownLines(content);

  if (moved.length > 0) warnings.push(`These lines hold a cooldown use or point at other rows: ${moved.map(line => `"${line}"`).join(" ")} A planned cooldown is only a row in cooldowns, with its own when. Mana cooldowns (Innervate, Mana Tide) are called during the fight: leave them out unless a raid lead asked for them, and then make them rows. Cut these lines, and write the rows again under each later add in place of "repeat".`);
  const seated = seats === undefined ? undefined : seatClassOf(seats, names);
  const mismatches = classMismatches(content, owner => seated?.(owner) ?? names.classOf(owner));

  if (mismatches.length > 0) warnings.push(`A line names a class that its players do not play: ${mismatches.join(" ")} Check who the line is for, then fix the names or the class word and draft again.`);

  return seats === undefined ? warnings : [...warnings, ...rosterWarnings(content, seats, names)];
}

const threadSchema = Schema.Struct({ id: Snowflake, guild_id: Snowflake, parent_id: Schema.optional(Schema.NullOr(Snowflake)), type: Schema.Finite, name: Schema.String });

const messageSchema = Schema.Struct({
  id: Snowflake,
  timestamp: Schema.String,
  content: Schema.String,
  author: Schema.Struct({ id: Snowflake, username: Schema.String, global_name: Schema.optional(Schema.NullOr(Schema.String)), bot: Schema.optional(Schema.Boolean) }),
  member: Schema.optional(Schema.NullOr(Schema.Struct({ nick: Schema.optional(Schema.NullOr(Schema.String)) }))),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.optional(Schema.NullOr(Schema.String)) }))),
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});

const channelSchema = Schema.Struct({ id: Snowflake, guild_id: Snowflake, type: Schema.Finite });

const decodeThread = Schema.decodeUnknownSync(threadSchema);

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(messageSchema));

interface MessageEntry {
  readonly id: string;
  readonly author: string;
  readonly at: string;
  readonly text: string;
  bot?: boolean;
  attachments?: number;
}

const HIDDEN = /[\u200B\u200C\u2060]/gu;

export type BossStrategyEnv = Pick<RequestEnv, "DISCORD_APPLICATION_ID" | "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID" | "FORM_SECRET">
  & Partial<Pick<ChannelAudienceEnv, "DISCORD_RANK_ROLE_IDS" | "DISCORD_DUTY_ROLE_IDS" | "DISCORD_GM_ROLE_ID" | "DISCORD_SURVEY_BOT_ROLE_ID" | "DISCORD_OFFICERS_CHANNEL_ID" | "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID">>;

export interface BossStrategyContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
  readonly dm?: boolean | undefined;
  readonly audience?: ChannelAudience | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

const withStrategy = <A>(
  run: (store: typeof StrategyStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, StrategyStore> =>
  Effect.flatMap(StrategyStore, run).pipe(
    Effect.mapError(mapStrategyError),
  );

function buildBossStrategyServices(
  env: BossStrategyEnv,
  transport: DiscordFetch<BotOperation>,
  context: BossStrategyContext,
) {
  const { requester, now, channelId } = context;

  const discordObject = <T>(path: string, decode: ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<T, never>>>): Operation<T | null> =>
    adminRead(env, transport, path, decode).pipe(
      Effect.catch((failure): Effect.Effect<null, Error> => failure instanceof AdminHttpError && (failure.status === 403 || failure.status === 404) ? Effect.succeed(null) : Effect.fail(failure)),
      Effect.orDie,
    );

  const guildId = env.DISCORD_GUILD_ID;
  const secret = env.FORM_SECRET ?? "";
  const thread = (id: string) => discordObject(`/channels/${id}`, decodeThread);
  const forum = () => withStrategy(store => store.readSetup()).pipe(Effect.map(setup => setup?.forum_id ?? null));

  const read = () => {
    let callPrivacy: PrivacyClass | "channel" = "officer";
    let replyAudience: ChannelAudience | "dm" = "public";

    return Context.make(ReadStrategyPost, {
      officer: () => isServingOfficer(requester),
      channelId,
      guildId,
      forum,
      thread,
      canReplyWithForum: forumId => Effect.gen(function* () {
        if (context.dm === true) {
          replyAudience = "dm";

          if (context.onPrivacy === undefined) return true;
          const source = yield* resolveChannelAudience(env, transport, forumId, "officers");
          callPrivacy = privacyForAudience(source);
          context.onPrivacy(callPrivacy);

          return true;
        }

        const [source, reply] = yield* Effect.all([
          resolveChannelAudience(env, transport, forumId, "officers"),
          context.audience === undefined ? resolveChannelAudience(env, transport, channelId) : Effect.succeed(context.audience),
        ], { concurrency: "unbounded" });

        replyAudience = reply;
        callPrivacy = privacyForAudience(source);
        context.onPrivacy?.(callPrivacy);

        return audienceCovers(source, reply);
      }),
      canReplyWithRoster: raid => Effect.gen(function* () {
        const held = yield* raidIsHeld(raid);
        const rosterPrivacy: PrivacyClass = held ? "officer" : "member";

        if (rosterPrivacy === "officer" || callPrivacy === "channel") callPrivacy = rosterPrivacy;
        context.onPrivacy?.(callPrivacy);

        if (replyAudience === "dm") return true;

        return audienceAllowsPrivacy(replyAudience, rosterPrivacy);
      }),
      roster: raid => Effect.gen(function* () {
        const roster = yield* readStrategyRoster(raid);

        return roster.outcome === "no_raid" ? null : rosterView(roster, strategyNames(yield* readRosterNames()));
      }),
      messages: (threadId, after, limit) => adminRead(env, transport, `/channels/${threadId}/messages?limit=${limit}&after=${after}`, decodeMessages).pipe(
        Effect.orDie,
        Effect.map((page): readonly StrategyMessage[] => [...page].sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1)).map(message => {
          const text = [message.content, ...(message.embeds ?? []).map(embed => embed.description ?? "")].join("\n").replace(HIDDEN, "").trim();
          const entry: MessageEntry = { id: message.id, author: message.member?.nick ?? message.author.global_name ?? message.author.username, at: message.timestamp, text };

          if (message.author.bot === true) entry.bot = true;

          if (message.attachments !== undefined && message.attachments.length > 0) entry.attachments = message.attachments.length;

          return entry;
        })),
      ),
    });
  };

  const draft = () => Context.make(DraftBossStrategy, {
    channelId,
    guildId,
    forum,
    thread,
    dm: context.dm === true,
    canDraft: () => canDecidePrepDraft(requester),
    canPublishRaid: (raid, forumId) => Effect.gen(function* () {
      if (!(yield* raidIsHeld(raid))) return true;

      return audienceAllowsPrivacy(yield* resolveChannelAudience(env, transport, forumId, "public"), "officer");
    }),
    buttons: secret !== "",
    names: () => Effect.map(readRosterNames(), rows => {
      const names = strategyNames(rows);

      return {
        shorten: content => shortenOwners(content, names),
        unseated: (strategy, seats) => unseatedCooldownOwners(strategy, seats, names),
        warnings: (strategy, seats) => draftWarnings(strategy, names, seats),
      };
    }),
    roster: raid => readStrategyRoster(raid),
    exact: strategy => Effect.promise(() => exactPullCheck(strategy, transport)),
    save: (strategy, roster, threadId) => Effect.map(withStrategy(store => store.saveDraft({ strategy, threadId, draftedBy: requester, now, roster })), record => ({
      id: record.id, boss: record.boss, posted: record.message_id !== null,
      publish: () => Effect.gen(function* () {
        const line = draftLine(record, yield* raidContext(record));

        yield* postBossStrategyDraft(env, transport, { record, line, secret, now });

        return "posted" as const;
      }).pipe(Effect.catchCause(cause => {
        const failure = toolFailure(Cause.squash(cause));

        return failure instanceof DiscordHttpError && (failure.status === 403 || failure.status === 404) ? Effect.succeed("refused" as const) : Effect.failCause(cause);
      })),
    })),
  });

  const setup = () => Context.make(SetBossStrategySetup, {
    officer: () => isServingOfficer(requester),
    guildId,
    channel: id => discordObject(`/channels/${id}`, decodeChannel),
    save: forumId => withStrategy(store => store.saveSetup({ forum_id: forumId }, requester, now)),
  });

  return { read, draft, setup };
}

export function bossStrategyTools(
  env: BossStrategyEnv,
  transport: DiscordFetch<BotOperation>,
  context: BossStrategyContext,
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const services = buildBossStrategyServices(env, transport, context);

  return [
    chatTool(readStrategyPostAction, services.read),
    chatTool(draftBossStrategyAction, services.draft),
    chatTool(setBossStrategySetupAction, services.setup),
  ];
}
