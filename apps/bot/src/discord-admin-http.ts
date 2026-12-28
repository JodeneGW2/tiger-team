import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { toError } from "@tiger/core/error";
import { DiscordRateLimitError, aroundDiscordFetch, discordFetchWithRetry, discordHttpError, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import type { AuditCode } from "./audit-codes.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";

export class AdminPlanError extends Error {
  readonly code: AuditCode;

  constructor(message: string, code: AuditCode = "blocked") { super(message); this.code = code; }
}

const PIN_LIMIT_CODE = 30003;

export class AdminHttpError extends Error {
  readonly status: number;

  readonly retryAfterMs: number | undefined;

  readonly discordCode: number | undefined;

  constructor(status: number, retryAfterMs?: number, discordCode?: number) { super(`Discord returned HTTP ${status}.`); this.status = status; this.retryAfterMs = retryAfterMs; this.discordCode = discordCode; }

  get plain(): string {
    if (this.status === 401 || this.status === 403) return "The bot does not have permission for that.";

    if (this.status === 404) return "Discord could not find that channel, role or member.";

    if (this.status === 429) return "Discord is rate limiting the bot right now, so it refused that request. Wait a few seconds, then try again.";

    if (this.discordCode === PIN_LIMIT_CODE) return "That channel already has 50 pinned messages, which is the Discord pin limit. Unpin an older message first, then pin this one.";

    return this.status === 400 ? "Discord did not accept that change." : "Discord had a problem with that change.";
  }
}

export function isTransientFailure(error: Error): boolean {
  if (error instanceof AdminHttpError) return error.status === 408 || error.status === 429 || error.status >= 500;

  return error instanceof TypeError || error.name === "TimeoutError" || error.name === "AbortError";
}

const STEP_READS = Symbol("step reads");

export function freshDiscordReads<R>(transport: DiscordFetch<R>): DiscordFetch<R> {
  return Object.assign(aroundDiscordFetch(transport, (call, send) => send({ ...call, cache: "no-store" })), { [STEP_READS]: true });
}

export function adminDiscord<R = never>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN">, transport: DiscordFetch<R>, path: string, method = "GET", body?: Schema.Json, reason?: string): Effect.Effect<Response, AdminHttpError | Error, R> {
  const headers = new Headers({ Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" });

  if (reason !== undefined) headers.set("X-Audit-Log-Reason", encodeURIComponent(reason));

  const refused = (response: Response): Effect.Effect<never, AdminHttpError> =>
    Effect.gen(function* () {
      const retryAfter = response.status === 429
        ? Option.getOrUndefined(yield* Effect.tryPromise({ try: () => retryAfterOf(response), catch: toError }).pipe(Effect.option))
        : undefined;

      const code = response.status === 400 ? (yield* Effect.promise(() => discordHttpError(response))).code ?? undefined : undefined;

      return yield* Effect.fail(new AdminHttpError(response.status, retryAfter, code));
    });

  return discordFetchWithRetry(transport, `${DISCORD_API}${path}`, {
    method, headers, body: body === undefined ? null : JSON.stringify(body),
  }, { retryRateLimits: method === "GET" && !(STEP_READS in transport) }).pipe(
    Effect.mapError(error => error instanceof DiscordRateLimitError ? new AdminHttpError(429, error.retryAfterMs) : error),
    Effect.flatMap(response => {
      if (method === "DELETE" && response.status === 404) return Effect.succeed(response);

      return !response.ok || response.redirected ? refused(response) : Effect.succeed(response);
    }),
  );
}

const decodeRetryAfter = Schema.decodeUnknownOption(Schema.Struct({ retry_after: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) }));

const decodePermissionBodies = Schema.decodeUnknownOption(Schema.Array(looseStruct({ permissions: Schema.optional(Schema.String), allow: Schema.optional(Schema.String) })));

async function retryAfterOf(response: Response): Promise<number | undefined> {
  const header = response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset-after");
  const seconds = header === null ? Number.NaN : Number(header);

  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const body = decodeRetryAfter(await response.clone().json().catch(() => null));

  return Option.isSome(body) ? Math.ceil(body.value.retry_after * 1_000) : undefined;
}

export const holdsAdministrator = (bitsText: string | undefined): boolean => bitsText !== undefined && /^\d+$/u.test(bitsText) && (BigInt(bitsText) & 8n) !== 0n;

export function assertNoAdministrator(body: Schema.Json | undefined): void {
  const written = decodePermissionBodies(Array.isArray(body) ? body : [body]);

  if (Option.isSome(written) && written.value.some(item => holdsAdministrator(item.permissions) || holdsAdministrator(item.allow))) throw new AdminPlanError("I never grant the Administrator permission.", "blocked");
}
