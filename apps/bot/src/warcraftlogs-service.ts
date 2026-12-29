import { readBoundedText } from "@tiger/core/bounded-stream";
import { Base64 } from "effect/encoding";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { sendAround, type DiscordCall } from "@tiger/core/discord";
import { findLeaseLost, type LeaseLost } from "./capabilities/lease.ts";
import { EntryScope } from "./entry-scope.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogBudgetStore } from "./stores/log-budget-store.ts";
import { WclTokenStore, type StoredWclToken } from "./stores/wcl-token-store.ts";
import type { Priority, QueryAnswer, Quota, WclConfig, WclFailure, WclJson, WclTransport } from "./warcraftlogs-client.ts";

export const WCL_API_ORIGIN = "https://www.warcraftlogs.com";

const TOKEN_URL = `${WCL_API_ORIGIN}/oauth/token`;

const GRAPHQL_URL = `${WCL_API_ORIGIN}/api/v2/client`;

const MAX_REPLY_BYTES = 1_000_000;

export const DEFAULT_TIMEOUT_MS = 10_000;

const DEFAULT_RETRY_SECONDS = 60;

const TOKEN_MARGIN_MS = 60_000;

const MAX_ERRORS = 8;

const MAX_ERROR_CHARS = 300;

export class WclError extends Data.TaggedError("WclError")<{ readonly reason: WclFailure; readonly retryAfterSeconds: number | null }> {}

const wclError = (reason: WclFailure, retryAfterSeconds: number | null = null): WclError => new WclError({ reason, retryAfterSeconds });

const tokenStoreFailed = (error: D1Failed): WclStop => findLeaseLost(error) ?? wclError("temporary_failure");

export interface Reply {
  readonly status: number;
  readonly text: string;
  readonly retryAfter: number | null;
}

const dropBody = (response: Response) => Effect.promise(async () => {
  await response.body?.cancel().catch(() => undefined);
});

async function readCapped(response: Response, signal: AbortSignal): Promise<string | null> {
  const length = Number(response.headers.get("content-length"));

  if (Number.isFinite(length) && length > MAX_REPLY_BYTES) {
    await response.body?.cancel().catch(() => undefined);

    return null;
  }

  const reader = response.body?.getReader();

  if (reader === undefined) return "";
  signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });

  const text = await readBoundedText(reader, MAX_REPLY_BYTES, new TextDecoder());

  if (text === null) await reader.cancel();

  return text;
}

export type WclStop = WclError | LeaseLost | D1Failed;

export type WclClientStores = LogBudgetStore | WclTokenStore | EntryScope;

export interface WclHttp<R = never> {
  readonly timeoutMs?: number;
  post(url: string, headers: Readonly<Record<string, string>>, body: string): Effect.Effect<Reply, WclStop, R>;
}

const deadlineFromBudget = (timeoutMs: number | undefined): Effect.Effect<bigint> =>
  Effect.map(
    Clock.monotonicTimeNanos,
    current => current + BigInt(Math.max(0, Math.ceil(timeoutMs ?? DEFAULT_TIMEOUT_MS))) * 1_000_000n,
  );

const checkDeadline = (deadlineNanos: bigint): Effect.Effect<bigint, WclError> =>
  Effect.flatMap(Clock.monotonicTimeNanos, current => {
    const remaining = deadlineNanos - current;

    return remaining <= 0n ? Effect.fail(wclError("temporary_failure")) : Effect.succeed(remaining);
  });

const withRemainingBudget = <A, E, R>(
  deadlineNanos: bigint,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | WclError, R> =>
  Effect.flatMap(checkDeadline(deadlineNanos), remaining =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: Duration.nanos(remaining),
        orElse: () => Effect.fail(wclError("temporary_failure")),
      }),
    ),
  );

export function wclHttp<R = never>(transport: WclTransport<R>, timeoutMs: number): WclHttp<R> {
  const post = Effect.fnUntraced(function*(url: string, headers: Readonly<Record<string, string>>, body: string) {
    if (url !== TOKEN_URL && url !== GRAPHQL_URL) return yield* wclError("invalid_response");

    const send = (call: DiscordCall) => Effect.tryPromise({
      try: signal => transport(call.url, { method: call.method, headers, body, redirect: "manual", signal }),
      catch: cause => findLeaseLost(cause) ?? wclError("temporary_failure"),
    });

    const call: DiscordCall = { method: "POST", url, cache: undefined };

    const response = yield* sendAround(transport.around, call, send).pipe(
      Effect.catch((error): Effect.Effect<never, WclStop> => Effect.fail(findLeaseLost(error) ?? wclError("temporary_failure"))),
    );

    if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      yield* dropBody(response);

      return yield* wclError("invalid_response");
    }

    const text = yield* Effect.tryPromise({ try: signal => readCapped(response, signal), catch: cause => findLeaseLost(cause) ?? wclError("temporary_failure") });

    if (text === null) return yield* wclError("invalid_response");
    const retry = Number(response.headers.get("retry-after"));

    return { status: response.status, text, retryAfter: Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : null };
  }, Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(wclError("temporary_failure")) }));

  return { timeoutMs, post };
}

export class WclPoints extends Context.Service<WclPoints, {
  admit(priority: Priority): Effect.Effect<number | null, D1Failed, LogBudgetStore>;
  record(quota: Quota): Effect.Effect<void, never, LogBudgetStore>;
  defer(seconds: number): Effect.Effect<void, never, LogBudgetStore>;
}>()("@tiger/bot/WclPoints") {
  static readonly none = WclPoints.of({ admit: () => Effect.succeed(null), record: () => Effect.void, defer: () => Effect.void });
}

const tokenSchema = Schema.Struct({ access_token: Schema.String.check(Schema.isMinLength(1)), expires_in: Schema.Finite.check(Schema.isGreaterThan(0)) });

const decodeToken = Schema.decodeUnknownSync(tokenSchema);

interface TokenFlight {
  readonly granted: Map<string, StoredWclToken>;
  readonly inflight: Map<string, Deferred.Deferred<string, WclStop>>;
}

const requestToken = Effect.fnUntraced(function*<R>(http: WclHttp<R>, config: WclConfig, now: () => number) {
  const reply = yield* http.post(TOKEN_URL, { authorization: `Basic ${Base64.encode(`${config.clientId}:${config.clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, "grant_type=client_credentials");

  if (reply.status === 401 || reply.status === 403 || reply.status === 400) return yield* wclError("access_denied");

  if (reply.status === 429) return yield* wclError("rate_limited");

  if (reply.status < 200 || reply.status >= 300) return yield* wclError("temporary_failure");

  if (reply.status !== 200) return yield* wclError("invalid_response");
  const parsed = yield* Effect.try({ try: () => decodeToken(JSON.parse(reply.text)), catch: () => wclError("invalid_response") });

  return { token: parsed.access_token, expiresAt: now() + parsed.expires_in * 1_000 - TOKEN_MARGIN_MS };
});

const tokenFor = <R>(
  http: WclHttp<R>,
  config: WclConfig,
  now: () => number,
  flight: TokenFlight,
): Effect.Effect<string, WclStop, R | WclTokenStore | EntryScope> => Effect.uninterruptibleMask(restore => Effect.suspend(() => {
  const current = flight.granted.get(config.clientId);

  if (current !== undefined && current.expiresAt > now()) return Effect.succeed(current.token);
  const pending = flight.inflight.get(config.clientId);

  if (pending !== undefined) return restore(Deferred.await(pending));
  const started = Deferred.makeUnsafe<string, WclStop>();
  flight.inflight.set(config.clientId, started);

  const request = Effect.gen(function*() {
    const stored = yield* Effect.mapError(Effect.flatMap(WclTokenStore, tokens => tokens.readValid(now())), tokenStoreFailed);

    if (stored !== null) return stored;
    const fresh = yield* requestToken(http, config, now);

    if (flight.inflight.get(config.clientId) === started) {
      yield* Effect.mapError(Effect.flatMap(WclTokenStore, tokens => tokens.save(fresh.token, fresh.expiresAt)), tokenStoreFailed);
    }

    return fresh;
  }).pipe(
    Effect.onExit(exit => Effect.sync(() => {
      if (flight.inflight.get(config.clientId) !== started) return;
      flight.inflight.delete(config.clientId);

      if (Exit.isSuccess(exit)) flight.granted.set(config.clientId, exit.value);
    })),
    Effect.map(grant => grant.token),
    Deferred.into(started),
  );

  return Effect.flatMap(EntryScope, scope => Effect.forkIn(request, scope)).pipe(Effect.andThen(restore(Deferred.await(started))));
}));

function classify(errors: readonly { readonly message?: string | undefined }[]): WclFailure {
  const text = errors.map(error => error.message ?? "").join(" ").toLowerCase();

  if (/rate limit|too many|points/u.test(text)) return "rate_limited";

  if (/permission|not authori[sz]ed|private|forbidden|not allowed/u.test(text)) return "access_denied";

  if (/does not exist|not found|no report/u.test(text)) return "not_found";

  return "invalid_response";
}

export const QUOTA_FIELDS = "rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }";

const quotaSchema = Schema.Struct({ limitPerHour: Schema.Finite, pointsSpentThisHour: Schema.Finite, pointsResetIn: Schema.Finite });

export const withQuota = Schema.Struct({ rateLimitData: Schema.optional(Schema.NullOr(quotaSchema)) });

const decodeWithQuotaOption = Schema.decodeUnknownOption(withQuota);

const envelopeSchema = Schema.Struct({
  data: Schema.optional(Schema.Unknown),
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.optional(Schema.String) }))),
});

type Envelope = typeof envelopeSchema.Type;

const decodeEnvelope = Schema.decodeUnknownSync(envelopeSchema);

const decodeJsonOption = Schema.decodeUnknownOption(Schema.Json);

const parseEnvelope = (reply: Reply, failure: WclFailure) => Effect.try({ try: () => decodeEnvelope(JSON.parse(reply.text)), catch: () => wclError(failure) });

function quotaOf(envelope: Envelope): Quota | null {
  return Option.getOrUndefined(decodeWithQuotaOption(envelope.data))?.rateLimitData ?? null;
}

export interface NamedQuery<Raw, Result> {
  readonly name: string;
  readonly text: string;
  readonly schema: Schema.Decoder<Raw, never>;
  readonly pick: (raw: Raw) => Result | null;
}

export interface Answer<T> {
  readonly value: T;
  readonly partial: boolean;
}

export interface WclApi<R = never> {
  read<Raw, Result>(query: NamedQuery<Raw, Result>, variables: Readonly<Record<string, string | number>>, priority: Priority): Effect.Effect<Answer<Result>, WclStop, R>;
  query(text: string, variables: Readonly<Record<string, WclJson>>, priority: Priority): Effect.Effect<Answer<QueryAnswer>, WclStop, R>;
}

export function wclApi<R = never>(config: WclConfig, now: () => number, http: WclHttp<R>, points: WclPoints["Service"]): WclApi<R | WclClientStores> {
const flight: TokenFlight = { granted: new Map(), inflight: new Map() };

const send = Effect.fnUntraced(function*(deadlineNanos: bigint, operationName: string | undefined, text: string, variables: Readonly<Record<string, WclJson>>, priority: Priority) {
  const wait = yield* withRemainingBudget(deadlineNanos, points.admit(priority));

  if (wait !== null) return yield* wclError("deferred", wait);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = yield* withRemainingBudget(deadlineNanos, tokenFor(http, config, now, flight));

    const reply = yield* withRemainingBudget(
      deadlineNanos,
      http.post(GRAPHQL_URL, { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" }, JSON.stringify({ operationName, query: text, variables })),
    );

    if (reply.status === 401) {
      if (flight.granted.get(config.clientId)?.token === token) flight.granted.delete(config.clientId);
      yield* withRemainingBudget(deadlineNanos, Effect.mapError(Effect.flatMap(WclTokenStore, tokens => tokens.clearIfMatches(token)), tokenStoreFailed));

      continue;
    }

    if (reply.status === 429) {
      const retry = reply.retryAfter ?? DEFAULT_RETRY_SECONDS;
      yield* withRemainingBudget(deadlineNanos, points.defer(retry));

      return yield* wclError("rate_limited", retry);
    }

    if (reply.status === 404) return yield* wclError("not_found");

    if (reply.status === 403) return yield* wclError("access_denied");

    if (reply.status >= 500) return yield* wclError("temporary_failure", reply.retryAfter);

    return reply;
  }

  return yield* wclError("access_denied");
});

const read = <Raw, Result>(query: NamedQuery<Raw, Result>, variables: Readonly<Record<string, string | number>>, priority: Priority) => Effect.gen(function*() {
  const deadlineNanos = yield* deadlineFromBudget(http.timeoutMs);
  const reply = yield* send(deadlineNanos, query.name, query.text, variables, priority);

  if (reply.status !== 200) {
    return yield* wclError(reply.status === 400 || (reply.status > 200 && reply.status < 300) ? "invalid_response" : "temporary_failure");
  }

  const envelope = yield* parseEnvelope(reply, "invalid_response");
  yield* checkDeadline(deadlineNanos);
  const errors = envelope.errors ?? [];

  if (envelope.data === undefined || envelope.data === null) return yield* wclError(errors.length === 0 ? "invalid_response" : classify(errors));
  const quota = quotaOf(envelope);

  if (quota !== null) yield* withRemainingBudget(deadlineNanos, points.record(quota));
  const parsed = Schema.decodeUnknownOption(query.schema)(envelope.data);
  yield* checkDeadline(deadlineNanos);

  if (Option.isNone(parsed)) return yield* wclError(errors.length === 0 ? "invalid_response" : classify(errors));
  const value = query.pick(parsed.value);
  yield* checkDeadline(deadlineNanos);

  if (value === null) return yield* wclError(errors.length === 0 ? "not_found" : classify(errors));

  return { value, partial: errors.length > 0 };
});

const query = Effect.fnUntraced(function*(text: string, variables: Readonly<Record<string, WclJson>>, priority: Priority) {
  const deadlineNanos = yield* deadlineFromBudget(http.timeoutMs);
  const reply = yield* send(deadlineNanos, undefined, text, variables, priority);

  if (reply.status === 400) {
    const envelope = yield* parseEnvelope(reply, "invalid_response");
    yield* checkDeadline(deadlineNanos);
    const errors = (envelope.errors ?? []).slice(0, MAX_ERRORS).map(error => (error.message ?? "Unknown error").slice(0, MAX_ERROR_CHARS));

    if (errors.length === 0) return yield* wclError("invalid_response");

    return { value: { data: null, errors }, partial: true };
  }

  if (reply.status !== 200) {
    return yield* wclError(reply.status > 200 && reply.status < 300 ? "invalid_response" : "temporary_failure");
  }

  const envelope = yield* parseEnvelope(reply, "invalid_response");
  yield* checkDeadline(deadlineNanos);
  const errors = (envelope.errors ?? []).slice(0, MAX_ERRORS).map(error => (error.message ?? "Unknown error").slice(0, MAX_ERROR_CHARS));
  const quota = quotaOf(envelope);

  if (quota !== null) yield* withRemainingBudget(deadlineNanos, points.record(quota));

  if (envelope.data === undefined && errors.length === 0) return yield* wclError("invalid_response");
  const data = Option.getOrNull(decodeJsonOption(envelope.data ?? null));
  yield* checkDeadline(deadlineNanos);

  return { value: { data, errors }, partial: errors.length > 0 };
});

  return { read, query };
}
