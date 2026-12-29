import { PAGE_MAX } from "./survey-results.ts";
import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 as tryAsync, failD1 as failCause } from "./stores/d1.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { SurveyForumStore, SurveyForumStoreError, surveyForumPostOnceFence, type BountyBoardWaitingRow, type BountyBoardOpenRunRow, type BountyBoardRunPersonRow, type SurveyForumPageRow } from "./stores/survey-forum-store.ts";
import { DiscordHttpError, discordFetchWithRetry, discordHttpError, discordMessagesPath, isDefiniteRefusalStatus, postOnce, PostOnceError, postOnceMarker, withHiddenMarker, type DiscordFetch, type DiscordMessagePayload, type DiscordMessageTransport, DISCORD_API } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { Snowflake } from "./capabilities/discord-id.ts";
import { plain } from "./capabilities/plain.ts";
import { clearPostOnceAttempts, createHistoryReadabilityVerifier, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";

export interface SurveyForumEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_GM_ROLE_ID?: string | undefined;
  readonly DISCORD_RANK_ROLE_IDS?: string | undefined;
  readonly DISCORD_DUTY_ROLE_IDS?: string | undefined;
  readonly DISCORD_SURVEY_BOT_ROLE_ID?: string | undefined;
  readonly DISCORD_SURVEY_RESULTS_FORUM_ID?: string | undefined;
}

const LEASE_MS = 240_000;

const VIEW_CHANNEL = 1_024n;

const REQUIRE_TAG = 16;

const FORUM_CHANNEL = 15;

const PUBLIC_THREAD = 11;

const SILENT = 4_096;

const WRITES_PER_RUN = 15;

const MAX_BOUNTY_PAGES = 10;

const MAX_SEARCH_BATCHES = 10;

const UNUSED = "This page is no longer used.";

const BOUNTY_KEY = "bounty";

const BOUNTY_NAME = "Bounty Board";

const permission = Schema.String.check(Schema.isPattern(/^\d+$/u));

const decodeSnowflake = Schema.decodeUnknownSync(Snowflake);

const decodeRoleMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Snowflake));

const decodeBot = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeForum = Schema.decodeUnknownSync(Schema.Struct({
  id: Snowflake, guild_id: Snowflake, type: Schema.Finite, flags: Schema.Finite.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  permission_overwrites: Schema.Array(Schema.Struct({ id: Snowflake, type: Schema.Finite, allow: permission, deny: permission })),
}));

const threadSchema = Schema.Struct({
  id: Snowflake, guild_id: Snowflake, parent_id: Snowflake, owner_id: Snowflake, name: Schema.String, type: Schema.Finite,
  thread_metadata: Schema.Struct({ archived: Schema.Boolean, locked: Schema.Boolean, archive_timestamp: Schema.String }),
});

type ForumThread = typeof threadSchema.Type;

const decodeThread = Schema.decodeUnknownSync(threadSchema);

const decodeActiveThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(threadSchema) }));

const decodeArchivedThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(threadSchema), has_more: Schema.Boolean }));

const decodeMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

interface Target {
  readonly key: string;
  readonly name: string;
  readonly pages: readonly string[];
}

interface Item {
  readonly page: number;
  readonly content: string;
  readonly hash: string;
}

const mapSurveyForumError = (error: D1Failed): D1Failed =>
  error.cause instanceof SurveyForumStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

export type SurveyForumStores = SurveyForumStore | PostOnceStore;

const runSurvey = <A>(op: (store: SurveyForumStore["Service"]) => Effect.Effect<A, D1Failed>): Effect.Effect<A, D1Failed, SurveyForumStore> =>
  Effect.flatMap(SurveyForumStore, op).pipe(Effect.mapError(mapSurveyForumError));

interface Session {
  readonly token: string;
  readonly key: string;
  readonly forumId: string;
  readonly guildId: string;
  readonly allowedRoles: ReadonlySet<string | undefined>;
  readonly now: string;
  readonly until: string;
  send(path: string, method?: string, body?: string): Effect.Effect<Response, Error>;
  request(path: string, method?: string, body?: string): Effect.Effect<Response, D1Failed, SurveyForumStore>;
}

const requestJson = (session: Session, path: string, method?: string, body?: string): Effect.Effect<unknown, D1Failed, SurveyForumStore> =>
  Effect.flatMap(session.request(path, method, body), response => tryAsync("survey-forum.json", () => response.json()));

function forumIdOf(env: SurveyForumEnv): string | null {
  const id = env.DISCORD_SURVEY_RESULTS_FORUM_ID;

  return id === undefined || id === "" ? null : decodeSnowflake(id);
}

function assertPrivateForum(session: Session): Effect.Effect<string, D1Failed, SurveyForumStore> {
  return Effect.gen(function* () {
    const bot = decodeBot(yield* requestJson(session, "/users/@me"));
    const forum = decodeForum(yield* requestJson(session, `/channels/${session.forumId}`));
    const everyone = forum.permission_overwrites.find(entry => entry.type === 0 && entry.id === session.guildId);

    const hidden = everyone !== undefined && (BigInt(everyone.deny) & VIEW_CHANNEL) !== 0n;

    const shownOnlyToRoles = forum.permission_overwrites.every(entry => (BigInt(entry.allow) & VIEW_CHANNEL) === 0n || (entry.type === 0 ? entry.id !== session.guildId && session.allowedRoles.has(entry.id) : entry.id === bot.id));

    if (forum.id !== session.forumId || forum.type !== FORUM_CHANNEL || forum.guild_id !== session.guildId || (forum.flags & REQUIRE_TAG) !== 0 || !hidden || !shownOnlyToRoles) {
      return yield* failCause("survey-forum.assertPrivateForum", new Error("The survey results forum is missing, in another guild, needs a tag, or can be seen by everyone"));
    }

    return bot.id;
  });
}

function ownThread(session: Session, botId: string, thread: ForumThread): boolean {
  return thread.type === PUBLIC_THREAD && thread.guild_id === session.guildId && thread.parent_id === session.forumId && thread.owner_id === botId;
}

function findThread(session: Session, botId: string, name: string): Effect.Effect<string | null, D1Failed, SurveyForumStore> {
  return Effect.gen(function* () {
    const matches = (thread: ForumThread): boolean => ownThread(session, botId, thread) && thread.name === name;
    const active = decodeActiveThreads(yield* requestJson(session, `/guilds/${session.guildId}/threads/active`));
    const found = active.threads.filter(matches);
    let before = "";

    for (let batch = 0; batch < MAX_SEARCH_BATCHES; batch += 1) {
      const archived = decodeArchivedThreads(yield* requestJson(session, `/channels/${session.forumId}/threads/archived/public?limit=100${before}`));
      const last = archived.threads.at(-1);

      found.push(...archived.threads.filter(matches));

      if (!archived.has_more || last === undefined) break;
      before = `&before=${encodeURIComponent(last.thread_metadata.archive_timestamp)}`;
    }

    return found.map(thread => thread.id).sort((left, right) => Number(BigInt(left) - BigInt(right)))[0] ?? null;
  });
}

function pagePost(content: string): DiscordMessagePayload {
  return { content, allowed_mentions: { parse: [] }, flags: SILENT };
}

function pageJobKey(key: string, page: number): string {
  return `survey-forum:${key}:${page}`;
}

function startThread(session: Session, botId: string, target: Target, first: Item, uncertain: boolean): Effect.Effect<{ readonly threadId: string; readonly created: boolean }, D1Failed, SurveyForumStore> {
  return Effect.gen(function* () {
    const { key, forumId } = session;

    if (uncertain) {
      const found = yield* findThread(session, botId, target.name);

      if (found !== null) {
        yield* runSurvey(store => store.setThreadFound(key, forumId, found));

        return { threadId: found, created: false };
      }
    }

    yield* runSurvey(store => store.markThreadCreateStarted(key, forumId));

    const thread = yield* requestJson(
      session,
      `/channels/${forumId}/threads`,
      "POST",
      JSON.stringify({ name: target.name, auto_archive_duration: 10_080, message: withHiddenMarker(pagePost(first.content), postOnceMarker(pageJobKey(key, 0))) }),
    ).pipe(
      Effect.map(decodeThread),
      Effect.catch(error =>
        Effect.gen(function* () {
          if (error.cause instanceof DiscordHttpError && isDefiniteRefusalStatus(error.cause.status)) {
            yield* runSurvey(store => store.clearThreadCreateStarted(key));
          }

          return yield* Effect.fail(error);
        }),
      ),
    );

    yield* runSurvey(store => store.setThreadId(key, thread.id));
    yield* runSurvey(store => store.upsertPage(key, 0, thread.id, first.hash));

    return { threadId: thread.id, created: true };
  });
}

function openThread(session: Session, botId: string, threadId: string): Effect.Effect<void, D1Failed, SurveyForumStore> {
  return Effect.gen(function* () {
    const thread = decodeThread(yield* requestJson(session, `/channels/${threadId}`));

    if (thread.id !== threadId || !ownThread(session, botId, thread) || thread.thread_metadata.locked) {
      return yield* failCause("survey-forum.openThread", new Error("The survey results thread was changed or locked"));
    }

    if (thread.thread_metadata.archived) yield* session.request(`/channels/${threadId}`, "PATCH", JSON.stringify({ archived: false }));
  });
}

const sendJson = <A>(session: Session, path: string, decode: (body: Schema.Json) => A, method?: string, body?: string): Effect.Effect<A, Error> =>
  Effect.flatMap(session.send(path, method, body), response => Effect.tryPromise({ try: async () => decode(await response.json()), catch: toError }));

function pageTransport(session: Session, botId: string, onCreated: () => void): DiscordMessageTransport {
  return {
    listMessages: (channelId, limit, options) => sendJson(session, discordMessagesPath(channelId, limit, options), decodeMessages),
    createMessage: (channelId, payload) => Effect.tap(sendJson(session, `/channels/${channelId}/messages`, decodeMessage, "POST", JSON.stringify(payload)), () => Effect.sync(onCreated)),
    isRefusal: error => error instanceof DiscordHttpError && error.status === 429,
    verifyHistoryReadable: createHistoryReadabilityVerifier({ guildId: session.guildId, botUserId: botId, getResponse: path => session.send(path) }),
  };
}

function writePage(session: Session, botId: string, threadId: string, item: Item, record: SurveyForumPageRow | undefined): Effect.Effect<void, D1Failed, SurveyForumStores> {
  return Effect.gen(function* () {
    const { key } = session;
    const jobKey = pageJobKey(key, item.page);
    const edit = withHiddenMarker(pagePost(item.content), postOnceMarker(jobKey));
    let messageId = item.page === 0 ? threadId : record?.message_id ?? null;
    let created = false;

    if (messageId === null) {
      const fence = surveyForumPostOnceFence(key, session.token);

      const ledger = postOnceLedger({
        now: () => session.now,
        readResultRef: () => Effect.map(runSurvey(store => store.readPageMessage(key, item.page)), found => found === null ? null : `${threadId}:${found}`),
        setResultRef: (_jobId, ref) => runSurvey(store => store.upsertPage(key, item.page, ref.slice(threadId.length + 1), created ? item.hash : null)),
        fence,
        beforeWrite: () => runSurvey(store => store.renewClaim(key, session.token, session.until)).pipe(
          Effect.flatMap(renewed => renewed ? Effect.void : failCause("survey-forum.request", new Error("The survey forum lease was lost"))),
        ),
      });

      const ref = yield* Effect.mapError(postOnce({ jobId: jobKey, jobKey, channelId: threadId, message: pagePost(item.content) }, {
        ledger,
        transport: pageTransport(session, botId, () => { created = true; }),
        botUserId: botId,
      }), cause => new D1Failed({ operation: "survey-forum.postOnce", cause })).pipe(
        Effect.tapError(error =>
          error.cause instanceof PostOnceError && error.cause.reason === "unconfirmed"
            ? clearPostOnceAttempts(jobKey, fence)
            : Effect.void,
        ),
      );

      messageId = ref.slice(threadId.length + 1);
    }

    if (!created) {
      yield* session.request(`/channels/${threadId}/messages/${messageId}`, "PATCH", JSON.stringify({ content: edit.content, allowed_mentions: edit.allowed_mentions }));

      const savedMessageId = messageId;

      yield* runSurvey(store => store.upsertPage(key, item.page, savedMessageId, item.hash));
    }
  });
}

function deliver(session: Session, target: Target): Effect.Effect<boolean, D1Failed, SurveyForumStores> {
  return Effect.gen(function* () {
    const { key, forumId } = session;
    const storedThread = yield* runSurvey(store => store.readThread(key));

    if (storedThread === null) {
      return yield* failCause("survey-forum.deliver", new Error("The survey forum thread record is missing"));
    }

    const row = { ...storedThread };

    if (row.forum_id !== null && row.forum_id !== forumId && (row.thread_id !== null || row.create_started === 1)) {
      return yield* failCause("survey-forum.deliver", new Error("The survey results forum changed. An existing post cannot move to another forum"));
    }

    if (key === BOUNTY_KEY && row.thread_id !== null) {
      const existingThreadId = row.thread_id;

      yield* session.request(`/channels/${existingThreadId}`).pipe(
        Effect.asVoid,
        Effect.catch(error =>
          Effect.gen(function* () {
            if (!(error.cause instanceof DiscordHttpError && error.cause.status === 404 && error.cause.code === 10003)) {
              return yield* Effect.fail(error);
            }

            if (!(yield* runSurvey(store => store.resetDeletedThread(key, existingThreadId, session.token)))) {
              return yield* failCause("survey-forum.deliver", new Error("The survey forum lease was lost"));
            }

            row.thread_id = null;
            row.create_started = 0;
          }),
        ),
      );
    }

    const stored = yield* runSurvey(store => store.listPages(key));
    const storedByPage = new Map(stored.map(record => [record.page, record]));
    const total = Math.max(target.pages.length, (stored.at(-1)?.page ?? -1) + 1);

    const wanted: Item[] = [];

    for (let page = 0; page < total; page += 1) {
      const content = target.pages[page] ?? UNUSED;
      const hash = yield* Effect.promise(() => sha256Hex(content));

      wanted.push({ page, content, hash });
    }

    const pending = wanted.filter(item => storedByPage.get(item.page)?.content_hash !== item.hash);

    if (row.thread_id !== null && pending.length === 0) return true;

    const botId = yield* assertPrivateForum(session);
    let threadId = row.thread_id;
    let created = false;

    if (threadId === null) {
      const first = wanted[0];

      if (first === undefined) return yield* failCause("survey-forum.deliver", new Error("A survey post needs one page"));
      ({ threadId, created } = yield* startThread(session, botId, target, first, row.create_started === 1));
    }

    if (!created) yield* openThread(session, botId, threadId);

    let written = 0;

    for (const item of pending) {
      if (created && item.page === 0) continue;

      if (written === WRITES_PER_RUN) return false;

      const wrote = yield* writePage(session, botId, threadId, item, storedByPage.get(item.page)).pipe(
        Effect.as(true),
        Effect.catch(error =>
          error.cause instanceof DiscordHttpError && error.cause.status === 429
            ? Effect.succeed(false)
            : Effect.fail(error),
        ),
      );

      if (!wrote) return false;

      written += 1;
    }

    return true;
  });
}

type Outcome = "done" | "partial" | "unconfigured" | "busy";

function publish(env: SurveyForumEnv, transport: DiscordFetch, now: string, target: Target): Effect.Effect<Outcome, D1Failed, SurveyForumStores> {
  let forumId: string | null;
  let guildId: string;
  let allowedRoles: ReadonlySet<string | undefined>;
  let stamp: string;
  let until: string;

  try {
    forumId = forumIdOf(env);

    if (forumId === null) return Effect.succeed<Outcome>("unconfigured");

    guildId = decodeSnowflake(env.DISCORD_GUILD_ID);
    const ranks = decodeRoleMap(JSON.parse(env.DISCORD_RANK_ROLE_IDS ?? "{}"));
    const duties = decodeRoleMap(JSON.parse(env.DISCORD_DUTY_ROLE_IDS ?? "{}"));
    allowedRoles = new Set([env.DISCORD_GM_ROLE_ID, env.DISCORD_SURVEY_BOT_ROLE_ID, ranks["officer"], ...Object.values(duties)]);
    stamp = new Date(now).toISOString();
    until = new Date(Date.parse(stamp) + LEASE_MS).toISOString();
  } catch (error) {
    return failCause("survey-forum.publish", error);
  }

  const resolvedForumId = forumId;
  const token = crypto.randomUUID();

  return Effect.gen(function* () {
    yield* runSurvey(store => store.ensureThread(target.key));

    if (!(yield* runSurvey(store => store.claimThread(target.key, token, until, stamp)))) return "busy";

    const send = (path: string, method = "GET", body?: string): Effect.Effect<Response, Error> =>
      discordFetchWithRetry(transport, `${DISCORD_API}${path}`, {
        method, headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" }, body: body ?? null,
      }, { retryRateLimits: false }).pipe(
        Effect.flatMap(response => response.ok ? Effect.succeed(response) : Effect.flatMap(Effect.promise(() => discordHttpError(response)), Effect.fail)),
      );

    const session: Session = {
      key: target.key, forumId: resolvedForumId, guildId, allowedRoles, token, now: stamp, until, send,
      request(path, method = "GET", body) {
        return Effect.gen(function* () {
          if (method !== "GET") {
            if (!(yield* runSurvey(store => store.renewClaim(target.key, token, until)))) {
              return yield* failCause("survey-forum.request", new Error("The survey forum lease was lost"));
            }
          }

          return yield* send(path, method, body).pipe(Effect.mapError(cause => new D1Failed({ operation: "survey-forum.request", cause })));
        });
      },
    };

    const outcome = yield* Effect.flatMap(
      Effect.exit(deliver(session, target)),
      exit => Effect.flatMap(runSurvey(store => store.releaseClaim(target.key, token)), () => exit),
    );

    return outcome ? "done" : "partial";
  });
}

export class SurveyForumPendingError extends Error {
  public constructor() {
    super("The survey results post is not finished or is being written. Try again on the next tick");
    this.name = "SurveyForumPendingError";
  }
}

const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> =>
  Exit.isExit(program);

function settlePublishOutcome(outcome: Outcome): Effect.Effect<boolean, D1Failed> {
  if (outcome === "busy" || outcome === "partial") {
    return failCause("survey-forum.publishSurveyResults", new SurveyForumPendingError());
  }

  return Effect.succeed(outcome === "done");
}

export function publishSurveyResults(env: SurveyForumEnv, transport: DiscordFetch, now: string, id: string, title: string, pages: readonly string[]): Effect.Effect<boolean, D1Failed, SurveyForumStores> {
  if (!/^[A-Za-z0-9_-]{1,40}$/u.test(id)) {
    return failCause("survey-forum.publishSurveyResults", new Error("A survey id has 1 to 40 letters, digits, dashes or underscores"));
  }

  if (pages.length === 0 || pages.some(page => page.trim() === "" || page.length > PAGE_MAX)) {
    return failCause("survey-forum.publishSurveyResults", new Error("A survey needs at least 1 page of up to 1850 characters"));
  }

  const suffix = ` · survey:${id}`;
  const published = publish(env, transport, now, { key: `survey:${id}`, name: `${plain(title, 100 - suffix.length) || "Survey results"}${suffix}`, pages });

  if (isSettledExit(published)) {
    return Exit.isFailure(published) ? Exit.failCause(published.cause) : settlePublishOutcome(published.value);
  }

  return Effect.flatMap(published, settlePublishOutcome);
}

function count(amount: number, word: string): string {
  return `${amount} ${word}${amount === 1 ? "" : "s"}`;
}

function paginate(lines: readonly string[]): string[] {
  const pages: string[] = [];
  let current = "";

  for (const raw of lines) {
    const line = raw.length > 600 ? `${raw.slice(0, 599)}…` : raw;

    if (current !== "" && current.length + line.length + 1 > PAGE_MAX) {
      pages.push(current);
      current = line;
    } else current = current === "" ? line.trimStart() : `${current}\n${line}`;
  }

  pages.push(current);

  if (pages.length <= MAX_BOUNTY_PAGES) return pages;

  const kept = pages.slice(0, MAX_BOUNTY_PAGES);

  kept[MAX_BOUNTY_PAGES - 1] = `${kept.at(-1)?.slice(0, 1_800) ?? ""}\n…more is on the board than fits here.`;

  return kept;
}

function renderBoard(waiting: readonly BountyBoardWaitingRow[], runs: readonly BountyBoardOpenRunRow[], people: readonly BountyBoardRunPersonRow[]): string[] {
  if (waiting.length === 0 && runs.length === 0) return ["**Bounty Board**\nNobody is waiting for a match right now. New goals show up here."];

  const named = (runId: string, role: BountyBoardRunPersonRow["role"]): readonly string[] => people.flatMap(person => person.run_id === runId && person.role === role ? [person.name] : []);
  const covered = (role: "tank" | "healer"): number => runs.filter(run => named(run.id, role).length > 0).length;
  const lines = ["**Bounty Board**", `${count(waiting.length, "goal")} waiting · ${count(runs.length, "run")} matched`];

  if (runs.length > 0) lines.push(`Volunteers: tank in ${covered("tank")} of ${runs.length}, healer in ${covered("healer")} of ${runs.length}.`);

  if (waiting.length > 0) {
    const goals = new Map<string, { readonly label: string; readonly names: string[] }>();

    for (const need of waiting) {
      const goal = goals.get(need.need_key) ?? { label: need.label, names: [] };

      goal.names.push(need.name);
      goals.set(need.need_key, goal);
    }

    lines.push("\n**Waiting for a match**", ...[...goals.values()].map(goal => `• ${goal.label}: ${goal.names.join(", ")}`));
  }

  if (runs.length > 0) {
    lines.push("\n**Matched groups**", ...runs.map(run => `• ${run.label}: ${named(run.id, "recruit").join(", ")} · Tank: ${named(run.id, "tank").join(", ") || "open"} · Healer: ${named(run.id, "healer").join(", ") || "open"}`));
  }

  return paginate(lines);
}

export function syncBountyForum(env: SurveyForumEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, SurveyForumStores> {
  try {
    if (forumIdOf(env) === null) return Effect.void;
  } catch (error) {
    return failCause("survey-forum.syncBountyForum", error);
  }

  return Effect.gen(function* () {
    const waiting = (yield* runSurvey(store => store.listBountyWaiting()))
      .map(need => ({ need_key: need.need_key, label: plain(need.label, 60), name: plain(need.name, 40) }));

    const runs = (yield* runSurvey(store => store.listBountyOpenRuns()))
      .map(run => ({ id: run.id, label: plain(run.label, 60) }));

    const people = (yield* runSurvey(store => store.listBountyRunPeople()))
      .map(person => ({ run_id: person.run_id, role: person.role, name: plain(person.name, 40) }));

    if (waiting.length === 0 && runs.length === 0) {
      const started = yield* runSurvey(store => store.readThreadStarted(BOUNTY_KEY));

      if (started === null || (started.thread_id === null && started.create_started === 0)) return;
    }

    yield* publish(env, transport, now, { key: BOUNTY_KEY, name: BOUNTY_NAME, pages: renderBoard(waiting, runs, people) });
  });
}
