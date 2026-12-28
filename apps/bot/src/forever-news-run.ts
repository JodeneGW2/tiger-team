import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { toError } from "@tiger/core/error";
import { failureCode } from "./background-failures.ts";
import { looseStruct } from "@tiger/core/schema";
import type { ModelConfig } from "@tiger/core/application";
import { D1Failed } from "./stores/d1.ts";
import { storeFailure } from "./store-effects.ts";
import type { AgentUsageStore } from "./stores/agent-usage-store.ts";
import type { ModelUsageStore } from "./stores/model-usage-store.ts";
import { withinEffect } from "./loop-limits.ts";
import type { BotHistoryStore } from "./stores/bot-history-store.ts";
import { NewsStore, type NewsDayRow } from "./stores/news-store.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import type { SettingsStore } from "./stores/settings-store.ts";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { discordMessagesPath, postOnce, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { createHistoryReadabilityVerifier, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";
import { runTextModel, type TextModelOutput } from "@tiger/core/text-model";
import { runTrackedAgent } from "./agent-usage.ts";
import type { PiBotService } from "@tiger/core/pi-bot";
import { findNewsRole, newsButtonId, NEWS_ROLE_SETTING } from "./forever-news-role.ts";
import { closedNewsDays, itemNewsDay, newsPostAt, type NewsDay } from "./forever-news-rules.ts";
import { readSetting } from "./maintenance-post.ts";
import { allowedRoles, buildSummaryPrompt, dayLabel, parseModelSummary, renderFallback, renderSummary, SUMMARY_FORMAT, type NewsItem, type RenderOptions, type SummaryPart } from "./forever-news-summary.ts";

const decodeRecoveryMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeRecoveryMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

const failNews = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `forever-news.${operation}`, cause });

export interface NewsEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_CLASS_ROLE_IDS?: string;
  readonly FORM_SECRET?: string;
  readonly modelConfig?: ModelConfig<ModelUsageStore> | undefined;
  readonly PI_AGENT?: PiBotService | undefined;
}

interface ThreadStart {
  readonly name: string;
  readonly type: number;
  readonly auto_archive_duration: number;
}

export type NewsPayload = DiscordMessagePayload | ThreadStart;

export interface NewsDiscord<R = never> {
  readonly channel: string;
  request(path: string, payload?: NewsPayload): Effect.Effect<Response, Error, R>;
  readonly transport: DiscordFetch;
}

const AUTO_ARCHIVE_MINUTES = 1_440;

const PUBLIC_THREAD = 11;

const CLOSED_DAYS = 2;

const ROLE_WAIT_MS = 60 * 60_000;

const MODEL_TIMEOUT_MS = 90_000;

const MODEL_RETRY_MS = 30 * 60_000;

const threadSchema = Schema.Struct({ id: Snowflake });

const decodeThread = Schema.decodeUnknownSync(threadSchema);

const activeThreadsSchema = Schema.Struct({ threads: Schema.Array(looseStruct({ id: Snowflake, name: Schema.String, parent_id: Schema.optional(Schema.NullOr(Schema.String)) })) });

const decodeActiveThreads = Schema.decodeUnknownSync(activeThreadsSchema);

const decodeClassRoleMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Snowflake));

const decodeJsonOption = Schema.decodeUnknownOption(Schema.Json);

export type NewsRunStores = AgentUsageStore | BotHistoryStore | ModelUsageStore | NewsStore | SettingsStore | PostOnceStore;

function dayRow(day: string): Effect.Effect<NewsDayRow | null, D1Failed, NewsStore> {
  return Effect.flatMap(NewsStore, store => store.readDay(day));
}

function threadName(day: NewsDay): string {
  return `Forever news · ${dayLabel(day.day)}`;
}

const newsJson = <A, R>(request: Effect.Effect<Response, Error, R>, decode: (body: Schema.Json) => A): Effect.Effect<A, Error, R> =>
  Effect.flatMap(request, response => Effect.tryPromise({ try: async () => decode(await response.json()), catch: toError }));

export function ensureDayThread<R>(
  env: NewsEnv,
  discord: NewsDiscord<R>,
  day: NewsDay,
  now: string,
  options: { readonly fresh?: boolean } = {},
): Effect.Effect<string, D1Failed, NewsStore | R> {
  return Effect.gen(function* () {
    const store = yield* NewsStore;
    const existing = (yield* store.readDay(day.day))?.thread_id ?? null;

    if (existing !== null && options.fresh !== true) return existing;
    const name = threadName(day);
    let found: string | undefined;

    if (options.fresh !== true && env.DISCORD_GUILD_ID !== undefined && env.DISCORD_GUILD_ID !== "") {
      const active = yield* newsJson(discord.request(`/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/threads/active`), decodeActiveThreads).pipe(
        Effect.mapError(cause => failNews("activeThreads", cause)),
      );

      found = active.threads.find(thread => thread.parent_id === discord.channel && thread.name === name)?.id;
    }

    const id = found ?? (yield* newsJson(discord.request(`/channels/${discord.channel}/threads`, { name, type: PUBLIC_THREAD, auto_archive_duration: AUTO_ARCHIVE_MINUTES }), decodeThread).pipe(
      Effect.map(thread => thread.id),
      Effect.mapError(cause => failNews("createThread", cause)),
    ));

    yield* store.upsertDayThread(day.day, id, name, now);

    return (yield* store.readDay(day.day))?.thread_id ?? id;
  });
}

export function dayItems(day: NewsDay): Effect.Effect<readonly NewsItem[], D1Failed, NewsStore> {
  return Effect.map(
    Effect.flatMap(NewsStore, store => store.listPostedItemsForDay(day.start, day.end)),
    rows => rows.filter(row => itemNewsDay(row).day === day.day),
  );
}

export function classRoles(setting: string | undefined): Readonly<Record<string, string>> {
  try {
    const parsed = decodeClassRoleMap(JSON.parse(setting ?? "{}"));

    return Object.fromEntries(CHARACTER_CLASSES.flatMap(code => parsed[code] === undefined ? [] : [[code, parsed[code]]]));
  } catch {
    return {};
  }
}

function modelWarning(model: "pi" | "workers_ai", error: Error | string): void {
  console.warn(JSON.stringify({ event: "forever_news_model", model, outcome: "error", error: failureCode(error) }));
}

export function askModel(env: NewsEnv, items: readonly NewsItem[], day: NewsDay, classNames: readonly string[], now: string, timeoutMs = MODEL_TIMEOUT_MS): Effect.Effect<ReturnType<typeof parseModelSummary>, never, AgentUsageStore | BotHistoryStore | ModelUsageStore> {
  return Effect.gen(function* () {
    const input = { messages: buildSummaryPrompt(items, day.day, classNames), response_format: SUMMARY_FORMAT };

    let reason = "";

    const parse = (response: TextModelOutput["response"]) => {
      const answer = decodeJsonOption(response);

      reason = Option.isSome(answer) ? "" : "not_json";

      return Option.isSome(answer) ? parseModelSummary(answer.value, items.length, text => { reason = text; }) : null;
    };

    if (env.PI_AGENT !== undefined) {
      const piAgent = env.PI_AGENT;

      const tracked = runTrackedAgent({ PI_AGENT: piAgent }, { id: `forever-news-${day.day}-${Date.parse(now)}`, actor: "forever-news", kind: "news" }, input, { tools: [], timeoutMs: MODEL_TIMEOUT_MS });

      const summary = yield* Effect.timeoutOrElse(tracked, { duration: timeoutMs, orElse: () => Effect.succeed(null) }).pipe(
        Effect.map(output => {
          const parsed = output === null ? null : parse(output.response);

          if (parsed === null) console.warn(JSON.stringify({ event: "forever_news_model", model: "pi", outcome: output === null ? "timeout" : "bad_output", reason: output === null ? undefined : reason }));

          return parsed;
        }),
        Effect.catchCause(cause => Effect.sync(() => {
          const error = storeFailure(cause);

          modelWarning("pi", error instanceof Error ? error : "unknown");

          return null;
        })),
      );

      if (summary !== null) return summary;
    }

    const config = env.modelConfig;

    if (config === undefined) {
      console.warn(JSON.stringify({ event: "forever_news_model", model: "workers_ai", outcome: "not_configured" }));

      return null;
    }

    return yield* withinEffect(
      runTextModel(config.ai, config.textModel, input, { gateway: { id: config.gateway, skipCache: true, collectLog: false, metadata: { feature: "forever-news-summary" } } }, config.usage),
      Date.now() + MODEL_TIMEOUT_MS,
      () => null,
    ).pipe(
      Effect.map(output => {
        const parsed = output === null ? null : parse(output.response);

        if (parsed === null) console.warn(JSON.stringify({ event: "forever_news_model", model: "workers_ai", outcome: output === null ? "timeout" : "bad_output", reason: output === null ? undefined : reason }));

        return parsed;
      }),
      Effect.catch(error => Effect.sync(() => {
        modelWarning("workers_ai", error);

        return null;
      })),
    );
  });
}

function newsRole(env: NewsEnv, transport: DiscordFetch, day: NewsDay, now: string): Effect.Effect<string | null, D1Failed, SettingsStore> {
  return findNewsRole(env, transport, now).pipe(
    Effect.catch(error => {
      if (Date.parse(now) - Date.parse(day.end) < ROLE_WAIT_MS) return Effect.fail(error);
      console.warn(JSON.stringify({ event: "forever_news_role", outcome: "lookup_failed" }));

      return Effect.succeed(null);
    }),
  );
}

function writeParts(env: NewsEnv, items: readonly NewsItem[], options: RenderOptions, day: NewsDay, now: string): Effect.Effect<readonly SummaryPart[] | null, never, AgentUsageStore | BotHistoryStore | ModelUsageStore> {
  return Effect.map(
    askModel(env, items, day, Object.keys(options.classRoles).map(code => code.charAt(0).toUpperCase() + code.slice(1)), now),
    summary => {
      const hasModel = env.PI_AGENT !== undefined || env.modelConfig !== undefined;

      if (summary === null && hasModel && Date.parse(now) < newsPostAt(day) + MODEL_RETRY_MS) return null;

      if (summary === null) console.warn(JSON.stringify({ event: "forever_news_summary", outcome: "fallback" }));

      return summary === null ? renderFallback(items, options) : renderSummary(summary, items, options);
    },
  );
}

const partsSchema = Schema.Array(Schema.Struct({ content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)), button: Schema.Boolean })).check(Schema.isMinLength(1));

const decodeParts = Schema.decodeUnknownSync(partsSchema);

function savedParts(day: string): Effect.Effect<readonly SummaryPart[] | null, D1Failed, NewsStore> {
  return Effect.flatMap(dayRow(day), row => {
    const json = row?.summary_parts;

    if (json === null || json === undefined) return Effect.succeed(null);

    return Effect.try({ try: () => decodeParts(JSON.parse(json)), catch: cause => failNews("savedParts", cause) });
  });
}

function summarizeDay<R>(
  env: NewsEnv,
  discord: NewsDiscord<R>,
  day: NewsDay,
  now: string,
): Effect.Effect<void, D1Failed, NewsRunStores | R> {
  return Effect.gen(function* () {
    const news = yield* NewsStore;
    const row = yield* news.readDay(day.day);

    if (row === null) return;

    if (row.summary_done_at !== null) return;
    let parts = yield* savedParts(day.day);

    if (parts === null) {
      const waiting = yield* news.hasPendingItemsForDay(day.start, day.end);

      if (waiting && Date.parse(now) < newsPostAt(day) + DUE_WINDOW_MS) return;
      const items = yield* dayItems(day);

      if (items.length === 0) {
        yield* news.markSummaryDone(now, day.day);

        return;
      }

      const roles = classRoles(env.DISCORD_CLASS_ROLE_IDS);
      const role = yield* newsRole(env, discord.transport, day, now);
      const options: RenderOptions = { day, newsRoleId: role, classRoles: roles, threadId: row.thread_id };
      const written = yield* writeParts(env, items, options, day, now);

      if (written === null) return;
      yield* news.saveSummaryParts(day.day, now, JSON.stringify(written));
      parts = (yield* savedParts(day.day)) ?? written;
    }

    if (Date.parse(now) < newsPostAt(day)) return;

    const allowed = yield* allowedSet(env);

    for (const [index, part] of parts.entries()) {
      const jobId = `news-summary:${day.day}:${index + 1}`;
      const button = part.button && env.FORM_SECRET !== undefined && env.FORM_SECRET !== "";
      const components = button ? [{ type: 1 as const, components: [{ type: 2 as const, style: 1, label: "Get the daily news ping", custom_id: yield* Effect.tryPromise({ try: () => newsButtonId(env.FORM_SECRET ?? ""), catch: cause => failNews("newsButtonId", cause) }) }] }] : undefined;

      const message: DiscordMessagePayload = {
        content: part.content,
        components,
        allowed_mentions: { parse: [], roles: allowedRoles(part.content, allowed) },
      };

      const ledger = postOnceLedger({
        now: () => now,
        readResultRef: id => news.readPostResultRef(id),
        setResultRef: (id, ref) => news.savePostResultRef(id, ref, now),
      });

      yield* Effect.mapError(
        postOnce({ jobId, jobKey: jobId, channelId: discord.channel, message }, {
          ledger,
          transport: {
            listMessages: (id, limit, options) => newsJson(discord.request(discordMessagesPath(id, limit, options)), decodeRecoveryMessages),
            createMessage: (id, payload) => newsJson(discord.request(`/channels/${id}/messages`, payload), decodeRecoveryMessage),
            verifyHistoryReadable: createHistoryReadabilityVerifier({
              guildId: env.DISCORD_GUILD_ID,
              botUserId: env.DISCORD_APPLICATION_ID,
              getResponse: path => discord.request(path),
            }),
          },
          botUserId: env.DISCORD_APPLICATION_ID,
        }),
        cause => failNews("postSummary", cause),
      );
    }

    yield* news.markSummaryDone(now, day.day);
  });
}

function allowedSet(env: NewsEnv): Effect.Effect<ReadonlySet<string>, D1Failed, SettingsStore> {
  return Effect.map(readSetting(NEWS_ROLE_SETTING), news =>
    new Set([...Object.values(classRoles(env.DISCORD_CLASS_ROLE_IDS)), ...news === null ? [] : [news]]));
}

const DUE_WINDOW_MS = 60 * 60_000;

export function newsSummaryDue(now: string): Effect.Effect<boolean, D1Failed, NewsStore> {
  return Effect.gen(function* () {
    const [day] = closedNewsDays(now, 1);
    const at = Date.parse(now);

    if (day === undefined || at > newsPostAt(day) + DUE_WINDOW_MS) return false;
    const row = yield* dayRow(day.day);

    return row !== null && row.summary_done_at === null && (row.summary_parts === null || at >= newsPostAt(day));
  });
}

export function runForeverNewsSummary<R>(
  env: NewsEnv,
  discord: NewsDiscord<R>,
  now: string,
): Effect.Effect<void, D1Failed, NewsRunStores | R> {
  return Effect.gen(function* () {
    for (const day of closedNewsDays(now, CLOSED_DAYS).toReversed()) yield* summarizeDay(env, discord, day, now);
  });
}
