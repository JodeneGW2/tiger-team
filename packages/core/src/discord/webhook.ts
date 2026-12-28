import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schedule from "effect/Schedule";
import type { DiscordMessagePayload } from "../discord-message.ts";
import { discordFailureError, type DiscordFetch } from "./client.ts";
import { DiscordTransport, type DiscordTransportFailure } from "./transport.ts";

const PATCH_RETRIES = 2;

interface PatchOriginalResponseInput<R> {
  readonly applicationId: string;
  readonly token: string;
  readonly payload: DiscordMessagePayload;
  readonly transport: DiscordFetch<R>;
  readonly deadline?: number;
}

class ServerRefused extends Data.TaggedError("ServerRefused")<{ readonly response: Response }> {}

const isRetryable = (failure: ServerRefused | DiscordTransportFailure): boolean => Match.value(failure).pipe(
  Match.tag("ServerRefused", "DiscordTransportError", "DiscordRequestTimeoutError", () => true),
  Match.orElse(() => false),
);

export function originalResponseUrl(applicationId: string, token: string): string {
  return `https://discord.com/api/v10/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`;
}

export function patchOriginalResponse<R>(input: PatchOriginalResponseInput<R>): Effect.Effect<Response, Error, R> {
  const discord = DiscordTransport.make(input.transport, input.transport.globalLimitUntil, input.transport.around);

  const send = discord.fetch(originalResponseUrl(input.applicationId, input.token), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input.payload),
  }, { deadline: input.deadline }).pipe(
    Effect.flatMap(response => response.status >= 500 ? Effect.fail(new ServerRefused({ response })) : Effect.succeed(response)),
  );

  return send.pipe(
    Effect.retry({
      schedule: Schedule.exponential("250 millis"),
      times: PATCH_RETRIES,
      while: isRetryable,
    }),
    Effect.catchTag("ServerRefused", refused => Effect.succeed(refused.response)),
    Effect.mapError(failure => discordFailureError(failure)),
  );
}
