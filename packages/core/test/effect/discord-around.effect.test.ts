import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { aroundDiscordFetch, createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "../../src/discord/client.ts";


const limit = createDiscordGlobalLimit();

class Lease extends Context.Service<Lease, { readonly held: boolean }>()("test/Lease") {}

it.live("an around hook runs before each attempt, so a retry after a 429 checks again", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    let calls = 0;

    const base = withDiscordGlobalLimit(async () => {
      calls += 1;

      return calls === 1 ? new Response(null, { status: 429, headers: { "retry-after": "0" } }) : new Response("ok");
    }, limit);

    const guarded = aroundDiscordFetch(base, (call, send) => Effect.sync(() => { seen.push(call.method); }).pipe(Effect.andThen(send(call))));
    const response = yield* discordFetchWithRetry(guarded, "https://discord.test/a", { method: "POST" });

    assert.equal(yield* Effect.promise(() => response.text()), "ok");
    assert.deepEqual(seen, ["POST", "POST"]);
  }),
);

it.live("a failing around hook sends nothing and the caller sees its own error", () =>
  Effect.gen(function* () {
    let sent = 0;
    const lost = new Error("lease lost");

    const send: typeof fetch = async () => {
      sent += 1;

      return new Response("ok");
    };

    const guarded = aroundDiscordFetch(withDiscordGlobalLimit(send, limit), () => Effect.fail(lost));
    const failure = yield* Effect.flip(discordFetchWithRetry(guarded, "https://discord.test/a", { method: "POST" }));

    assert.equal(failure, lost);
    assert.equal(sent, 0);
  }),
);

it.live("a hook takes its services from the context of the caller", () =>
  Effect.gen(function* () {
    let sent = 0;

    const base = withDiscordGlobalLimit(async () => {
      sent += 1;

      return new Response("ok");
    }, limit);

    const guarded = aroundDiscordFetch(base, (call, send) =>
      Effect.flatMap(Lease, lease => lease.held ? send(call) : Effect.fail(new Error("lease lost"))));

    const held = yield* discordFetchWithRetry(guarded, "https://discord.test/a", { method: "POST" }).pipe(Effect.provideService(Lease, { held: true }));

    assert.equal(held.status, 200);

    const lost = yield* Effect.flip(discordFetchWithRetry(guarded, "https://discord.test/a", { method: "POST" }).pipe(Effect.provideService(Lease, { held: false })));

    assert.equal(lost.message, "lease lost");
    assert.equal(sent, 1);
  }),
);

it.live("hooks run outer first, and an outer hook can change what the inner hooks and the request see", () =>
  Effect.gen(function* () {
    const order: string[] = [];
    let cache: RequestCache | undefined;

    const base = withDiscordGlobalLimit(async (_input, init) => {
      cache = init?.cache;

      return new Response("ok");
    }, limit);

    const inner = aroundDiscordFetch(base, (call, send) => {
      order.push(`inner:${call.cache}`);

      return send(call);
    });

    const outer = aroundDiscordFetch(inner, (call, send) => {
      order.push("outer");

      return send({ ...call, cache: "no-store" });
    });

    yield* discordFetchWithRetry(outer, "https://discord.test/a", {});
    assert.deepEqual(order, ["outer", "inner:no-store"]);
    assert.equal(cache, "no-store");
  }),
);

it.live("a hook can change the method and the url of the request", () =>
  Effect.gen(function* () {
    const sent: string[] = [];

    const base = withDiscordGlobalLimit(async (input, init) => {
      sent.push(`${init?.method} ${String(input)}`);

      return new Response("ok");
    }, limit);

    const changed = aroundDiscordFetch(base, (call, send) => send({ ...call, method: "GET", url: "https://discord.test/b" }));

    yield* discordFetchWithRetry(changed, "https://discord.test/a", { method: "POST" });
    assert.deepEqual(sent, ["GET https://discord.test/b"]);
  }),
);
