import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, DiscordHttpError, withDiscordGlobalLimit } from "@tiger/core/discord";
import { AdminHttpError, adminDiscord } from "../src/discord-admin-http.ts";
import { guardDiscordFetch } from "../src/discord-guard.ts";
import { discordRequest } from "../src/discord-rest.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { runPure } from "./run-effect.ts";

const env = { DISCORD_BOT_TOKEN: "synthetic" };

const answering = (make: () => Response) => {
  const sent: string[] = [];

  const transport = withDiscordGlobalLimit(async (input, init) => {
    sent.push(`${init?.method ?? "GET"} ${String(input)}`);

    return make();
  }, createDiscordGlobalLimit());

  return { transport, sent };
};

class Lease extends Context.Service<Lease, { readonly held: boolean }>()("test/Lease") {}

const heldLease = (method: string) =>
  method === "GET"
    ? Effect.void
    : Effect.flatMap(Lease, lease => lease.held ? Effect.void : Effect.fail(new D1Failed({ operation: "test.lease", cause: new Error("lease lost") })));

test("discordRequest decodes the body and keeps DiscordHttpError with its status and code", async () => {
  const ok = answering(() => Response.json({ id: "1" }));
  const decoded = await runPure(discordRequest(env, "/x", "GET", Schema.Struct({ id: Schema.String }), undefined, ok.transport));

  assert.deepEqual(decoded, { id: "1" });

  const refused = answering(() => Response.json({ code: 50013 }, { status: 403 }));
  const failure = await runPure(Effect.flip(discordRequest(env, "/x", "GET", Schema.Unknown, undefined, refused.transport)));

  assert.ok(failure instanceof DiscordHttpError);
  assert.equal(failure.status, 403);
  assert.equal(failure.code, 50013);
});

test("adminDiscord fails with AdminHttpError that keeps status, retry wait and Discord code", async () => {
  const limited = answering(() => Response.json({ retry_after: 90 }, { status: 429 }));
  const waited = await runPure(Effect.flip(adminDiscord(env, limited.transport, "/x", "POST", {})));

  assert.ok(waited instanceof AdminHttpError);
  assert.equal(waited.status, 429);
  assert.equal(waited.retryAfterMs, 90_000);

  const pinLimit = answering(() => Response.json({ code: 30003 }, { status: 400 }));
  const pinned = await runPure(Effect.flip(adminDiscord(env, pinLimit.transport, "/x", "PUT")));

  assert.ok(pinned instanceof AdminHttpError);
  assert.equal(pinned.discordCode, 30003);

  const gone = answering(() => new Response(null, { status: 404 }));

  assert.equal((await runPure(adminDiscord(env, gone.transport, "/x", "DELETE"))).status, 404);
});

test("adminDiscord turns a global rate limit into AdminHttpError 429", async () => {
  const limit = createDiscordGlobalLimit();
  const transport = withDiscordGlobalLimit(async () => Response.json({ retry_after: 90, global: true }, { status: 429 }), limit);

  await runPure(Effect.flip(adminDiscord(env, transport, "/first", "PUT")));

  const failure = await runPure(Effect.flip(adminDiscord(env, transport, "/second", "PUT")));

  assert.ok(failure instanceof AdminHttpError);
  assert.equal(failure.status, 429);
  assert.ok((failure.retryAfterMs ?? 0) > 0);
});

test("a guard refuses a write before anything is sent and lets a read through", async () => {
  const answer = answering(() => Response.json({ id: "1" }));
  const guarded = guardDiscordFetch(answer.transport, heldLease);

  const refused = await runPure(Effect.flip(adminDiscord(env, guarded, "/x", "POST", {}).pipe(Effect.provideService(Lease, { held: false }))));

  assert.ok(!(refused instanceof AdminHttpError));
  assert.equal(answer.sent.length, 0);
  assert.equal((await runPure(adminDiscord(env, guarded, "/x", "GET").pipe(Effect.provideService(Lease, { held: false })))).status, 200);
  assert.equal(answer.sent.length, 1);
});

test("a guard takes its services from the context of each call", async () => {
  const answer = answering(() => Response.json({ id: "1" }));
  const guarded = guardDiscordFetch(answer.transport, heldLease);

  assert.equal((await runPure(adminDiscord(env, guarded, "/x", "POST", {}).pipe(Effect.provideService(Lease, { held: true })))).status, 200);
  await runPure(Effect.flip(adminDiscord(env, guarded, "/x", "POST", {}).pipe(Effect.provideService(Lease, { held: false }))));
  assert.equal(answer.sent.length, 1);
});
