import * as Effect from "effect/Effect";
import { D1Failed } from "./stores/d1.ts";
import { NewsStore } from "./stores/news-store.ts";
import { PatchStore, PatchStoreBatchRequired, patchbotLeaseFence } from "./stores/patch-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { DiscordHttpError, discordMessagesPath, postOnce, PostOnceError, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { BackgroundJobError, failureCode, isTransientFeedFailure, recoverEffectVoid } from "./background-failures.ts";
import * as Schema from "effect/Schema";
import { guardDiscordFetch } from "./discord-guard.ts";
import { createHistoryReadabilityVerifier, discordResponse, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";
import { ensureDayThread, newsSummaryDue, runForeverNewsSummary, type NewsEnv, type NewsPayload, type NewsRunStores } from "./forever-news-run.ts";
import { isUrgent, itemNewsDay, newsDayOf } from "./forever-news-rules.ts";
import { PATCHBOT_SOURCES, type PatchbotItem, type PatchbotSource } from "./patchbot-feed.ts";
import { patchbotPollSlot } from "./tick-schedule.ts";

const decodeRecoveryMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeRecoveryMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

const ARCHIVED_THREAD = 50_083;

export interface PatchbotEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_PATCHBOT_CHANNEL_ID?: string;
}

export type PatchbotRunEnv = PatchbotEnv & Omit<NewsEnv, keyof PatchbotEnv>;

export type PatchbotStores = PatchStore | NewsRunStores;

const failPatch = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `patchbot.${operation}`, cause });

const mapPatchError = <A, R>(program: Effect.Effect<A, D1Failed, R>): Effect.Effect<A, D1Failed, R> =>
  program.pipe(Effect.mapError(error =>
    error.cause instanceof PatchStoreBatchRequired
      ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
      : error));

type PendingItem = PatchbotItem & {
  readonly created_at: string;
  readonly is_legacy: number;
  readonly legacy_updated_at: string | null;
};

const LEASE_MS = 2 * 60_000;

const PENDING_BATCH = 20;

const BACKFILL_ITEMS = 5;

function nextLegacyReviewAt(previous: string | null, now: string): string {
  const nowMs = Date.parse(now);
  const prevMs = previous === null ? Number.NaN : Date.parse(previous);

  if (Number.isNaN(prevMs)) return now;

  return new Date(Number.isNaN(nowMs) ? prevMs + 1 : Math.max(nowMs, prevMs + 1)).toISOString();
}

const FEED_ALERT_MS = 24 * 60 * 60_000;

function message(item: PatchbotItem): DiscordMessagePayload {
  const summary = item.summary.replace(/([\\`*_[\]<>])/gu, "\\$1");

  return {
    embeds: [{
      title: item.title,
      description: `${summary ? `${summary}\n` : ""}${item.url}`,
      url: item.url,
      timestamp: item.published_at,
    }],
    allowed_mentions: { parse: [] },
  };
}

function urgentMessage(item: PatchbotItem): DiscordMessagePayload {
  return { ...message(item), content: "@here", allowed_mentions: { parse: ["everyone"] } };
}

function saveWowhead(items: readonly PatchbotItem[], now: string): Effect.Effect<void, D1Failed, PatchStore> {
  return mapPatchError(Effect.flatMap(PatchStore, store => store.saveWowhead(items, BACKFILL_ITEMS, now)));
}

function saveSource(source: PatchbotSource["key"], items: readonly PatchbotItem[], now: string): Effect.Effect<void, D1Failed, PatchStore> {
  return mapPatchError(Effect.flatMap(PatchStore, store => store.saveSource(source, items, now)));
}

function lastSuccess(source: PatchbotSource["key"]): Effect.Effect<string | null, D1Failed, PatchStore> {
  return mapPatchError(Effect.flatMap(PatchStore, store => store.readLastSuccess(source)));
}

function isShortFeedOutage(failure: BackgroundJobError, source: PatchbotSource["key"], now: string): Effect.Effect<boolean, D1Failed, PatchStore> {
  if (!isTransientFeedFailure(failure.failure)) return Effect.succeed(false);

  return Effect.map(lastSuccess(source), last => Date.parse(now) - Date.parse(last ?? "") < FEED_ALERT_MS);
}

export function runPatchbot(
  env: PatchbotRunEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PatchbotStores> {
  const channel = env.DISCORD_PATCHBOT_CHANNEL_ID;

  if (channel === undefined || channel === "") return Effect.void;

  if (!/^\d{17,20}$/u.test(channel)) return Effect.fail(failPatch("runPatchbot", new Error("Patchbot channel ID is invalid")));

  return Effect.gen(function* () {
    const slot = patchbotPollSlot(now);
    const token = crypto.randomUUID();
    const patches = yield* PatchStore;
    const news = yield* NewsStore;
    const due = yield* newsSummaryDue(now);
    const claimed = yield* mapPatchError(patches.claimPollLease({ slot, token, leaseUntil: Date.now() + LEASE_MS, due, nowMs: Date.now() }));

    if (!claimed) return;

    const renew = (): Effect.Effect<void, D1Failed, PatchStore> =>
      Effect.flatMap(mapPatchError(patches.renewPollLease(Date.now() + LEASE_MS, token)), renewed =>
        renewed ? Effect.void : Effect.fail(failPatch("renew", new Error("Patchbot lost its delivery lease"))));

    const guarded = guardDiscordFetch(transport, renew);

    const discordRequest = (path: string, payload?: NewsPayload) =>
      discordResponse(env, path, payload === undefined ? "GET" : "POST", payload, guarded);

    const failures: Array<{ readonly source: PatchbotSource["key"]; readonly error: BackgroundJobError }> = [];
    let summaryFailed = false;

    const deferLegacy = (item: PendingItem, reason: string): Effect.Effect<void, D1Failed, PatchStore> =>
      Effect.gen(function* () {
        yield* renew();
        yield* mapPatchError(patches.deferLegacyAttempt(nextLegacyReviewAt(item.legacy_updated_at, now), `patchbot:${item.id}`, token));
        console.warn(JSON.stringify({ event: "patchbot_legacy_review", itemId: item.id, reason }));
      });

    const discord = { channel, request: discordRequest, transport };

    const postItem = (item: PendingItem, target: string, urgent: boolean): Effect.Effect<void, D1Failed, PatchStore | PostOnceStore> =>
      Effect.gen(function* () {
        const ledger = postOnceLedger({
          now: () => now,
          beforeWrite: renew,
          readResultRef: id => mapPatchError(patches.readItemResultRef(id)),
          setResultRef: (id, ref) => Effect.andThen(renew(), mapPatchError(patches.markItemPosted(id, ref))),
          fence: patchbotLeaseFence(token),
        });

        yield* Effect.mapError(
          postOnce({ jobId: item.id, jobKey: `patchbot:${item.id}`, channelId: target, message: urgent ? urgentMessage(item) : message(item) }, {
            ledger,
            transport: {
              listMessages: (id, limit, options) => Effect.flatMap(discordRequest(discordMessagesPath(id, limit, options)), response =>
                Effect.tryPromise({ try: async () => decodeRecoveryMessages(await response.json()), catch: toError })),
              createMessage: (id, payload) => Effect.flatMap(discordRequest(`/channels/${id}/messages`, payload), response =>
                Effect.tryPromise({ try: async () => decodeRecoveryMessage(await response.json()), catch: toError })),
              verifyHistoryReadable: createHistoryReadabilityVerifier({
                guildId: env.DISCORD_GUILD_ID,
                botUserId: env.DISCORD_APPLICATION_ID,
                getResponse: path => discordRequest(path),
              }),
            },
            botUserId: env.DISCORD_APPLICATION_ID,
          }),
          cause => failPatch("postItem", cause),
        );
      });

    const work = Effect.gen(function* () {
      for (const source of PATCHBOT_SOURCES) {
        const last = yield* lastSuccess(source.key);

        if (!due && patchbotPollSlot(last ?? "") === slot) continue;

        yield* Effect.gen(function* () {
          const items = yield* Effect.tryPromise({
            try: () => source.fetch(transport),
            catch: cause => failPatch("fetch", new BackgroundJobError("patchbot_fetch", cause)),
          });

          yield* (source.key === "wowhead" ? saveWowhead(items, now) : saveSource(source.key, items, now)).pipe(
            Effect.mapError(error => failPatch("save", new BackgroundJobError("patchbot_save", error.cause))),
          );
          console.info(JSON.stringify({ event: "patchbot_poll", source: source.key, outcome: "ok", items: items.length }));
        }).pipe(
          Effect.catch(failure => {
            const cause = failure.cause;

            if (!(cause instanceof BackgroundJobError)) return Effect.fail(failure);
            failures.push({ source: source.key, error: cause });
            console.warn(JSON.stringify({ event: "patchbot_poll", source: source.key, outcome: "failed", failure: cause.failure }));

            return Effect.void;
          }),
        );
      }

      const pending = yield* mapPatchError(patches.listPendingItems(PENDING_BATCH));

      yield* ensureDayThread(env, discord, newsDayOf(now), now, {}).pipe(
        Effect.catch(failure => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "forever_news_day_thread_failed", error: failureCode(failure.cause) }));
        })),
      );

      for (const item of pending) {
        const urgent = isUrgent(item);
        const day = itemNewsDay(item);
        const legacy = item.is_legacy === 1;

        yield* Effect.gen(function* () {
          if (urgent) {
            yield* mapPatchError(news.ensureDayRow(day.day, now));
            yield* postItem(item, channel, true);

            return;
          }

          const thread = yield* ensureDayThread(env, discord, day, now, {});

          yield* postItem(item, thread, false).pipe(
            Effect.catch((failure): Effect.Effect<void, D1Failed, PatchStore | NewsStore | PostOnceStore> => {
              const error = failure.cause;

              if (!(error instanceof DiscordHttpError) || !isLostThread(error)) return Effect.fail(failure);

              if (legacy) return deferLegacy(item, `thread_${error.status}`);

              return Effect.gen(function* () {
                yield* mapPatchError(news.clearDayThread(day.day, thread));
                yield* postItem(item, yield* ensureDayThread(env, discord, day, now, { fresh: true }), false);
              });
            }),
          );
        }).pipe(
          Effect.catch(failure => {
            const error = failure.cause;

            if (legacy && error instanceof PostOnceError && error.reason !== "unconfirmed") return deferLegacy(item, error.reason);

            return Effect.fail(failure);
          }),
        );
      }

      yield* runForeverNewsSummary(env, discord, now).pipe(
        Effect.tapError(() => Effect.sync(() => {
          summaryFailed = true;
        })),
      );

      for (const { source, error } of failures) if (!(yield* isShortFeedOutage(error, source, now))) return yield* Effect.fail(failPatch("runPatchbot", error));
    });

    const release = () => mapPatchError(patches.releasePollLease(failures.length > 0 || summaryFailed, slot - 1, token));
    const exit = yield* Effect.exit(work).pipe(Effect.onInterrupt(() => recoverEffectVoid("patchbot_recovery", "release_poll_lease", release())));
    yield* release();

    return yield* exit;
  });
}

function isLostThread(error: DiscordHttpError): boolean {
  return error.status === 404 || error.status === 403 || (error.status === 400 && error.code === ARCHIVED_THREAD);
}
