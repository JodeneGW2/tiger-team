import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { deferred } from "./away-fixture.ts";
import { failingD1 } from "./d1-fault-fixture.ts";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runReadCache } from "../src/agent-run-reads.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { runExit } from "./run-effect.ts";

const GUILD = "600000000000000001";

const URL_CHANNELS = `https://discord.com/api/v10/guilds/${GUILD}/channels`;

const write = (status: number) => async () => new Response("{}", { status });

test("a write that succeeded but could not forget the cached reads is a typed failure, not a defect", async () => {
  const forgetError = new Error("synthetic store failure");

  const exit = await runExit(failingD1(() => forgetError), discordFetchWithRetry(
    runReadCache("run", GUILD, withDiscordGlobalLimit(write(200), createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => 0 }),
    URL_CHANNELS,
    { method: "POST" },
    { retryRateLimits: false },
  ));

  assert.ok(Exit.isFailure(exit));
  assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), "the invalidation failure stays in the failure channel");
  const error = Cause.squash(exit.cause);
  assert.ok(error instanceof D1Failed);
  assert.equal(error.operation, "agent-run-quota.forgetRunReads");
  assert.equal(error.cause, forgetError);
});

test("a write that failed keeps its own failure when the cached reads cannot be forgotten", async () => {
  const exit = await runExit(failingD1(() => new Error("synthetic store failure")), discordFetchWithRetry(
    runReadCache("run", GUILD, withDiscordGlobalLimit(async () => { throw new Error("send failed"); }, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => 0 }),
    URL_CHANNELS,
    { method: "POST" },
    { retryRateLimits: false },
  ));

  assert.ok(Exit.isFailure(exit));
  assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause));
  assert.ok(!(Cause.squash(exit.cause) instanceof D1Failed), "the original send failure is returned");
});

test("a failing cached GET propagates a typed failure to the leader and concurrent waiters", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const started = deferred();
  const release = deferred();
  const sendError = new Error("discord read failed");
  let calls = 0;

  const transport = runReadCache(
    "run-get",
    GUILD,
    withDiscordGlobalLimit(async () => {
      calls += 1;
      started.resolve();
      await release.promise;
      throw sendError;
    }, createDiscordGlobalLimit()),
    { maxAgeMs: 30_000, now: () => 0 },
  );

  const read = () => discordFetchWithRetry(transport, URL_CHANNELS, { method: "GET" }, { retryRateLimits: false });
  const first = runExit(d1, read());
  await started.promise;
  const second = runExit(d1, read());
  release.resolve();

  const exits = await Promise.all([first, second]);

  assert.equal(calls, 1, "concurrent waiters share one in-flight transport call");

  for (const exit of exits) {
    assert.ok(Exit.isFailure(exit));
    assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause));
    assert.equal(Cause.squash(exit.cause), sendError);
  }

  const readCacheError = new Error("synthetic read cache failure");

  const storeExit = await runExit(
    failingD1(() => readCacheError),
    discordFetchWithRetry(
      runReadCache("run-store", GUILD, withDiscordGlobalLimit(write(200), createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => 0 }),
      URL_CHANNELS,
      { method: "GET" },
      { retryRateLimits: false },
    ),
  );

  assert.ok(Exit.isFailure(storeExit));
  assert.ok(Cause.hasFails(storeExit.cause) && !Cause.hasDies(storeExit.cause));
  const storeError = Cause.squash(storeExit.cause);
  assert.ok(storeError instanceof D1Failed);
  assert.equal(storeError.operation, "agent-run-quota.readCachedRunRead");
  assert.equal(storeError.cause, readCacheError);
});
