import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { createDiscordGlobalLimit, DiscordHttpError, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { parseAwayText } from "../src/away-parser.ts";
import { runBountyBoard } from "../src/bounty-board.ts";
import { deferCommandReply } from "../src/command-context.ts";
import { runHealthCheck } from "../src/health-check.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { quietStack } from "./quiet-stack.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-10-01T12:00:00.000Z";

function assertNoForeignLeak(calls: readonly (readonly unknown[])[], markers: readonly string[], forbiddenObjects: readonly unknown[]): void {
  for (const args of calls) {
    const seen = new WeakSet<object>();
    const queue: unknown[] = [...args];

    while (queue.length > 0) {
      const value = queue.pop();

      for (const forbidden of forbiddenObjects) {
        assert.notEqual(value, forbidden, "raw error object must not be emitted");
      }

      if (Predicate.isString(value)) {
        for (const marker of markers) {
          assert.ok(!value.includes(marker), `captured output leaked foreign marker: ${marker}`);
        }

        assert.ok(!value.includes("at "), "captured output leaked stack trace");

        continue;
      }

      if (!Predicate.isObject(value) || seen.has(value)) {
        continue;
      }

      seen.add(value);

      if (value instanceof Error) {
        queue.push(value.message, value.stack, value.cause);
      }

      if (Array.isArray(value)) {
        for (const item of value) {
          queue.push(item);
        }

        continue;
      }

      for (const entry of Object.values(value)) {
        queue.push(entry);
      }
    }
  }
}

test("runHealthCheck classifies foreign errors, cyclic causes, thrown strings, and DiscordHttpError without leaking markers", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const errors: (readonly unknown[])[] = [];
  const warnings: (readonly unknown[])[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const innerMarker = "SENTINEL_HEALTH_INNER_9182";
  const outerMarker = "SENTINEL_HEALTH_OUTER_9182";
  const nestedError = new Error(outerMarker, { cause: new Error(innerMarker) });

  await run({ DB: { ...d1, prepare(): never { throw nestedError; } } }, runHealthCheck(NOW));
  assert.equal(errors.length, 4);
  assert.equal(warnings.length, 1);
  assertNoForeignLeak([...errors, ...warnings], [innerMarker, outerMarker], [nestedError, nestedError.cause]);
  assert.equal(JSON.parse(String(errors[0]?.[1])).error, "unknown");

  errors.length = 0;
  warnings.length = 0;

  const stringMarker = "SENTINEL_HEALTH_STRING_7321";

  await run({ DB: { ...d1, prepare(): never { throw stringMarker; } } }, runHealthCheck(NOW));
  assert.equal(errors.length, 4);
  assert.equal(warnings.length, 1);
  assertNoForeignLeak([...errors, ...warnings], [stringMarker], []);
  assert.equal(JSON.parse(String(errors[0]?.[1])).error, "unknown");

  errors.length = 0;
  warnings.length = 0;

  const cyclicMarker = "SENTINEL_HEALTH_CYCLIC_4409";
  const cyclic = new Error(cyclicMarker);
  cyclic.cause = cyclic;

  await run({ DB: { ...d1, prepare(): never { throw cyclic; } } }, runHealthCheck(NOW));
  assert.equal(errors.length, 4);
  assert.equal(warnings.length, 1);
  assertNoForeignLeak([...errors, ...warnings], [cyclicMarker], [cyclic]);
  assert.equal(JSON.parse(String(errors[0]?.[1])).error, "unknown");

  errors.length = 0;
  warnings.length = 0;

  const discordMarker = "SENTINEL_HEALTH_DISCORD_5512";
  const discordErr = new Error(discordMarker, { cause: new DiscordHttpError(429, 50013) });

  await run({ DB: { ...d1, prepare(): never { throw discordErr; } } }, runHealthCheck(NOW));
  assert.equal(errors.length, 4);
  assert.equal(warnings.length, 1);
  assertNoForeignLeak([...errors, ...warnings], [discordMarker], [discordErr, discordErr.cause]);
  assert.equal(JSON.parse(String(errors[0]?.[1])).error, "discord_http_429");
});

test("runBountyBoard classifies step failures without leaking foreign error text", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const warnings: (readonly unknown[])[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const innerMarker = "SENTINEL_BOUNTY_INNER_3301";
  const outerMarker = "SENTINEL_BOUNTY_OUTER_3301";
  const injected = new Error(outerMarker, { cause: new Error(innerMarker) });

  await run(
    { DB: { ...d1, prepare(): never { throw injected; } } },
    runBountyBoard({ JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "token", FORM_SECRET: "secret" }, NOW, withDiscordGlobalLimit(async () => new Response("{}"), createDiscordGlobalLimit())),
  );

  assert.ok(warnings.length >= 1);
  assertNoForeignLeak(warnings, [innerMarker, outerMarker], [injected, injected.cause]);
  const parsed = JSON.parse(String(warnings[0]?.[0]));
  assert.equal(parsed.event, "bounty_board");
  assert.equal(parsed.outcome, "step_failed");
  assert.equal(parsed.error, "unknown");
});

test("StrategyStore.listLive emits invalid_strategy for StrategyStoreError and classifies other errors", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const warnings: (readonly unknown[])[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const marker = "SENTINEL_STRATEGY_RAW_8841";
  database.prepare(`
    INSERT INTO boss_strategies (boss, boss_key, night, status, content, thread_id, drafted_by, created_at)
    VALUES ('Ragnaros', 'ragnaros', 'wednesday', 'live', ?, '820000000000000001', 'gm', ?)
  `).run(JSON.stringify({ summary: marker }), NOW);

  database.prepare(`
    INSERT INTO boss_strategies (boss, boss_key, night, status, content, thread_id, drafted_by, created_at)
    VALUES ('Onyxia', 'onyxia', 'wednesday', 'live', ?, '820000000000000002', 'gm', ?)
  `).run(`{not-json-${marker}`, NOW);

  const live = await run(d1, Effect.flatMap(StrategyStore, store => store.listLive()));

  assert.deepEqual(live, []);
  assert.equal(warnings.length, 2);
  assertNoForeignLeak(warnings, [marker], []);

  const codes = warnings.map(args => JSON.parse(String(args[0])).error).toSorted();
  assert.deepEqual(codes, ["invalid_strategy", "unknown"]);
});

test("deferCommandReply classifies caught failures without leaking foreign text and sends fixed Discord reply", async t => {
  const errors: (readonly unknown[])[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

  const pending: Promise<void>[] = [];
  const sentBodies: string[] = [];

  const innerMarker = "SENTINEL_REPLY_INNER_6620";
  const outerMarker = "SENTINEL_REPLY_OUTER_6620";
  const injected = new Error(outerMarker, { cause: new Error(innerMarker) });

  const transport = withDiscordGlobalLimit(async (_input, init) => {
    sentBodies.push(String(init?.body ?? ""));

    return Response.json({ id: "1" });
  }, createDiscordGlobalLimit());

  const stack = quietStack();
  t.after(() => { stack.close(); });

  deferCommandReply(
    { token: "tok" },
    {
      env: stack.env,
      context: { waitUntil: task => { pending.push(task); } },
      transport,
      now: NOW,
    },
    async () => { throw injected; },
  );

  await Promise.all(pending);

  assert.equal(errors.length, 1);
  assertNoForeignLeak(errors, [innerMarker, outerMarker], [injected, injected.cause]);
  assert.equal(JSON.parse(String(errors[0]?.[0])).error, "unknown");
  assert.equal(sentBodies.length, 1);
  const body = sentBodies[0] ?? "";
  assert.ok(!body.includes(outerMarker));
  assert.ok(!body.includes(innerMarker));
  assert.ok(body.includes("That didn't go through."));
});

test("parseAwayText classifies AI failure without leaking foreign error text", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const errors: (readonly unknown[])[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });

  const innerMarker = "SENTINEL_AWAY_INNER_5501";
  const outerMarker = "SENTINEL_AWAY_OUTER_5501";
  const injected = new Error(outerMarker, { cause: new Error(innerMarker) });

  const result = await run(
    d1,
    parseAwayText(
      {
        AI: { async run(): Promise<object> { throw injected; } },
        AI_GATEWAY_NAME: "gw",
        AI_REVIEW_MODEL: "model",
      },
      { text: "away next week", actorId: "100000000000000001", requestId: "req-1", memberTimeZone: "America/Chicago", now: NOW },
    ),
  );

  assert.deepEqual(result, { ok: false, note: "The assistant didn't answer. Enter the dates yourself." });
  assert.equal(errors.length, 1);
  assertNoForeignLeak(errors, [innerMarker, outerMarker], [injected, injected.cause]);
  assert.equal(JSON.parse(String(errors[0]?.[0])).error, "unknown");
});
