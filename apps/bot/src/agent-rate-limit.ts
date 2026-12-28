import * as Effect from "effect/Effect";
import { AdminHttpError } from "./discord-admin-http.ts";
import { storeFailure } from "./store-effects.ts";

export const RATE_LIMIT_WAIT_MS = 20_000;

const DEFAULT_WAIT_MS = 2_000;

export const isRateLimit = (error: unknown): error is AdminHttpError => error instanceof AdminHttpError && error.status === 429;

export function waitOutRateLimit<A, E, R>(run: Effect.Effect<A, E, R>, wait: (ms: number) => Effect.Effect<void> = Effect.sleep): Effect.Effect<A, E, R> {
  return Effect.catchCause(run, cause => {
    const error = storeFailure(cause);

    if (!isRateLimit(error) || (error.retryAfterMs ?? DEFAULT_WAIT_MS) > RATE_LIMIT_WAIT_MS) return Effect.failCause(cause);

    return Effect.andThen(wait(Math.max(250, error.retryAfterMs ?? DEFAULT_WAIT_MS)), run);
  });
}

export type WriteProgress = "none" | "maybe" | "unknown";

export function rateLimitedResult(error: AdminHttpError, written?: WriteProgress): string {
  const seconds = error.retryAfterMs === undefined ? undefined : Math.ceil(error.retryAfterMs / 1_000);
  const when = seconds === undefined ? "a few seconds" : `about ${seconds} seconds`;

  const notes = {
    unknown: `The tool has no change journal. Check the current state after ${when}. Do not repeat the change.`,
    read: `This read did not run, so it says nothing about the server. Wait ${when}, then call the tool again. Do not tell the member that a change failed or that you cannot verify it until you have tried again.`,
    none: `Discord limited the bot before this change started. Nothing was changed. Wait ${when}, then call the tool again with the same arguments.`,
    maybe: `Discord limited the bot after this change started. Some steps can be applied, and the result is not known. Read the live state (for example list_channels or channel_permissions) before you say what happened. Do not repeat the change with a new call until you have read it. Wait ${when} before the next call.`,
  } as const;

  return JSON.stringify({
    ok: written === undefined ? undefined : false,
    rateLimited: true,
    error: "Discord is rate limiting the bot right now.",
    retryAfterSeconds: seconds,
    note: notes[written ?? "read"],
  });
}
