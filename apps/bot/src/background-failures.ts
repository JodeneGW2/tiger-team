import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { classifyFailure } from "@tiger/core/error";
import { positiveInt } from "@tiger/core/schema";
import { DiscordHttpError } from "@tiger/core/discord";
import { noopTelemetry, type TelemetryArea, type TelemetryService } from "@tiger/core/telemetry";
import { AdminHttpError } from "./discord-admin-http.ts";

export interface DefectTelemetry {
  readonly area: TelemetryArea;
  readonly service: TelemetryService;
}

export const DefectTelemetryRef = Context.Reference<DefectTelemetry>("tiger/bot/DefectTelemetry", {
  defaultValue: () => ({ area: "http", service: noopTelemetry }),
});

const KNOWN_DEFECT_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
  "DOMException",
  "AbortError",
  "TimeoutError",
  "D1Failed",
  "DiscordHttpError",
  "AdminHttpError",
  "BackgroundJobError",
  "LeaseLost",
  "PostOnceError",
]);

function safeDefectName(defect: Error): string {
  return KNOWN_DEFECT_NAMES.has(defect.name) ? defect.name : "Error";
}

export function reportDefect(event: string, cause: Cause.Cause<unknown>): Effect.Effect<void> {
  const found = Cause.findDefect(cause);

  if (Result.isFailure(found)) return Effect.void;
  const defect = found.success;
  const name = defect instanceof Error ? safeDefectName(defect) : "NonError";
  const code = failureCode(defect);

  return Effect.flatMap(DefectTelemetryRef, ({ area, service }) =>
    Effect.sync(() => {
      console.error(JSON.stringify({ event, outcome: "defect", name, failure: code }));
      service.failure(area, event, code, defect instanceof Error ? defect : undefined);
    }),
  );
}

function classifyBotFailure(cause: unknown): string | undefined {
  if (cause instanceof BackgroundJobError) return cause.failure;

  if (cause instanceof DiscordHttpError || cause instanceof AdminHttpError) return `discord_http_${cause.status}`;

  return undefined;
}

export function failureCode(cause: unknown): string {
  return classifyFailure(cause, classifyBotFailure);
}

export function logEffectRecovery(event: string, operation: string, cause: unknown): void {
  console.warn(JSON.stringify({ event, operation, code: failureCode(cause) }));
}

export function recoverEffectVoid<A, E, R>(
  event: string,
  operation: string,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.asVoid,
    Effect.catch((error) => Effect.sync(() => { logEffectRecovery(event, operation, error); })),
  );
}

export function recoverEffectWith<A, E, R, B>(
  event: string,
  operation: string,
  fallback: () => B,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A | B, never, R> {
  return program.pipe(
    Effect.catch((error) => Effect.sync(() => {
      logEffectRecovery(event, operation, error);

      return fallback();
    })),
  );
}

export function recoverCauseVoid<A, E, R>(
  event: string,
  operation: string,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const failure = Cause.findError(cause);

      if (Result.isSuccess(failure)) {
        return Effect.sync(() => { logEffectRecovery(event, operation, failure.success); });
      }

      return reportDefect(operation, cause);
    }),
  );
}

export function recoverCauseWith<A, E, R, B>(
  event: string,
  operation: string,
  fallback: () => B,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A | B, never, R> {
  return program.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const failure = Cause.findError(cause);

      if (Result.isSuccess(failure)) {
        return Effect.sync(() => {
          logEffectRecovery(event, operation, failure.success);

          return fallback();
        });
      }

      return Effect.map(reportDefect(operation, cause), fallback);
    }),
  );
}

export function recoverDefectWith<A, E, R, B>(
  operation: string,
  fallback: () => B,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A | B, E, R> {
  return program.pipe(
    Effect.catchDefect((defect) => Effect.map(reportDefect(operation, Cause.die(defect)), fallback)),
  );
}

export class BackgroundJobError extends Error {
  readonly failure: string;

  constructor(operation: "patchbot_fetch" | "patchbot_save", cause: unknown) {
    const failure = failureCode(cause);
    super(`${operation}: ${failure}; saved items remain available`);
    this.failure = `${operation}:${failure}`;
  }
}

const transientFailures: ReadonlySet<string> = new Set([
  "database:internal",
  "database:network",
  "database:overloaded",
  "database:reset",
  "database:timeout",
  "network",
  "timeout",
]);

export function isTransientFailure(code: string): boolean {
  return transientFailures.has(code.replace(/^patchbot_save:/u, ""));
}

export function isTransientFeedFailure(code: string): boolean {
  return /^patchbot_fetch:(?:feed_http_(?:403|429|5\d\d)|timeout|network)$/u.test(code);
}

export const TRANSIENT_ALERT_TICKS = 3;

const STREAK_TTL_MS = 3_600_000;

const STREAK_KEY = "ops/transient-streak.json";

export interface StreakStore {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<object | null>;
  delete(key: string): Promise<void>;
}

const savedStreakSchema = Schema.Struct({ count: positiveInt, at: Schema.Finite });

const decodeSavedStreakOption = Schema.decodeUnknownOption(savedStreakSchema);

export async function recordTransientTick(store: StreakStore | undefined, hadTransient: boolean, now = Date.now()): Promise<number | null> {
  if (store === undefined) return null;

  try {
    const object = await store.get(STREAK_KEY);
    const saved = object === null ? undefined : Option.getOrUndefined(decodeSavedStreakOption(JSON.parse(await object.text())));
    const previous = saved !== undefined && now - saved.at < STREAK_TTL_MS ? saved.count : 0;

    if (!hadTransient) {
      if (object !== null) await store.delete(STREAK_KEY);

      return 0;
    }

    const streak = previous + 1;
    await store.put(STREAK_KEY, JSON.stringify({ count: streak, at: now }));

    return streak;
  } catch {
    return null;
  }
}
