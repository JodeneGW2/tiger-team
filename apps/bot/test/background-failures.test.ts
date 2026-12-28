import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { DiscordHttpError } from "@tiger/core/discord";
import { botRunState } from "@tiger/core/pi-bot";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { BackgroundJobError, TRANSIENT_ALERT_TICKS, failureCode, isTransientFailure, isTransientFeedFailure, recordTransientTick, recoverCauseVoid, recoverCauseWith, recoverDefectWith, recoverEffectVoid, recoverEffectWith, type StreakStore } from "../src/background-failures.ts";
import { runPure } from "./run-effect.ts";

const decodeBotRunState = Schema.decodeUnknownResult(botRunState, { onExcessProperty: "error" });

test("failure codes keep status and operation without private response or error text", () => {
  assert.equal(failureCode(new DiscordHttpError(403, 50013)), "discord_http_403");
  assert.equal(failureCode(new AdminHttpError(429)), "discord_http_429");
  assert.equal(failureCode(new Error("Patchbot feed request failed: 503")), "feed_http_503");
  assert.equal(failureCode(new Error("Patchbot received invalid data")), "feed_invalid_data");
  assert.equal(failureCode(new DOMException("Private URL", "TimeoutError")), "timeout");
  assert.equal(failureCode(new Error("D1_ERROR: Private SQL and values")), "database:other");
  assert.equal(failureCode(new Error("Private upstream response")), "unknown");
  const poll = decodeBotRunState({ status: "bogus", private: "payload" });
  assert.equal(Result.isFailure(poll), true);

  if (Result.isFailure(poll)) {
    assert.equal(failureCode(poll.failure), "invalid_data");
    const wrappedSchema = new BackgroundJobError("patchbot_save", poll.failure);
    assert.equal(failureCode(wrappedSchema), "patchbot_save:invalid_data");
    assert.doesNotMatch(wrappedSchema.message, /bogus|payload/u);
  }

  const wrapped = new BackgroundJobError("patchbot_save", new Error("D1_ERROR: Private SQL and values"));
  assert.equal(failureCode(wrapped), "patchbot_save:database:other");
  assert.doesNotMatch(wrapped.message, /Private|SQL|values/u);
});

test("database failure codes carry a fixed class and no message text", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["D1_ERROR: database is locked: SQLITE_BUSY", "database:locked"],
    ["D1_ERROR: SQLITE_BUSY: private statement", "database:busy"],
    ["D1_ERROR: UNIQUE constraint failed: members.id: SQLITE_CONSTRAINT", "database:constraint"],
    ["D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.", "database:timeout"],
    ["D1_ERROR: Storage caused object to be reset.", "database:reset"],
    ["D1_ERROR: Network connection lost.", "database:network"],
    ["D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.", "database:network"],
    ["D1_ERROR: D1 DB is overloaded. Too many requests queued.", "database:overloaded"],
    ["D1_ERROR: D1 DB is overloaded. Requests queued for too long.", "database:overloaded"],
    ["D1_ERROR: D1 DB exceeded its CPU time limit and was reset.", "database:limit"],
    ["D1_ERROR: D1 DB's isolate exceeded its memory limit and was reset.", "database:limit"],
    ["D1_ERROR: Your account has exceeded D1's free tier daily row read limit.", "database:limit"],
    ["D1_ERROR: Exceeded maximum DB size.", "database:limit"],
    ["D1_ERROR: D1 DB reset because its code was updated.", "database:reset"],
    ["D1_ERROR: internal error; reference = e_Gz3hrU_75dcd84649544e41996ed247722ed84d", "database:internal"],
    ["D1_ERROR: no such table: members: SQLITE_ERROR", "database:schema"],
    ["D1_ERROR: Private SQL text and values", "database:other"],
  ];

  for (const [message, expected] of cases) {
    const code = failureCode(new Error(message));
    assert.equal(code, expected, message);
    assert.doesNotMatch(code, /members|Private|statement/u);
  }
});

test("transient failures are platform faults only; locks, limits and bot faults are not", () => {
  for (const code of ["database:internal", "database:network", "database:overloaded", "database:reset", "database:timeout", "network", "timeout", "patchbot_save:database:internal"]) {
    assert.equal(isTransientFailure(code), true, code);
  }

  for (const code of ["database:other", "database:locked", "database:busy", "database:constraint", "database:limit", "database:schema", "subrequest_limit", "connection_limit", "invalid_data", "unknown", "discord_http_403", "discord_http_429", "feed_http_403", "patchbot_fetch:timeout", "patchbot_fetch:feed_http_403"]) {
    assert.equal(isTransientFailure(code), false, code);
  }
});

test("feed failures from the source are transient; a gone feed and bad data are not", () => {
  for (const status of [403, 429, 500, 502, 503, 504]) assert.equal(isTransientFeedFailure(`patchbot_fetch:feed_http_${status}`), true, String(status));

  for (const code of ["patchbot_fetch:timeout", "patchbot_fetch:network"]) assert.equal(isTransientFeedFailure(code), true, code);

  for (const code of ["patchbot_fetch:feed_http_404", "patchbot_fetch:feed_http_302", "patchbot_fetch:feed_invalid_xml", "patchbot_fetch:feed_body", "patchbot_fetch:invalid_data", "patchbot_save:database:internal", "timeout"]) {
    assert.equal(isTransientFeedFailure(code), false, code);
  }
});

class MemoryStore implements StreakStore {
  readonly values = new Map<string, string>();
  writes = 0;

  async get(key: string): Promise<{ text(): Promise<string> } | null> {
    const value = this.values.get(key);

    return value === undefined ? null : { async text() { return value; } };
  }

  async put(key: string, value: string): Promise<null> { this.writes++; this.values.set(key, value);

    return null; }
  async delete(key: string): Promise<void> { this.writes++; this.values.delete(key); }
}

const minute = 60_000;

test("the streak counts ticks in a row, resets after a clean tick and writes only on a change", async () => {
  const store = new MemoryStore();

  assert.equal(await recordTransientTick(store, false, 0), 0);
  assert.equal(store.writes, 0, "a healthy tick after a healthy tick writes nothing");
  assert.equal(await recordTransientTick(store, true, 5 * minute), 1);
  assert.equal(await recordTransientTick(store, true, 10 * minute), 2);
  assert.equal(await recordTransientTick(store, true, 15 * minute), TRANSIENT_ALERT_TICKS);
  assert.equal(await recordTransientTick(store, false, 20 * minute), 0);
  assert.equal(store.values.size, 0);
  assert.equal(await recordTransientTick(store, true, 25 * minute), 1, "a new outage starts again");
});

test("a streak older than one hour counts as none", async () => {
  const store = new MemoryStore();

  assert.equal(await recordTransientTick(store, true, 0), 1);
  assert.equal(await recordTransientTick(store, true, 61 * minute), 1);
});

test("the streak is unknown when the store is absent or fails", async () => {
  assert.equal(await recordTransientTick(undefined, true), null);
  const broken: StreakStore = { async get() { throw new Error("Store unavailable"); }, async put() { return null; }, async delete() {} };
  assert.equal(await recordTransientTick(broken, true), null);
  assert.equal(await recordTransientTick(broken, false), null);
});

test("effect recovery helpers log controlled codes, hide raw errors, and preserve interruption", async t => {
  const warnings: string[] = [];
  const errors: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(String(line)); });
  t.mock.method(console, "error", (line: string) => { errors.push(String(line)); });

  const secret = "SECRET_MARKER_HELPER_77";
  await runPure(recoverEffectVoid("test_event", "op_void", Effect.fail(new Error(`boom ${secret}`))));
  assert.deepEqual(JSON.parse(warnings.at(-1) ?? "{}"), { event: "test_event", operation: "op_void", code: "unknown" });

  const fallback = await runPure(recoverEffectWith("test_event", "op_null", () => null, Effect.fail(new DiscordHttpError(503, 0))));
  assert.equal(fallback, null);
  assert.deepEqual(JSON.parse(warnings.at(-1) ?? "{}"), { event: "test_event", operation: "op_null", code: "discord_http_503" });

  const interruptedVoid = await runPure(Effect.exit(recoverCauseVoid("test_event", "op_int_void", Effect.interrupt)));
  assert.equal(Exit.isFailure(interruptedVoid) && Cause.hasInterruptsOnly(interruptedVoid.cause), true);

  const interruptedWith = await runPure(Effect.exit(recoverCauseWith("test_event", "op_int_with", () => null, Effect.interrupt)));
  assert.equal(Exit.isFailure(interruptedWith) && Cause.hasInterruptsOnly(interruptedWith.cause), true);

  const customDefect = new Error(`secret ${secret}`);
  customDefect.name = "SYNTHETIC_PAYLOAD";
  const defectFallback = await runPure(recoverDefectWith("op_defect", () => [], Effect.die(customDefect)));
  assert.deepEqual(defectFallback, []);
  assert.equal(errors.length, 1);
  assert.deepEqual(JSON.parse(errors[0] ?? "{}"), {
    event: "op_defect",
    outcome: "defect",
    name: "Error",
    failure: "unknown",
  });
  assert.equal(warnings.join("\n").includes(secret), false);
  assert.equal(errors.join("\n").includes(secret), false);
  assert.equal(errors.join("\n").includes("SYNTHETIC_PAYLOAD"), false);
});
