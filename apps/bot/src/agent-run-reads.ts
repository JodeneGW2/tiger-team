import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { aroundDiscordFetch, type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { failureCode } from "./background-failures.ts";
import { AgentRunQuotaStore } from "./stores/agent-run-quota-store.ts";
import type { D1Failed } from "./stores/d1.ts";

export const READ_MAX_AGE_MS = 30_000;

export const CHECK_MAX_AGE_MS = 10_000;

export function writeCheckReads<R>(transport: DiscordFetch<R>): DiscordFetch<R> & { clear: () => void } {
  const answers = new Map<string, Response>();
  let sequence = 0;

  const clear = () => {
    sequence += 1;
    answers.clear();
  };

  const forget = Effect.sync(clear);

  return Object.assign(aroundDiscordFetch(transport, (call, send) => {
    if (call.method !== "GET") {
      clear();

      return Effect.ensuring(send(call), forget);
    }

    const kept = answers.get(call.url);

    if (kept !== undefined) return Effect.succeed(kept.clone());
    const started = sequence;

    return send(call).pipe(
      Effect.tap(response => Effect.sync(() => {
        if (!response.ok) clear();
        else if (sequence === started && call.cache === "no-store") answers.set(call.url, response.clone());
      })),
      Effect.tapError(() => forget),
    );
  }), { clear });
}

const API = "/api/v10";

const ID = "\\d{17,20}";

function readKey(guild: string, path: string): string | null {
  if (path === "/users/@me") return "me";

  if (path === `/guilds/${guild}/channels`) return "channels";

  if (path === `/guilds/${guild}/roles`) return "roles";

  if (path === `/guilds/${guild}`) return "guild";

  const member = new RegExp(`^/guilds/${guild}/members/(${ID})$`, "u").exec(path)?.[1];

  return member === undefined ? null : `member:${member}`;
}

function changedBy(guild: string, path: string): readonly string[] | null {
  if (new RegExp(`^/channels/${ID}/(?:messages|pins|typing)(?:/|$)`, "u").test(path)) return [];

  if (path === `/guilds/${guild}/channels` || new RegExp(`^/channels/${ID}(?:/permissions/${ID})?$`, "u").test(path)) return ["channels"];
  const member = new RegExp(`^/guilds/${guild}/(?:members|bans)/(${ID})(?:/roles/${ID})?$`, "u").exec(path)?.[1];

  return member === undefined ? null : [`member:${member}`];
}

type ReadCacheOptions = { readonly maxAgeMs: number; readonly now: () => number };

export function runReadCache<R>(
  run: string,
  guild: string,
  transport: DiscordFetch<R>,
  options: ReadCacheOptions,
): DiscordFetch<R | AgentRunQuotaStore> {
  const forget = (keys: readonly string[] | null): Effect.Effect<void, D1Failed, AgentRunQuotaStore> => {
    const marked = keys ?? ["*"];

    if (marked.length === 0) return Effect.void;

    return Effect.flatMap(AgentRunQuotaStore, store => store.forgetRunReads(run, JSON.stringify(marked), keys === null ? null : JSON.stringify(keys), options.now()));
  };

  const pending = new Map<string, Deferred.Deferred<Response, Error | D1Failed>>();

  const writeThenForget = <E, S>(send: Effect.Effect<Response, E, S>, keys: readonly string[] | null) =>
    Effect.uninterruptibleMask(restore => Effect.gen(function* () {
      const sent = yield* Effect.exit(restore(send));
      const forgotten = yield* Effect.exit(forget(keys));

      if (Exit.isFailure(sent)) return yield* Effect.failCause(sent.cause);

      if (Exit.isFailure(forgotten)) return yield* Effect.failCause(forgotten.cause);

      return sent.value;
    }));

  return aroundDiscordFetch(transport, (call, send) => {
    const url = new URL(call.url);
    const path = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : "";

    if (url.hostname !== "discord.com" || path === "") return send(call);

    if (call.method !== "GET") {
      pending.clear();

      return writeThenForget(send(call), changedBy(guild, path));
    }

    const key = url.search === "" ? readKey(guild, path) : null;

    if (key === null) return send(call);

    const read = Effect.gen(function* () {
      const kept = yield* Effect.flatMap(AgentRunQuotaStore, store => store.readCachedRunRead(run, key));
      const at = options.now();
      const bypass = call.cache === "no-store";

      if (kept?.body != null && kept.read_at !== null && (key === "me" || (!bypass && at - kept.read_at <= options.maxAgeMs))) {
        return new Response(kept.body, { status: 200, headers: { "Content-Type": "application/json" } });
      }

      const response = yield* send(call).pipe(Effect.mapError(toError));

      if (response.ok) {
        yield* Effect.tryPromise({ try: () => response.clone().text(), catch: toError }).pipe(
          Effect.flatMap(body => Effect.flatMap(AgentRunQuotaStore, store => store.saveCachedRunRead({
            run,
            key,
            body,
            at,
            expireBefore: at - 3_600_000,
            expectedSeq: kept?.seq ?? 0,
          }))),
          Effect.catch(error => Effect.sync(() => {
            console.warn(JSON.stringify({ event: "agent_run_read_not_kept", run, key, error: failureCode(error) }));
          })),
        );
      }

      return response;
    });

    const pendingKey = `${call.cache ?? ""}:${key}`;
    const waiting = pending.get(pendingKey);

    if (waiting !== undefined) return Effect.map(Deferred.await(waiting), response => response.clone());

    const shared = Deferred.makeUnsafe<Response, Error | D1Failed>();
    pending.set(pendingKey, shared);

    return read.pipe(
      Effect.onExit(exit => Effect.andThen(
        Effect.sync(() => {
          if (pending.get(pendingKey) === shared) pending.delete(pendingKey);
        }),
        Deferred.done(shared, Exit.map(exit, response => response.clone())),
      )),
    );
  });
}
