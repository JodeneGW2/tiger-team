import { deferred as checkpoint } from "../away-fixture.ts";
import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Scheduler from "effect/Scheduler";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { Quota, WclConfig } from "../../src/warcraftlogs-client.ts";
import { aroundDiscordFetch, createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { guardDiscordFetch } from "../../src/discord-guard.ts";
import { EntryScope } from "../../src/entry-scope.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { LogBudgetStore } from "../../src/stores/log-budget-store.ts";
import { WclTokenStore, type StoredWclToken } from "../../src/stores/wcl-token-store.ts";
import { WclError, WclPoints, wclApi, wclHttp, type NamedQuery, type Reply, type WclApi, type WclHttp } from "../../src/warcraftlogs-service.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { CODE, FakeWcl, NOW } from "../warcraftlogs-fixture.ts";

const config: WclConfig = { clientId: "client-id-fixture", clientSecret: "client-secret-fixture", guildId: 835194 };

const now = (): number => Date.parse(NOW);

const reportCode: NamedQuery<{ readonly reportData: { readonly report: { readonly code: string } | null } }, string> = {
  name: "ReportFights",
  text: "query ReportFights($code: String!) { reportData { report(code: $code) { code } } }",
  schema: Schema.Struct({ reportData: Schema.Struct({ report: Schema.NullOr(Schema.Struct({ code: Schema.String })) }) }),
  pick: raw => raw.reportData.report?.code ?? null,
};

function memoryTokenStore(saved?: StoredWclToken[]): Layer.Layer<WclTokenStore> {
  let current: StoredWclToken | null = null;

  return Layer.succeed(WclTokenStore, WclTokenStore.of({
    readValid: nowMs => Effect.sync(() => current !== null && current.expiresAt > nowMs ? current : null),
    save: (token, expiresAt) => Effect.sync(() => {
      if (current === null || expiresAt >= current.expiresAt) {
        current = { token, expiresAt };
        saved?.push(current);
      }
    }),
    clearIfMatches: token => Effect.sync(() => {
      if (current?.token === token) current = null;
    }),
  }));
}

function api<R = never>(http: WclHttp<R>, points: WclPoints["Service"] = WclPoints.none, tokens: Layer.Layer<WclTokenStore> = memoryTokenStore()): Effect.Effect<WclApi<R>, never, Scope.Scope> {
  return Effect.gen(function*() {
    const services = yield* Layer.build(Layer.mergeAll(tokens, EntryScope.layer, LogBudgetStore.layer(openMigratedDatabase().d1)));
    const inner = wclApi(config, now, http, points);

    return {
      read: (query, variables, priority) => Effect.provideContext(inner.read(query, variables, priority), services),
      query: (text, variables, priority) => Effect.provideContext(inner.query(text, variables, priority), services),
    };
  });
}

it.live("an interrupt aborts the query in flight, before the reply and while its body is read", () =>
  Effect.gen(function* () {
    const fake = new FakeWcl();
    const headers = checkpoint();
    let fetchSignal: AbortSignal | undefined;

    const hangs: typeof fetch = (input, init) => {
      if (String(input).endsWith("/oauth/token")) return fake.fetch(input, init);
      fetchSignal = init?.signal ?? undefined;
      headers.resolve();

      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };

    const hangingApi = yield* api(wclHttp(hangs, 60_000));
    const waiting = yield* Effect.forkChild(hangingApi.read(reportCode, { code: CODE }, "essential"));
    yield* Effect.promise(() => headers.promise);
    yield* Fiber.interrupt(waiting);

    assert.equal(fetchSignal?.aborted, true, "the request is aborted");
    assert.equal(Exit.hasInterrupts(yield* Fiber.await(waiting)), true);

    const body = checkpoint();
    const stream = { cancelled: false };

    const slowBody: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/oauth/token")) return fake.fetch(input, init);

      return new Response(new ReadableStream<Uint8Array>({ pull: () => body.resolve(), cancel: () => { stream.cancelled = true; } }), { status: 200 });
    };

    const slowApi = yield* api(wclHttp(slowBody, 60_000));
    const reading = yield* Effect.forkChild(slowApi.read(reportCode, { code: CODE }, "essential"));
    yield* Effect.promise(() => body.promise);
    yield* Fiber.interrupt(reading);

    assert.equal(stream.cancelled, true, "the body is let go");
  }));

it.live("a call that stops does not stop the token request that another call shares", () =>
  Effect.gen(function* () {
    const fake = new FakeWcl().on("ReportFights", () => ({ reportData: { report: { code: CODE } } }));
    const asked = checkpoint();
    const gate = checkpoint();

    const slowToken: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        asked.resolve();
        await gate.promise;
      }

      return fake.fetch(input, init);
    };

    const wcl = yield* api(wclHttp(slowToken, 60_000));
    const first = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));
    yield* Effect.promise(() => asked.promise);
    const second = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));
    yield* Fiber.interrupt(first);
    gate.resolve();

    assert.deepEqual(yield* Fiber.join(second), { value: CODE, partial: false });
    assert.equal(fake.tokenCalls, 1);
    assert.equal(fake.count("ReportFights"), 1, "only the call that went on sent its query");
  }));

it.live("a call that stops at any step while it starts the token request never leaves the next call waiting", () =>
  Effect.gen(function* () {
    for (let turns = 0; turns < 60; turns += 1) {
      const fake = new FakeWcl().on("ReportFights", () => ({ reportData: { report: { code: CODE } } }));
      const wcl = yield* api(wclHttp(fake.fetch, 60_000));
      const stopped = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)));

      for (let turn = 0; turn < turns; turn += 1) yield* Effect.promise(() => new Promise(resolve => setImmediate(resolve)));
      yield* Fiber.interrupt(stopped);
      const next = wcl.read(reportCode, { code: CODE }, "essential").pipe(Effect.timeoutOrElse({ duration: 2_000, orElse: () => Effect.die(new Error(`the next call waits after an interrupt at turn ${turns}`)) }));

      assert.deepEqual(yield* next, { value: CODE, partial: false });
    }
  }), 30_000);

it.live("an older token request cannot overwrite a newer stored token, and a 401 clears only a matching token", () =>
  Effect.gen(function* () {
    const saved: StoredWclToken[] = [];
    const tokens = memoryTokenStore(saved);

    const asked = checkpoint();
    const gate = checkpoint();
    let tokenCalls = 0;

    const http: WclHttp = {
      post: url => {
        if (url.endsWith("/oauth/token")) {
          tokenCalls += 1;

          if (tokenCalls === 1) {
            asked.resolve();

            return Effect.promise(() => gate.promise).pipe(Effect.as({ status: 200, text: JSON.stringify({ access_token: "token-older", expires_in: 600 }), retryAfter: null }));
          }

          return Effect.succeed({ status: 200, text: JSON.stringify({ access_token: "token-newer", expires_in: 3_600 }), retryAfter: null });
        }

        return Effect.succeed({ status: 200, text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }), retryAfter: null });
      },
    };

    const first = yield* api(http, WclPoints.none, tokens);
    const second = yield* api(http, WclPoints.none, tokens);
    const older = yield* Effect.forkChild(first.read(reportCode, { code: CODE }, "essential"));
    yield* Effect.promise(() => asked.promise);
    assert.deepEqual(yield* second.read(reportCode, { code: CODE }, "essential"), { value: CODE, partial: false });
    gate.resolve();
    assert.deepEqual(yield* Fiber.join(older), { value: CODE, partial: false });
    assert.equal(tokenCalls, 2);
    assert.deepEqual(saved.map(item => item.token), ["token-newer"]);

    const third = yield* api(http, WclPoints.none, tokens);
    assert.deepEqual(yield* third.read(reportCode, { code: CODE }, "essential"), { value: CODE, partial: false });
    assert.equal(tokenCalls, 2);
  }));

it.live("failures are typed WclError values, and the points service decides and keeps the waits", () =>
  Effect.gen(function* () {
    const posts: string[] = [];
    const defers: number[] = [];
    const records: Quota[] = [];
    let admitWait: number | null = 120;
    let graphql: Reply = { status: 429, text: "slow down", retryAfter: 30 };

    const http: WclHttp = {
      post: url => {
        posts.push(url);

        return Effect.succeed(url.endsWith("/oauth/token") ? { status: 200, text: JSON.stringify({ access_token: "token-1", expires_in: 3_600 }), retryAfter: null } : graphql);
      },
    };

    const points = WclPoints.of({
      admit: () => Effect.succeed(admitWait),
      record: quota => Effect.sync(() => { records.push(quota); }),
      defer: seconds => Effect.sync(() => { defers.push(seconds); }),
    });

    const wcl = yield* api(http, points);

    const deferred = yield* Effect.flip(wcl.read(reportCode, { code: CODE }, "optional"));

    assert.ok(deferred instanceof WclError);
    assert.ok(Predicate.isTagged(deferred, "WclError"));
    assert.deepEqual(
      { reason: deferred.reason, retryAfterSeconds: deferred.retryAfterSeconds },
      { reason: "deferred", retryAfterSeconds: 120 },
    );
    assert.deepEqual(posts, [], "a deferred read sends nothing");

    admitWait = null;
    const limited = yield* Effect.flip(wcl.read(reportCode, { code: CODE }, "essential"));

    assert.ok(limited instanceof WclError);
    assert.deepEqual({ reason: limited.reason, retryAfterSeconds: limited.retryAfterSeconds }, { reason: "rate_limited", retryAfterSeconds: 30 });
    assert.deepEqual(defers, [30], "the wait of the provider goes to the points");

    graphql = { status: 200, text: JSON.stringify({ data: { reportData: { report: { code: CODE } }, rateLimitData: { limitPerHour: 1_000, pointsSpentThisHour: 40, pointsResetIn: 900 } } }), retryAfter: null };

    assert.deepEqual(yield* wcl.read(reportCode, { code: CODE }, "essential"), { value: CODE, partial: false });
    assert.deepEqual(records, [{ limitPerHour: 1_000, pointsSpentThisHour: 40, pointsResetIn: 900 }]);
  }));

it.live("WclHttp refuses any URL outside the official OAuth token and GraphQL endpoints", () =>
  Effect.gen(function* () {
    const seen: string[] = [];

    const transport: typeof fetch = async input => {
      seen.push(String(input));

      return new Response("unexpected", { status: 200 });
    };

    const http = wclHttp(transport, 5_000);

    for (const url of [
      "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678",
      "https://www.warcraftlogs.com/reports/AbCdEfGh12345678",
      "https://www.warcraftlogs.com/api/v1/reports",
      "https://evil.example.test/api/v2/client",
    ]) {
      const failure = yield* Effect.flip(http.post(url, {}, "{}"));

      assert.ok(failure instanceof WclError, url);
      assert.equal(failure.reason, "invalid_response", url);
    }

    assert.deepEqual(seen, []);
  }));

it.live("WclHttp posts through the guard of the run transport and sends nothing when the guard refuses", () =>
  Effect.gen(function* () {
    const sent: string[] = [];

    const plain = withDiscordGlobalLimit(async input => {
      sent.push(String(input));

      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }, createDiscordGlobalLimit());

    const checks: string[] = [];
    let held = true;

    const guarded = guardDiscordFetch(plain, method => {
      checks.push(method);

      return held ? Effect.void : Effect.fail(new D1Failed({ operation: "wcl.guard", cause: new Error("The lease of the run was taken.") }));
    });

    const http = wclHttp(guarded, 5_000);
    const url = "https://www.warcraftlogs.com/api/v2/client";

    assert.equal((yield* http.post(url, {}, "{}")).status, 200);
    assert.deepEqual(checks, ["POST"]);
    held = false;

    const refused = yield* Effect.flip(http.post(url, {}, "{}"));

    assert.ok(refused instanceof WclError);
    assert.equal(refused.reason, "temporary_failure");
    assert.deepEqual(checks, ["POST", "POST"]);
    assert.equal(sent.length, 1, "a run that lost its lease sends nothing to Warcraft Logs");
  }));

it.live("a failed token store is a typed temporary failure at each step, never a defect", () =>
  Effect.gen(function* () {
    const down = (): Effect.Effect<never, D1Failed> => Effect.fail(new D1Failed({ operation: "wcl-token.test", cause: new Error("store down") }));
    const fake = new FakeWcl();
    const http = wclHttp(fake.fetch, 5_000);
    const stored: StoredWclToken = { token: "stale", expiresAt: now() + 3_600_000 };
    const readFails = WclTokenStore.of({ readValid: down, save: () => Effect.void, clearIfMatches: () => Effect.void });
    const saveFails = WclTokenStore.of({ readValid: () => Effect.succeed(null), save: down, clearIfMatches: () => Effect.void });
    const clearFails = WclTokenStore.of({ readValid: () => Effect.succeed(stored), save: () => Effect.void, clearIfMatches: down });
    const unauthorized: WclHttp = { post: () => Effect.succeed({ status: 401, text: "", retryAfter: null }) };

    for (const [name, tokens, layer] of [["read", readFails, http], ["save", saveFails, http], ["clear", clearFails, unauthorized]] as const) {
      const wcl = yield* api(layer, WclPoints.none, Layer.succeed(WclTokenStore, tokens));
      const failure = yield* Effect.flip(wcl.read(reportCode, { code: CODE }, "essential"));

      assert.ok(failure instanceof WclError, name);
      assert.equal(failure.reason, "temporary_failure", name);
    }
  }));

it.live("a run that lost its lease stops the Warcraft Logs call with the typed lease stop and starts no token request or retry", () =>
  Effect.gen(function* () {
    const sent: string[] = [];
    const checks: string[] = [];

    const plain = withDiscordGlobalLimit(async input => {
      sent.push(String(input));

      return new Response("{}", { status: 200 });
    }, createDiscordGlobalLimit());

    const guarded = guardDiscordFetch(plain, method => {
      checks.push(method);

      return Effect.fail(new D1Failed({ operation: "wcl.guard", cause: new LeaseLost("The lease of the run was taken.") }));
    });

    const wcl = yield* api(wclHttp(guarded, 5_000));
    const exit = yield* Effect.exit(wcl.read(reportCode, { code: CODE }, "essential"));

    assert.ok(Exit.isFailure(exit));
    assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), "the lease loss is a typed failure, not a defect");
    assert.ok(Cause.squash(exit.cause) instanceof LeaseLost, "the failure is the lease stop");
    assert.deepEqual(checks, ["POST"], "one check, no retry");
    assert.deepEqual(sent, [], "nothing reaches Warcraft Logs, not even the token request");
  }));

class Entry extends Context.Service<Entry, { readonly open: boolean }>()("test/Entry") {}

it.live("a Warcraft Logs call after its entry closed asks the guard of the new context and sends nothing", () =>
  Effect.gen(function* () {
    const sent: string[] = [];

    const plain = withDiscordGlobalLimit(async input => {
      sent.push(String(input));

      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }, createDiscordGlobalLimit());

    const guarded = aroundDiscordFetch(plain, (call, send) => Effect.flatMap(Entry, entry =>
      entry.open ? send(call) : Effect.fail(new LeaseLost("The entry is closed."))));

    const http = wclHttp(guarded, 5_000);
    const url = "https://www.warcraftlogs.com/api/v2/client";

    assert.equal((yield* Effect.provideService(http.post(url, {}, "{}"), Entry, { open: true })).status, 200);
    const refused = yield* Effect.flip(Effect.provideService(http.post(url, {}, "{}"), Entry, { open: false }));

    assert.ok(refused instanceof LeaseLost, "a closed entry stops the call with the lease stop");
    assert.equal(sent.length, 1, "the closed entry sends nothing");
  }));

it.live("OAuth token endpoint rejects HTTP 206 partial content as invalid_response", () =>
  Effect.gen(function* () {
    const http: WclHttp = {
      post: url => {
        if (url.endsWith("/oauth/token")) {
          return Effect.succeed({
            status: 206,
            text: JSON.stringify({ access_token: "partial-token", expires_in: 3_600 }),
            retryAfter: null,
          });
        }

        return Effect.die(new Error("GraphQL endpoint must not be called"));
      },
    };

    const wcl = yield* api(http);
    const failure = yield* Effect.flip(wcl.read(reportCode, { code: CODE }, "essential"));

    assert.ok(failure instanceof WclError);
    assert.equal(failure.reason, "invalid_response");
  }));

it.live("GraphQL named and raw queries reject HTTP 206 partial content before decoding data", () =>
  Effect.gen(function* () {
    let picked = false;

    const checkedQuery: NamedQuery<{ readonly reportData: { readonly report: { readonly code: string } | null } }, string> = {
      ...reportCode,
      pick: raw => {
        picked = true;

        return reportCode.pick(raw);
      },
    };

    const http: WclHttp = {
      post: url => {
        if (url.endsWith("/oauth/token")) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({ access_token: "token-ok", expires_in: 3_600 }),
            retryAfter: null,
          });
        }

        return Effect.succeed({
          status: 206,
          text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }),
          retryAfter: null,
        });
      },
    };

    const wcl = yield* api(http);
    const namedFailure = yield* Effect.flip(wcl.read(checkedQuery, { code: CODE }, "essential"));
    const rawFailure = yield* Effect.flip(wcl.query("query { reportData { report(code: \"x\") { code } } }", {}, "essential"));

    assert.ok(namedFailure instanceof WclError);
    assert.equal(namedFailure.reason, "invalid_response");
    assert.equal(picked, false);
    assert.ok(rawFailure instanceof WclError);
    assert.equal(rawFailure.reason, "invalid_response");
  }));

it.effect("one shared 100ms monotonic deadline bounds token renewal and 401 retry together", () =>
  Effect.gen(function* () {
    let tokenCalls = 0;
    let graphqlCalls = 0;

    const http: WclHttp = {
      timeoutMs: 100,
      post: url => {
        if (url.endsWith("/oauth/token")) {
          tokenCalls += 1;

          return Effect.sleep("40 millis").pipe(
            Effect.as({
              status: 200,
              text: JSON.stringify({ access_token: `token-${tokenCalls}`, expires_in: 3_600 }),
              retryAfter: null,
            }),
          );
        }

        graphqlCalls += 1;

        if (graphqlCalls === 1) {
          return Effect.sleep("35 millis").pipe(Effect.as({ status: 401, text: "", retryAfter: null }));
        }

        return Effect.sleep("35 millis").pipe(
          Effect.as({
            status: 200,
            text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }),
            retryAfter: null,
          }),
        );
      },
    };

    const wcl = yield* api(http);
    const fiber = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));

    yield* TestClock.adjust("40 millis");
    yield* TestClock.adjust("35 millis");
    yield* TestClock.adjust("25 millis");

    const exit = yield* Fiber.await(fiber);
    assert.ok(Exit.isFailure(exit));
    const error = Cause.squash(exit.cause);
    assert.ok(error instanceof WclError);
    assert.equal(error.reason, "temporary_failure");
    assert.equal(error.retryAfterSeconds, null);
    assert.equal(graphqlCalls, 1);
  }));

it.effect("an expired monotonic budget during a stalled store clear after 401 fails at the deadline without a second GraphQL POST", () =>
  Effect.gen(function* () {
    let graphqlCalls = 0;

    const http: WclHttp = {
      timeoutMs: 100,
      post: url => {
        if (url.endsWith("/oauth/token")) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({ access_token: "token-fast", expires_in: 3_600 }),
            retryAfter: null,
          });
        }

        graphqlCalls += 1;

        return Effect.sleep("90 millis").pipe(Effect.as({ status: 401, text: "", retryAfter: null }));
      },
    };

    const stalledClear = Layer.succeed(WclTokenStore, WclTokenStore.of({
      readValid: () => Effect.succeed({ token: "cached-token", expiresAt: now() + 3_600_000 }),
      save: () => Effect.void,
      clearIfMatches: () => Effect.never,
    }));

    const wcl = yield* api(http, WclPoints.none, stalledClear);
    const fiber = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));

    yield* TestClock.adjust("90 millis");
    yield* TestClock.adjust("10 millis");

    const exit = yield* Fiber.await(fiber);
    assert.ok(Exit.isFailure(exit));
    const error = Cause.squash(exit.cause);
    assert.ok(error instanceof WclError);
    assert.equal(error.reason, "temporary_failure");
    assert.equal(error.retryAfterSeconds, null);
    assert.equal(graphqlCalls, 1);
  }));

it.effect("a stalled points admit wait fails at the monotonic deadline before sending GraphQL", () =>
  Effect.gen(function* () {
    let graphqlCalls = 0;

    const http: WclHttp = {
      timeoutMs: 100,
      post: () => {
        graphqlCalls += 1;

        return Effect.succeed({ status: 200, text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }), retryAfter: null });
      },
    };

    const stalledPoints = WclPoints.of({
      admit: () => Effect.never,
      record: () => Effect.void,
      defer: () => Effect.void,
    });

    const wcl = yield* api(http, stalledPoints);
    const fiber = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));

    yield* TestClock.adjust("100 millis");

    const exit = yield* Fiber.await(fiber);
    assert.ok(Exit.isFailure(exit));
    const error = Cause.squash(exit.cause);
    assert.ok(error instanceof WclError);
    assert.equal(error.reason, "temporary_failure");
    assert.equal(error.retryAfterSeconds, null);
    assert.equal(graphqlCalls, 0);
  }));

it.effect("synchronous decode exceeding the monotonic deadline fails with temporary_failure", () =>
  Effect.gen(function* () {
    let monotonicNanos = 1_000_000_000n;
    const baseClock = yield* Clock.Clock;

    const controlledClock: Clock.Clock = {
      ...baseClock,
      monotonicTimeNanosUnsafe: () => monotonicNanos,
      monotonicTimeNanos: Effect.sync(() => monotonicNanos),
    };

    const slowPickQuery: NamedQuery<{ readonly reportData: { readonly report: { readonly code: string } | null } }, string> = {
      ...reportCode,
      pick: raw => {
        monotonicNanos += 150_000_000n;

        return reportCode.pick(raw);
      },
    };

    const http: WclHttp = {
      timeoutMs: 100,
      post: url => {
        if (url.endsWith("/oauth/token")) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({ access_token: "token-ok", expires_in: 3_600 }),
            retryAfter: null,
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }),
          retryAfter: null,
        });
      },
    };

    const wcl = yield* api(http);

    const failure = yield* Effect.flip(
      wcl.read(slowPickQuery, { code: CODE }, "essential").pipe(
        Effect.provideService(Clock.Clock, controlledClock),
      ),
    );

    assert.ok(failure instanceof WclError);
    assert.equal(failure.reason, "temporary_failure");
    assert.equal(failure.retryAfterSeconds, null);
  }));

it.effect("a timed-out waiter on a shared token flight leaves a second waiter active and succeeds once the token arrives", () =>
  Effect.gen(function* () {
    let tokenCalls = 0;

    const http: WclHttp = {
      timeoutMs: 100,
      post: url => {
        if (url.endsWith("/oauth/token")) {
          tokenCalls += 1;

          return Effect.sleep("120 millis").pipe(
            Effect.as({
              status: 200,
              text: JSON.stringify({ access_token: "shared-token", expires_in: 3_600 }),
              retryAfter: null,
            }),
          );
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({ data: { reportData: { report: { code: CODE } } } }),
          retryAfter: null,
        });
      },
    };

    const wcl = yield* api(http);
    const first = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));
    yield* TestClock.adjust("50 millis");
    const second = yield* Effect.forkChild(wcl.read(reportCode, { code: CODE }, "essential"));
    yield* TestClock.adjust("50 millis");

    const firstExit = yield* Fiber.await(first);
    assert.ok(Exit.isFailure(firstExit));
    const firstError = Cause.squash(firstExit.cause);
    assert.ok(firstError instanceof WclError);
    assert.equal(firstError.reason, "temporary_failure");

    yield* TestClock.adjust("20 millis");
    const secondResult = yield* Fiber.join(second);
    assert.deepEqual(secondResult, { value: CODE, partial: false });
    assert.equal(tokenCalls, 1);
  }));
