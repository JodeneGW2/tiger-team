import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import type { DiscordFetch } from "@tiger/core/discord";
import { adminDiscord } from "./discord-admin-http.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { D1Failed } from "./stores/d1.ts";

export const decoded = <A>(decode: (value: Schema.Json) => A) => (response: Response): Effect.Effect<A, Error> =>
  Effect.tryPromise({ try: async () => decode(await response.json()), catch: toError });

export const adminRead = <A, R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN">, transport: DiscordFetch<R>, path: string, decode: (value: Schema.Json) => A) =>
  adminDiscord(env, transport, path).pipe(Effect.flatMap(decoded(decode)));

export const failOnThrow = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Error, R> =>
  Effect.catchDefect(effect, defect => Effect.fail(toError(defect)));

export const discordFailed = (operation: string) => <A, E extends Error, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, D1Failed, R> =>
  Effect.mapError(call, failed => new D1Failed({ operation, cause: failed }));
