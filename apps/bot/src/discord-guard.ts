import { aroundDiscordFetch, type DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import type { D1Failed } from "./stores/d1.ts";

export const guardDiscordFetch = <R0, R>(
  transport: DiscordFetch<R0>,
  check: (method: string) => Effect.Effect<void, D1Failed, R>,
): DiscordFetch<R0 | R> =>
  aroundDiscordFetch(transport, (call, send) =>
    check(call.method).pipe(
      Effect.mapError(failed => failed.cause),
      Effect.andThen(send(call)),
    ));
