import type {
  DiscordMessage,
  DiscordMessagePayload,
} from "../discord-message.ts";
import {
  commandOf,
  initialPostOnceSnapshot,
  isValidSnowflake,
  POST_ONCE_PAGE_SIZE,
  postOnceFailureMessage,
  step,
  type PostOnceAttempt,
  type PostOnceCommand,
  type PostOnceEvent,
  type PostOnceFailureReason,
  type PostOnceMode,
  type PostOnceSnapshot,
} from "../lifecycle/post-once.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { toError } from "../error.ts";
import { DiscordHttpError } from "./client.ts";

export const DISCORD_POST_MARKER_PREFIX = "tiger-team:job:";

const MAX_DISCORD_CONTENT = 2_000;

const HIDDEN_MARKER_START = " \u2060";

const HIDDEN_ZERO = "\u200B";

const HIDDEN_ONE = "\u200C";

export interface DiscordMessagePageOptions {
  readonly after?: string | undefined;
  readonly before?: string | undefined;
}

export interface DiscordMessageTransport<R = never> {
  listMessages(
    channelId: string,
    limit: number,
    options?: DiscordMessagePageOptions,
  ): Effect.Effect<readonly DiscordMessage[], Error, R>;
  createMessage(
    channelId: string,
    payload: DiscordMessagePayload,
  ): Effect.Effect<DiscordMessage, Error, R>;
  isRefusal?(error: Error): boolean;
  verifyHistoryReadable(channelId: string): Effect.Effect<boolean, Error, R>;
}

export interface PostOnceScanProgress {
  readonly scanAfter: string | null;
  readonly scanMatchId: string | null;
}

export interface PostOnceLedger<E extends Error = Error, R = never> {
  readResultRef(jobId: string): Effect.Effect<string | null, E, R>;
  setResultRef(jobId: string, resultRef: string): Effect.Effect<void, E, R>;
  readAttempt(jobKey: string, channelId: string): Effect.Effect<PostOnceAttempt | null, E, R>;
  beginAttempt(jobKey: string, channelId: string, headBeforePost: string | null): Effect.Effect<void, E, R>;
  updateAttempt(jobKey: string, channelId: string, progress: PostOnceScanProgress): Effect.Effect<void, E, R>;
  clearAttempt(jobKey: string, channelId: string): Effect.Effect<void, E, R>;
}

export class PostOnceError extends Error {
  readonly reason: PostOnceFailureReason;

  constructor(reason: PostOnceFailureReason, message: string) {
    super(message);
    this.name = "PostOnceError";
    this.reason = reason;
  }
}

export interface PostOnceInput {
  readonly jobId: string;
  readonly jobKey: string;
  readonly channelId: string;
  readonly message: DiscordMessagePayload;
}

export type RecoverPostOnceInput = Pick<PostOnceInput, "jobId" | "jobKey" | "channelId">;

export interface CommitPostOnceResultInput {
  readonly jobId: string;
  readonly resultRef: string;
}

export type PostOnceDependencies<E extends Error = Error, RL = never, RT = never> = {
  readonly ledger: PostOnceLedger<E, RL>;
  readonly transport: DiscordMessageTransport<RT>;
} & (
  | { readonly botUserId: string }
  | { readonly readBotUserId: Effect.Effect<string, Error, RT> }
);

export function isDefiniteRefusalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function discordMessagesPath(
  channelId: string,
  limit: number,
  options?: DiscordMessagePageOptions,
): string {
  const clamped = Math.min(POST_ONCE_PAGE_SIZE, Math.max(1, Math.floor(limit)));
  const params = new URLSearchParams({ limit: String(clamped) });

  if (options?.after !== undefined) {
    params.set("after", options.after);
  } else if (options?.before !== undefined) {
    params.set("before", options.before);
  }

  return `/channels/${encodeURIComponent(channelId)}/messages?${params.toString()}`;
}

export function postOnceMarker(jobKey: string): string {
  if (jobKey.length === 0) {
    throw new Error("A post-once job key is required");
  }

  return `${DISCORD_POST_MARKER_PREFIX}${jobKey}`;
}

function hiddenMarkerFor(marker: string): string {
  let hash = 0xcbf29ce484222325n;

  for (const byte of new TextEncoder().encode(marker)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }

  const bits = hash.toString(2).padStart(64, "0");

  return `${HIDDEN_MARKER_START}${[...bits].map(bit => (bit === "1" ? HIDDEN_ONE : HIDDEN_ZERO)).join("")}`;
}

export function hasPostMarker(message: DiscordMessage, marker: string): boolean {
  if (message.content?.endsWith(hiddenMarkerFor(marker)) === true) {
    return true;
  }

  for (const embed of message.embeds ?? []) {
    const footerText = embed.footer?.text;

    if (footerText === marker || footerText?.endsWith(` · ${marker}`) === true) {
      return true;
    }
  }

  return false;
}

export function isPostOnceMessage(message: DiscordMessage, jobKey: string): boolean {
  return hasPostMarker(message, postOnceMarker(jobKey));
}

export function withHiddenMarker(
  message: DiscordMessagePayload,
  marker: string,
): DiscordMessagePayload {
  const hidden = hiddenMarkerFor(marker);

  return {
    ...message,
    content: `${(message.content ?? "").slice(0, MAX_DISCORD_CONTENT - hidden.length)}${hidden}`,
  };
}

function resultRef(channelId: string, messageId: string): string {
  if (channelId.length === 0 || messageId.length === 0) {
    throw new Error("Discord messages require channel and message IDs");
  }

  return `${channelId}:${messageId}`;
}

function maxSnowflake(messages: readonly DiscordMessage[]): string | null {
  let best: bigint | null = null;
  let bestText: string | null = null;

  for (const message of messages) {
    if (!isValidSnowflake(message.id)) {
      continue;
    }

    const value = BigInt(message.id);

    if (best === null || value > best) {
      best = value;
      bestText = message.id;
    }
  }

  return bestText;
}

interface LastFailure {
  error: Error | null;
}

const attempt = <A>(run: () => A): Effect.Effect<A, Error> =>
  Effect.try({ try: run, catch: toError });

const readBotId = <RT>(dependencies: { readonly botUserId: string } | { readonly readBotUserId: Effect.Effect<string, Error, RT> }): Effect.Effect<() => Effect.Effect<string, Error, RT>, Error> =>
  Effect.gen(function* () {
    if ("botUserId" in dependencies) {
      const id = dependencies.botUserId;

      if (id.length === 0) return yield* Effect.fail(new Error("A post-once bot user ID is required"));

      return () => Effect.succeed(id);
    }

    const { readBotUserId } = dependencies;
    let cached: string | null = null;

    return () => Effect.gen(function* () {
      if (cached !== null) return cached;

      const id = yield* readBotUserId;

      if (id.length === 0) return yield* Effect.fail(new Error("A post-once bot user ID is required"));
      cached = id;

      return id;
    });
  });

type PageScanResult =
  | { readonly kind: "duplicate" }
  | { readonly kind: "ok"; readonly matchedId: string | null };

const scanPageMatches = <RT>(
  page: readonly DiscordMessage[],
  channelId: string,
  marker: string,
  currentMatchId: string | null,
  getBotId: () => Effect.Effect<string, Error, RT>,
): Effect.Effect<PageScanResult, Error, RT> =>
  Effect.gen(function* () {
    let matchedId = currentMatchId;

    for (const message of page) {
      if (message.channel_id !== undefined && message.channel_id !== channelId) continue;

      if (!hasPostMarker(message, marker)) continue;

      const botId = yield* getBotId();

      if (message.author?.id !== botId) continue;

      if (matchedId === null) matchedId = message.id;
      else if (matchedId !== message.id) return { kind: "duplicate" };
    }

    return { kind: "ok", matchedId };
  });

function isDefiniteRefusal<RT>(error: Error, transport: DiscordMessageTransport<RT>): boolean {
  if (error instanceof DiscordHttpError && isDefiniteRefusalStatus(error.status)) {
    return true;
  }

  return transport.isRefusal?.(error) === true;
}

const runPostOnceMachine = <E extends Error, RL, RT>(
  input: RecoverPostOnceInput,
  dependencies: PostOnceDependencies<E, RL, RT>,
  mode: PostOnceMode,
  message?: DiscordMessagePayload,
): Effect.Effect<string | null, Error, RL | RT> =>
  Effect.gen(function* () {
    if (input.jobId.length === 0 || input.channelId.length === 0) return yield* Effect.fail(new Error("A post-once job and channel are required"));

    const getBotId = yield* readBotId(dependencies);
    const { ledger, transport } = dependencies;
    let snapshot: PostOnceSnapshot = initialPostOnceSnapshot(mode);
    let marker: string | null = null;
    const last: LastFailure = { error: null };
    let scanningRecoveryPage = false;

    const ensureMarker = attempt((): string => {
      marker ??= postOnceMarker(input.jobKey);

      return marker;
    });

    const advance = (event: PostOnceEvent): Effect.Effect<void, Error> =>
      attempt(() => {
        const transitioned = step(snapshot.value, snapshot.context, event);

        if (transitioned === null) {
          throw new Error(`Unexpected post-once lifecycle event "${event.type}" in state "${snapshot.value}"`);
        }

        snapshot = transitioned;
      });

    const executeCommand = (command: PostOnceCommand): Effect.Effect<PostOnceEvent, Error, RL | RT> =>
      Effect.gen(function* () {
        if (command.kind === "readResultRef") {
          const existing = yield* ledger.readResultRef(input.jobId);

          return existing === null ? { type: "refAbsent" } : { type: "refFound", resultRef: existing };
        }

        if (command.kind === "readAttempt") {
          const found = yield* ledger.readAttempt(input.jobKey, input.channelId);

          if (found === null) return { type: "attemptAbsent" };

          yield* ensureMarker;

          return { type: "attemptFound", attempt: found };
        }

        if (command.kind === "listRecoveryPage") {
          const page = yield* transport.listMessages(input.channelId, command.limit, { after: command.cursor });

          if (page.length === 0) {
            return { type: "pageRead", pageLength: 0, matchedId: snapshot.context.matchedId, nextCursor: null, advanced: false };
          }

          scanningRecoveryPage = true;

          const scanned = yield* scanPageMatches(page, input.channelId, yield* ensureMarker, snapshot.context.matchedId, getBotId);

          if (scanned.kind === "duplicate") return { type: "duplicateFound" };

          const nextCursor = maxSnowflake(page);

          return {
            type: "pageRead",
            pageLength: page.length,
            matchedId: scanned.matchedId,
            nextCursor,
            advanced: nextCursor !== null && BigInt(nextCursor) > BigInt(command.cursor),
          };
        }

        if (command.kind === "verifyHistoryReadable") {
          return { type: "readable", readable: yield* transport.verifyHistoryReadable(input.channelId) };
        }

        if (command.kind === "listRecentMessages") {
          const currentMarker = yield* ensureMarker;
          const recent = yield* transport.listMessages(input.channelId, command.limit);
          const scanned = yield* scanPageMatches(recent, input.channelId, currentMarker, null, getBotId);

          if (scanned.kind === "duplicate") return { type: "duplicateFound" };

          return { type: "recentScanned", matchedId: scanned.matchedId, headBeforePost: maxSnowflake(recent) };
        }

        if (command.kind === "beginAttempt") {
          yield* ledger.beginAttempt(input.jobKey, input.channelId, command.headBeforePost);

          return { type: "begun" };
        }

        if (command.kind === "createMessage") {
          if (message === undefined) return yield* Effect.fail(new Error("A post-once message payload is required"));

          const hidden = withHiddenMarker(message, yield* ensureMarker);
          const posted = yield* transport.createMessage(input.channelId, hidden);

          if (posted.channel_id !== undefined && posted.channel_id !== input.channelId) {
            last.error = new Error("Discord returned a mismatched channel ID");

            return { type: "callFailed" };
          }

          return { type: "created", messageId: posted.id };
        }

        if (command.kind === "setResultRef") {
          const committedRef = yield* attempt(() => resultRef(input.channelId, command.matchedId));
          yield* ledger.setResultRef(input.jobId, committedRef);

          return { type: "saved", resultRef: committedRef };
        }

        if (command.kind === "updateAttempt") {
          yield* ledger.updateAttempt(input.jobKey, input.channelId, { scanAfter: command.scanAfter, scanMatchId: command.scanMatchId });

          return { type: "progressSaved" };
        }

        yield* ledger.clearAttempt(input.jobKey, input.channelId);

        return { type: "cleared" };
      });

    for (;;) {
      const command = commandOf(snapshot);

      if (command === null) {
        if (snapshot.value === "posted") {
          if (snapshot.context.resultRef === null) return yield* Effect.fail(new Error("Post-once lifecycle reached posted without a result reference"));

          return snapshot.context.resultRef;
        }

        if (snapshot.value === "notPosted") return null;

        if (snapshot.context.reason !== null) {
          return yield* Effect.fail(new PostOnceError(snapshot.context.reason, postOnceFailureMessage(snapshot.context.reason, snapshot.context.cursor === null)));
        }

        if (last.error !== null) return yield* Effect.fail(last.error);

        return yield* Effect.fail(new Error(`Post-once lifecycle stopped in state "${snapshot.value}"`));
      }

      scanningRecoveryPage = false;

      const event = yield* executeCommand(command).pipe(
        Effect.catchCause((cause): Effect.Effect<PostOnceEvent> => {
          if (command.kind === "clearAttempt") return Effect.succeed({ type: "cleared" });

          if (command.kind === "updateAttempt" && command.ignoreFailure) return Effect.succeed({ type: "progressSaved" });
          const error = toError(Cause.squash(cause));
          last.error = error;

          if (command.kind === "createMessage" && isDefiniteRefusal(error, transport)) return Effect.succeed({ type: "refused" });

          return Effect.succeed({ type: scanningRecoveryPage ? "scanFailed" : "callFailed" });
        }),
      );

      yield* advance(event);
    }
  });

export const commitPostOnceResult = <E extends Error, R>(
  input: CommitPostOnceResultInput,
  dependencies: { readonly ledger: PostOnceLedger<E, R> },
): Effect.Effect<void, Error | E, R> =>
  input.jobId.length === 0 || input.resultRef.length === 0
    ? Effect.fail(new Error("A post-once job ID and result reference are required"))
    : dependencies.ledger.setResultRef(input.jobId, input.resultRef);

export const recoverPostOnce = <E extends Error, RL, RT>(
  input: RecoverPostOnceInput,
  dependencies: PostOnceDependencies<E, RL, RT>,
): Effect.Effect<string | null, Error, RL | RT> =>
  runPostOnceMachine(input, dependencies, "recover");

export const postOnce = <E extends Error, RL, RT>(
  input: PostOnceInput,
  dependencies: PostOnceDependencies<E, RL, RT>,
): Effect.Effect<string, Error, RL | RT> =>
  Effect.flatMap(runPostOnceMachine(input, dependencies, "post", input.message), ref =>
    ref === null ? Effect.fail(new Error("Post-once lifecycle ended without posting")) : Effect.succeed(ref));
