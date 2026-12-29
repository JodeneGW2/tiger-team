import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DiscordHttpError, DiscordRateLimitError, discordFetchWithRetry, discordHttpError, discordMessagesPath, isDefiniteRefusalStatus, isPostOnceMessage, postOnce, PostOnceError, postOnceMarker, withHiddenMarker, type DiscordFetch, type DiscordMessageTransport, DISCORD_API } from "@tiger/core/discord";
import { strictFields } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { createHistoryReadabilityVerifier, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";
import { JobRetryError, claimOrRetry } from "./job-retry.ts";
import { professionSurveyLines, professionSurveyPages } from "./profession-survey.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { recoverEffectWith } from "./background-failures.ts";
import { toError } from "@tiger/core/error";
import { JobsStore, jobRunningPostOnceFence, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { ProfessionForumStore, type ProfessionForumStateRow } from "./stores/profession-forum-store.ts";

const JOB = "profession_forum";

const ACTOR = { member_id: "profession-forum" };

const LEASE_MS = 900_000;

const TITLE = "Profession plans · survey:professions";

const VIEW_CHANNEL = 1_024n;

const ADMINISTRATOR = 8n;

const configSchema = Schema.Struct({
  enabled: Schema.Literal(true), forum_id: Snowflake, category_id: Snowflake,
  allowed_role_ids: Schema.Array(Snowflake).check(Schema.isMinLength(1)), bot_user_id: Snowflake,
});

const digits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const overwriteSchema = Schema.Struct({ id: Snowflake, type: Schema.Literals([0, 1]), allow: digits, deny: digits });

const roleSchema = Schema.Struct({
  id: Snowflake, permissions: digits,
  tags: Schema.optional(Schema.Struct({ bot_id: Schema.optional(Snowflake) })),
});

const channelSchema = Schema.Struct({ id: Snowflake, guild_id: Snowflake, type: Schema.Finite, parent_id: Schema.optional(Schema.NullOr(Snowflake)), permission_overwrites: Schema.Array(overwriteSchema) });

const threadSchema = Schema.Struct({
  id: Snowflake, guild_id: Snowflake, parent_id: Snowflake, owner_id: Snowflake, name: Schema.String, type: Schema.Finite, flags: Schema.Finite.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  thread_metadata: Schema.Struct({ archived: Schema.Boolean, locked: Schema.Boolean, archive_timestamp: Schema.String }),
});

const decodeConfig = Schema.decodeUnknownOption(configSchema, strictFields);

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeRetryAfter = Schema.decodeUnknownOption(Schema.Struct({ retry_after: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))) }));

const decodeBotId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeActiveThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(threadSchema) }));

const decodeArchivedThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(threadSchema), has_more: Schema.Boolean }));

const decodeCreatedThread = Schema.decodeUnknownSync(Schema.Struct({ ...threadSchema.fields, message: recoveryMessageSchema }));

const decodeThread = Schema.decodeUnknownSync(threadSchema);

const decodeMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

type Config = typeof configSchema.Type;

export type ProfessionForumStores = ProfessionForumStore | JobsStore;

export interface ProfessionForumEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
}

type ForumRequest = (path: string, method?: string, body?: string) => Effect.Effect<Response, D1Failed>;

function failForum(operation: string, cause: unknown): D1Failed {
  return new D1Failed({ operation, cause });
}

function trySync<A>(operation: string, fn: () => A): Effect.Effect<A, D1Failed> {
  return Effect.try({ try: fn, catch: cause => failForum(operation, cause) });
}

function isDefiniteCreateRefusal(error: Error): boolean {
  return (error instanceof JobRetryError && error.message === "Discord rate limit")
    || (error instanceof DiscordHttpError && isDefiniteRefusalStatus(error.status));
}

function readConfig(): Effect.Effect<Config | null, D1Failed, ProfessionForumStore> {
  return Effect.gen(function* () {
    const store = yield* ProfessionForumStore;
    const value = yield* store.readConfigRaw();

    if (value === null) return null;

    const parsed = yield* trySync("profession-forum.readConfig", () => decodeConfig(JSON.parse(value)));

    return Option.isSome(parsed) ? parsed.value : null;
  });
}

function readState(): Effect.Effect<ProfessionForumStateRow, D1Failed, ProfessionForumStore> {
  return Effect.flatMap(ProfessionForumStore, store => store.readState());
}

export function queueProfessionForum(
  env: Pick<ProfessionForumEnv, "JOBS">,
  now: string,
): Effect.Effect<void, D1Failed, ProfessionForumStores> {
  return Effect.gen(function* () {
    if ((yield* readConfig()) === null) return;

    const state = yield* readState();

    if (state.revision === state.published_revision || (state.retry_after !== null && Date.parse(state.retry_after) > Date.parse(now))) return;

    const jobs = yield* JobsStore;
    const created = yield* jobs.create(ACTOR, { id: JOB, job_key: JOB, kind: JOB, payload: "{}", now });

    if (created.job.state === "done") {
      yield* jobs.resetDone(JOB, now);
    } else if (created.job.state === "failed") {
      const notBefore = yield* trySync("profession-forum.notBefore", () => new Date(Date.parse(now) - LEASE_MS).toISOString());

      yield* jobs.reopen(ACTOR, { id: JOB, now, notBefore });
    }

    for (const job of yield* jobs.listRecoverable(ACTOR, { now, kinds: [JOB] })) {
      yield* tryD1("profession-forum.enqueue", () => env.JOBS.send({ id: job.id }));
      yield* jobs.markEnqueued(ACTOR, { id: job.id, now });
    }
  });
}

export function runProfessionForumMaintenance(
  env: ProfessionForumEnv,
  now: string,
): Effect.Effect<void, D1Failed, ProfessionForumStores> {
  return Effect.gen(function* () {
    const config = yield* readConfig();

    if (config === null) return;

    const state = yield* readState();
    const lines = yield* professionSurveyLines();
    const hash = yield* tryD1("profession-forum.surveyHash", () => sha256Hex(JSON.stringify([config, lines])));

    if (hash !== state.published_hash) {
      const forum = yield* ProfessionForumStore;

      yield* forum.markRevisionDirtyIfPublished();
    }

    yield* queueProfessionForum(env, now);
  });
}

function overwritesKey(overwrites: readonly (typeof overwriteSchema.Type)[]): string {
  return JSON.stringify(overwrites.map(entry => `${entry.type}:${entry.id}:${BigInt(entry.allow)}:${BigInt(entry.deny)}`).sort());
}

function requestJson<A>(
  operation: string,
  responseEffect: Effect.Effect<Response, D1Failed>,
  decode: ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<A, never>>>,
): Effect.Effect<A, D1Failed> {
  return Effect.gen(function* () {
    const response = yield* responseEffect;
    const raw = yield* tryD1(`${operation}.json`, () => response.json());

    return yield* trySync(operation, () => decode(raw));
  });
}

function assertPrivate(config: Config, env: ProfessionForumEnv, request: ForumRequest): Effect.Effect<void, D1Failed> {
  return Effect.gen(function* () {
    const category = yield* requestJson("profession-forum.category", request(`/channels/${config.category_id}`), decodeChannel);
    const forum = yield* requestJson("profession-forum.forum", request(`/channels/${config.forum_id}`), decodeChannel);
    const roles = yield* requestJson("profession-forum.roles", request(`/guilds/${env.DISCORD_GUILD_ID}/roles`), decodeRoles);
    const everyone = forum.permission_overwrites.find(entry => entry.type === 0 && entry.id === env.DISCORD_GUILD_ID);
    const allowed = new Set(config.allowed_role_ids);

    const safeAdministrators = roles.every(role => {
      if ((BigInt(role.permissions) & ADMINISTRATOR) === 0n) return true;

      return role.id !== env.DISCORD_GUILD_ID && allowed.has(role.id)
        && (role.tags?.bot_id === undefined || role.tags.bot_id === config.bot_user_id);
    });

    const safe = forum.permission_overwrites.every(entry => {
      if ((BigInt(entry.allow) & VIEW_CHANNEL) === 0n) return true;

      return entry.type === 0 ? allowed.has(entry.id) && entry.id !== env.DISCORD_GUILD_ID : entry.id === config.bot_user_id;
    });

    if (category.id !== config.category_id || category.type !== 4 || category.guild_id !== env.DISCORD_GUILD_ID
      || forum.id !== config.forum_id || forum.type !== 15 || forum.guild_id !== env.DISCORD_GUILD_ID || forum.parent_id !== config.category_id
      || everyone === undefined || (BigInt(everyone.deny) & VIEW_CHANNEL) === 0n || (BigInt(everyone.allow) & VIEW_CHANNEL) !== 0n
      || !safeAdministrators || !safe || overwritesKey(category.permission_overwrites) !== overwritesKey(forum.permission_overwrites)) {
      return yield* Effect.fail(failForum("profession-forum.assertPrivate", new Error("Profession forum private target check failed")));
    }
  });
}

export function processProfessionForumJob(
  job: JobRecord,
  env: ProfessionForumEnv,
  transport: DiscordFetch,
  clock: () => Date = () => new Date(),
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, ProfessionForumStores | PostOnceStore> {
  if (job.kind !== JOB) return Effect.succeed(false);

  return Effect.gen(function* () {
    const forum = yield* ProfessionForumStore;
    const jobs = yield* JobsStore;
    const working = yield* claimOrRetry(ACTOR, { id: job.id, now: clock().toISOString(), stale_after_ms: LEASE_MS }, onClaim);

    if (working === null) return true;

    const provideForum = <A, E>(program: Effect.Effect<A, E, ProfessionForumStore>): Effect.Effect<A, E> =>
      program.pipe(Effect.provideService(ProfessionForumStore, forum));

    const fence = (): Effect.Effect<void, D1Failed> => Effect.gen(function* () {
      const renewed = yield* jobs.renewRunning(working.id, working.lease, clock().toISOString());

      if (!renewed) return yield* Effect.fail(failForum("profession-forum.fence", new JobRetryError(60, "Profession forum lease was lost")));
    });

    const deferRateLimit = (delaySeconds: number): Effect.Effect<never, D1Failed> => Effect.gen(function* () {
      yield* fence();
      yield* forum.setRetryAfter(new Date(clock().getTime() + delaySeconds * 1_000).toISOString());

      return yield* Effect.fail(failForum("profession-forum.rateLimit", new JobRetryError(Math.min(43_200, Math.max(1, Math.ceil(delaySeconds))), "Discord rate limit")));
    });

    const request: ForumRequest = (path, method = "GET", body) => Effect.gen(function* () {
      yield* fence();

      const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}${path}`, {
        method, headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" }, body: body ?? null,
      }, { retryRateLimits: false }).pipe(
        Effect.catch(error => error instanceof DiscordRateLimitError ? deferRateLimit(error.retryAfterMs / 1_000) : Effect.fail(new D1Failed({ operation: "profession-forum.fetch", cause: error }))),
      );

      if (response.status === 429) {
        const raw = yield* recoverEffectWith("profession_forum_recovery", "parse_retry_after", () => null, tryD1("profession-forum.retryAfter", () => response.json()));
        const parsed = decodeRetryAfter(raw);

        return yield* deferRateLimit(Option.isSome(parsed) ? parsed.value.retry_after ?? 60 : 60);
      }

      if (!response.ok) {
        const httpError = yield* tryD1("profession-forum.httpError", () => discordHttpError(response));

        return yield* Effect.fail(failForum("profession-forum.httpError", httpError));
      }

      yield* fence();

      return response;
    });

    const body = Effect.gen(function* () {
      const config = yield* provideForum(readConfig());

      if (config === null) {
        yield* jobs.complete(ACTOR, { id: working.id, attempt: working.lease, now: clock().toISOString() });

        return true;
      }

      const currentState = yield* provideForum(readState());

      if (currentState.retry_after !== null && Date.parse(currentState.retry_after) > clock().getTime()) {
        return yield* Effect.fail(failForum("profession-forum.waitRateLimit", new JobRetryError(Math.min(43_200, Math.ceil((Date.parse(currentState.retry_after) - clock().getTime()) / 1_000)), "Profession forum waits for Discord rate limit")));
      }

      const bot = yield* requestJson("profession-forum.botId", request("/users/@me"), decodeBotId);

      if (bot.id !== config.bot_user_id) {
        return yield* Effect.fail(failForum("profession-forum.botId", new Error("Profession forum bot identity does not match configuration")));
      }

      const write = (path: string, method: string, payload?: string): Effect.Effect<Response, D1Failed> => Effect.gen(function* () {
        const currentConfig = yield* provideForum(readConfig());

        if (JSON.stringify(currentConfig) !== JSON.stringify(config)) {
          return yield* Effect.fail(failForum("profession-forum.configChanged", new Error("Profession forum setting changed during publish")));
        }

        yield* assertPrivate(config, env, request);

        return yield* request(path, method, payload);
      });

      yield* assertPrivate(config, env, request);

      let state = yield* provideForum(readState());

      if (state.forum_id !== null && state.forum_id !== config.forum_id && (state.thread_id !== null || state.create_started === 1)) {
        return yield* Effect.fail(failForum("profession-forum.targetMoved", new Error("Profession forum target cannot move an existing discussion")));
      }

      const snapshotRevision = state.revision;
      const refreshedAt = clock().toISOString();
      const lines = yield* provideForum(professionSurveyLines());
      const hash = yield* tryD1("profession-forum.surveyHash", () => sha256Hex(JSON.stringify([config, lines])));
      const pages = yield* trySync("profession-forum.pages", () => professionSurveyPages(lines, refreshedAt));

      if (pages.length > 24) {
        return yield* Effect.fail(failForum("profession-forum.pageLimit", new Error("Profession survey exceeds 24 result pages")));
      }

      if (state.thread_id === null) {
        let thread: typeof threadSchema.Type | undefined;

        if (state.create_started === 1) {
          const activeThreads = yield* requestJson("profession-forum.activeThreads", request(`/guilds/${env.DISCORD_GUILD_ID}/threads/active`), decodeActiveThreads);
          const candidates = activeThreads.threads.filter(entry => entry.type === 11 && entry.parent_id === config.forum_id && entry.owner_id === config.bot_user_id && entry.name === TITLE);
          let before = "";

          for (let page = 0; page < 10; page += 1) {
            const archived = yield* requestJson("profession-forum.archivedThreads", request(`/channels/${config.forum_id}/threads/archived/public?limit=100${before}`), decodeArchivedThreads);
            candidates.push(...archived.threads.filter(entry => entry.type === 11 && entry.parent_id === config.forum_id && entry.owner_id === config.bot_user_id && entry.name === TITLE));

            if (!archived.has_more) break;

            const last = archived.threads.at(-1);

            if (last === undefined || page === 9) {
              return yield* Effect.fail(failForum("profession-forum.recovery", new Error("Profession forum recovery needs operator review")));
            }

            before = `&before=${encodeURIComponent(last.thread_metadata.archive_timestamp)}`;
          }

          const unique = [...new Map(candidates.map(entry => [entry.id, entry])).values()];

          if (unique.length !== 1) {
            return yield* Effect.fail(failForum("profession-forum.recovery", new Error("Profession forum create result is uncertain; operator review required")));
          }

          thread = unique[0];
        } else {
          yield* fence();
          yield* forum.markThreadCreateStarted(config.forum_id);

          thread = yield* Effect.gen(function* () {
            const created = yield* requestJson(
              "profession-forum.createThread",
              write(`/channels/${config.forum_id}/threads`, "POST", JSON.stringify({ name: TITLE, auto_archive_duration: 10080, message: withHiddenMarker({ content: pages[0] ?? "Profession plans", allowed_mentions: { parse: [] }, flags: 4096 }, postOnceMarker("profession-forum:0")) })),
              decodeCreatedThread,
            );

            yield* forum.upsertPage(0, created.message.id);

            return created;
          }).pipe(Effect.catch(error => Effect.gen(function* () {
            if (error.cause instanceof Error && isDefiniteCreateRefusal(error.cause)) {
              yield* fence();
              yield* forum.clearThreadCreateStarted();
            }

            return yield* Effect.fail(error);
          })));
        }

        if (thread === undefined) {
          return yield* Effect.fail(failForum("profession-forum.threadMissing", new Error("Profession forum thread not found")));
        }

        const resolvedThreadId = thread.id;
        yield* fence();
        yield* forum.setThread(config.forum_id, resolvedThreadId);
        state = yield* provideForum(readState());
      }

      const threadId = state.thread_id;

      if (threadId === null) {
        return yield* Effect.fail(failForum("profession-forum.threadMissing", new Error("Profession forum thread is not stored")));
      }

      const thread = yield* requestJson("profession-forum.thread", request(`/channels/${threadId}`), decodeThread);

      if (thread.type !== 11 || thread.id !== threadId || thread.guild_id !== env.DISCORD_GUILD_ID || thread.parent_id !== config.forum_id || thread.owner_id !== config.bot_user_id || thread.name !== TITLE || thread.thread_metadata.locked) {
        return yield* Effect.fail(failForum("profession-forum.threadChanged", new Error("Profession survey thread was changed or locked")));
      }

      yield* write(`/channels/${threadId}`, "PATCH", JSON.stringify({ archived: false, flags: thread.flags | 2 }));

      const records = yield* forum.listPages();
      const total = Math.max(pages.length, (records.at(-1)?.page ?? -1) + 1);

      for (let page = 0; page < total; page += 1) {
        yield* fence();

        const jobKey = `profession-forum:${page}`;
        const post = { content: pages[page] ?? `This result page is no longer used. Read the pinned current results.`, allowed_mentions: { parse: [] }, flags: 4096 };
        const payload = withHiddenMarker(post, postOnceMarker(jobKey));
        let messageId = records.find(entry => entry.page === page)?.message_id ?? null;
        let created = false;

        if (messageId === null && page === 0) {
          messageId = threadId;
          yield* forum.upsertPage(0, threadId);
        } else if (messageId === null) {
          const forumFailure = (failed: D1Failed): Error => toError(failed.cause);

          const transport: DiscordMessageTransport = {
            listMessages: (channelId, limit, options) => Effect.mapError(requestJson("profession-forum.messages", request(discordMessagesPath(channelId, limit, options)), decodeMessages), forumFailure),
            createMessage: (channelId, message) => Effect.mapError(
              Effect.tap(requestJson("profession-forum.createMessage", write(`/channels/${channelId}/messages`, "POST", JSON.stringify(message)), decodeMessage), () => Effect.sync(() => { created = true; })),
              forumFailure,
            ),
            isRefusal: isDefiniteCreateRefusal,
            verifyHistoryReadable: createHistoryReadabilityVerifier({ guildId: env.DISCORD_GUILD_ID, botUserId: config.bot_user_id, getResponse: path => Effect.mapError(request(path), forumFailure) }),
          };

          const ledger = postOnceLedger({
            now: () => clock().toISOString(),
            readResultRef: () => Effect.map(forum.readPageMessage(page), found => found === null ? null : `${threadId}:${found}`),
            setResultRef: (_jobId, ref) => forum.upsertPage(page, ref.slice(threadId.length + 1)),
            fence: jobRunningPostOnceFence(working.id, working.lease, "Profession forum lease was lost"),
          });

          const ref = yield* Effect.mapError(postOnce({ jobId: jobKey, jobKey, channelId: threadId, message: post }, { ledger, transport, botUserId: config.bot_user_id }), cause => new D1Failed({ operation: "profession-forum.postOnce", cause })).pipe(
            Effect.mapError(error => error.cause instanceof PostOnceError
              ? failForum("profession-forum.recovery", new Error(error.cause.reason === "duplicate" ? "Duplicate profession result marker requires operator review" : "Profession result create is uncertain or message deleted; operator review required"))
              : error),
          );

          messageId = ref.slice(threadId.length + 1);
        }

        if (!created) {
          const existing = yield* requestJson("profession-forum.message", request(`/channels/${threadId}/messages/${messageId}`), decodeMessage);

          if (existing.author?.id !== config.bot_user_id || !isPostOnceMessage(existing, jobKey)) {
            return yield* Effect.fail(failForum("profession-forum.messageOwner", new Error("Profession result message is not owned by this publisher")));
          }

          yield* write(`/channels/${threadId}/messages/${messageId}`, "PATCH", JSON.stringify({ content: payload.content, allowed_mentions: payload.allowed_mentions }));
        }

        if (page < pages.length) yield* write(`/channels/${threadId}/messages/pins/${messageId}`, "PUT");
      }

      yield* fence();
      yield* forum.markPublished(snapshotRevision, refreshedAt, hash);
      yield* jobs.complete(ACTOR, { id: working.id, attempt: working.lease, now: clock().toISOString() });

      return true;
    });

    return yield* body.pipe(Effect.catchCause(cause => Effect.gen(function* () {
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);

      yield* jobs.retry(ACTOR, { id: working.id, attempt: working.lease, now: clock().toISOString() });

      const found = Cause.findErrorOption(cause);
      const raw = Option.isSome(found) ? found.value.cause : Cause.squash(cause);

      if (raw instanceof DiscordHttpError && raw.status === 404) {
        return yield* Effect.fail(failForum("profession-forum.deleted", new Error("Profession forum target or result was deleted; operator review required")));
      }

      return yield* Effect.failCause(cause);
    })));
  });
}
