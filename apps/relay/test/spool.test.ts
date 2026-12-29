import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readRequestHook } from "@tiger/core/request-hooks";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { IngressLease } from "../src/ingress.ts";
import { createSpoolWake, drainSpool, IDLE_DELAY_MS, runSpoolLoop, signedPost, spoolMention, waitForRelay } from "../src/main.ts";

const HOOK_URL = "https://relay-test.invalid/hooks/discord-mention";

const INGRESS_URL = "https://relay-test.invalid/hooks/discord-gateway";

const SECRET = "synthetic-relay-spool-hook-secret";

const FIXED_NOW_MS = Date.parse("2026-10-01T12:00:00.000Z");

const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();

const FILE_A = "500000000000000001.json";

const FILE_B = "500000000000000002.json";

const FILE_C = "500000000000000003.json";

const snowflake = Schema.String.check(Schema.isPattern(/^\d{17,20}$/u));

const decodeMentionContract = Schema.decodeUnknownOption(Schema.Struct({
  id: snowflake,
  guild_id: Schema.optional(snowflake),
  channel_id: snowflake,
  author: Schema.Struct({ id: snowflake, username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)) }),
  content: Schema.String.check(Schema.isMaxLength(4_000)),
  mentions: Schema.Array(Schema.Struct({ id: snowflake })).check(Schema.isMaxLength(100)),
}));

function makeState(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-spool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
}

async function writeSpool(state: string, name: string, body: string): Promise<void> {
  await writeFile(join(state, name), body, { mode: 0o600 });
}

function validMention(id: string, content: string): string {
  return JSON.stringify({
    id,
    guild_id: "200000000000000001",
    channel_id: "300000000000000001",
    author: { id: "400000000000000001", username: "SyntheticMember" },
    content,
    mentions: [{ id: "100000000000000001" }],
  });
}

function mockHooks(t: TestContext): void {
  t.mock.method(Date, "now", () => FIXED_NOW_MS);
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    const raw = await readRequestHook(request, SECRET, FIXED_NOW_ISO);

    if (raw === null) return new Response("Unauthorized", { status: 401 });

    if (request.url === INGRESS_URL) return Response.json({ accepted: true }, { status: 202 });
    assert.equal(request.url, HOOK_URL);
    const parsed = decodeMentionContract(await new Response(raw).json().catch(() => null));

    if (Option.isNone(parsed)) return new Response("Bad request", { status: 400 });

    return Response.json({ accepted: true });
  });
}

function recordHook(posted: string[]) {
  return (body: string, signal: AbortSignal) => {
    posted.push(body);

    return signedPost(SECRET, HOOK_URL, body, signal);
  };
}

test("fallback hook 400 moves only the refused file to rejected without leaking contents and delivers the later file", async t => {
  mockHooks(t);
  const state = makeState(t);
  const sentinel = "private-raid-note-sentinel-991";
  const badBody = JSON.stringify({ id: "500000000000000001", author: { id: "400000000000000001", username: "HiddenUser" }, content: sentinel });
  const goodBody = validMention("500000000000000002", "later valid mention");
  await writeSpool(state, FILE_A, badBody);
  await writeSpool(state, FILE_B, goodBody);
  await writeFile(join(state, `${FILE_C}.tmp`), "partial", { mode: 0o600 });

  const posted: string[] = [];
  const warnings: string[] = [];
  const sleeps: number[] = [];

  const failures = await drainSpool({
    state,
    signal: new AbortController().signal,
    postHook: recordHook(posted),
    warn: line => { warnings.push(line); },
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(failures, 0);
  assert.deepEqual(posted, [badBody, goodBody]);
  assert.deepEqual(sleeps, []);
  assert.deepEqual((await readdir(state)).sort(), [`${FILE_C}.tmp`, "rejected"]);
  assert.deepEqual(await readdir(join(state, "rejected")), [FILE_A]);
  assert.equal(statSync(join(state, "rejected")).mode & 0o077, 0);
  assert.equal(await readFile(join(state, "rejected", FILE_A), "utf8"), badBody);
  assert.equal(statSync(join(state, "rejected", FILE_A)).mode & 0o777, 0o600);
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(warnings[0] ?? ""), { event: "mention_delivery_rejected", file: FILE_A, status: 400 });
  assert.ok(!warnings.join("\n").includes(sentinel));
  assert.ok(!warnings.join("\n").includes("HiddenUser"));
  assert.ok(!warnings.join("\n").includes(SECRET));
});

test("restarting drain on the same state directory does not retry rejected files and delivers newer files", async t => {
  mockHooks(t);
  const state = makeState(t);
  const badBody = JSON.stringify({ id: "500000000000000001", content: "x".repeat(4_001) });
  const secondBody = validMention("500000000000000002", "second");
  await writeSpool(state, FILE_A, badBody);
  await writeSpool(state, FILE_B, secondBody);

  const firstRun: string[] = [];

  await drainSpool({
    state,
    signal: new AbortController().signal,
    postHook: recordHook(firstRun),
    warn: () => undefined,
    sleep: async () => undefined,
  });

  assert.deepEqual(firstRun, [badBody, secondBody]);

  const thirdBody = validMention("500000000000000003", "after restart");
  await writeSpool(state, FILE_C, thirdBody);
  const secondRun: string[] = [];

  const failures = await drainSpool({
    state,
    signal: new AbortController().signal,
    postHook: recordHook(secondRun),
    warn: () => undefined,
    sleep: async () => undefined,
  });

  assert.equal(failures, 0);
  assert.deepEqual(secondRun, [thirdBody]);
  assert.deepEqual(await readdir(state), ["rejected"]);
  assert.deepEqual(await readdir(join(state, "rejected")), [FILE_A]);
  assert.equal(statSync(join(state, "rejected")).mode & 0o077, 0);
  assert.equal(await readFile(join(state, "rejected", FILE_A), "utf8"), badBody);
});

test("with standby ingress enabled, fallback 400 on malformed JSON or failing ingress isolates the first file and continues", async t => {
  mockHooks(t);
  const state = makeState(t);
  const corruptBody = "{not-valid-json";
  const goodBody = validMention("500000000000000002", "via ingress");
  await writeSpool(state, FILE_A, corruptBody);
  await writeSpool(state, FILE_B, goodBody);

  const ingressBodies: string[] = [];
  const hookBodies: string[] = [];

  const lease = new IngressLease({
    now: () => FIXED_NOW_MS,
    lastAck: () => FIXED_NOW_MS,
    post: async body => {
      ingressBodies.push(body);

      return signedPost(SECRET, INGRESS_URL, body, new AbortController().signal);
    },
  });

  const failures = await drainSpool({
    state,
    signal: new AbortController().signal,
    sendIngress: body => lease.send(body),
    postHook: recordHook(hookBodies),
    warn: () => undefined,
    sleep: async () => undefined,
  });

  assert.equal(failures, 0);
  assert.deepEqual(hookBodies, [corruptBody]);
  assert.equal(ingressBodies.length, 1);
  assert.deepEqual(JSON.parse(ingressBodies[0] ?? ""), { type: "event", message: JSON.parse(goodBody) });
  assert.deepEqual(await readdir(state), ["rejected"]);
  assert.equal(await readFile(join(state, "rejected", FILE_A), "utf8"), corruptBody);
});

test("when standby ingress returns 503, schema-invalid fallback 400 is quarantined and later file delivers via fallback", async t => {
  mockHooks(t);
  const state = makeState(t);
  const badBody = JSON.stringify({ id: "500000000000000001" });
  const goodBody = validMention("500000000000000002", "fallback succeeds");
  await writeSpool(state, FILE_A, badBody);
  await writeSpool(state, FILE_B, goodBody);

  const hookBodies: string[] = [];

  const lease = new IngressLease({
    now: () => FIXED_NOW_MS,
    lastAck: () => FIXED_NOW_MS,
    post: async () => new Response(JSON.stringify({ error: "buffer_full" }), { status: 503 }),
  });

  const failures = await drainSpool({
    state,
    signal: new AbortController().signal,
    sendIngress: body => lease.send(body),
    postHook: recordHook(hookBodies),
    warn: () => undefined,
    sleep: async () => undefined,
  });

  assert.equal(failures, 0);
  assert.deepEqual(hookBodies, [badBody, goodBody]);
  assert.deepEqual(await readdir(join(state, "rejected")), [FILE_A]);
});

test("auth, transient, and ambiguous non-400 responses stay queued in order and trigger retry backoff", async t => {
  for (const status of [401, 403, 404, 405, 408, 409, 413, 422, 429, 500, 502, 503, 504]) {
    const state = makeState(t);
    const bodyA = validMention("500000000000000001", `status-${status}-sentinel`);
    const bodyB = validMention("500000000000000002", "waits behind A");
    await writeSpool(state, FILE_A, bodyA);
    await writeSpool(state, FILE_B, bodyB);

    const posted: string[] = [];
    const warnings: string[] = [];
    const sleeps: number[] = [];

    const failures = await drainSpool({
      state,
      signal: new AbortController().signal,
      postHook: async body => {
        posted.push(body);

        return new Response("retry", { status });
      },
      warn: line => { warnings.push(line); },
      sleep: async ms => { sleeps.push(ms); },
    });

    assert.equal(failures, 1, `status ${status}`);
    assert.deepEqual(posted, [bodyA], `status ${status} stops before the second file`);
    assert.deepEqual(sleeps, [2_000], `status ${status}`);
    assert.deepEqual((await readdir(state)).sort(), [FILE_A, FILE_B], `status ${status} keeps both files`);
    assert.deepEqual(warnings, [JSON.stringify({ event: "mention_delivery_retry", failures: 1 })], `status ${status}`);
  }
});

test("real signature and replay-window rejections stay queued and recover once credentials match", async t => {
  mockHooks(t);
  const state = makeState(t);
  const bodyA = validMention("500000000000000001", "needs valid signature");
  const bodyB = validMention("500000000000000002", "second");
  await writeSpool(state, FILE_A, bodyA);
  await writeSpool(state, FILE_B, bodyB);

  const sleeps: number[] = [];

  const drain = (secret: string, failures: number) => drainSpool({
    state,
    signal: new AbortController().signal,
    failures,
    postHook: (body, signal) => signedPost(secret, HOOK_URL, body, signal),
    warn: () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  });

  const afterWrongSecret = await drain("wrong-secret", 0);
  const clock = t.mock.method(Date, "now", () => FIXED_NOW_MS - 301_000);
  const afterExpired = await drain(SECRET, afterWrongSecret);
  clock.mock.restore();

  assert.equal(afterWrongSecret, 1);
  assert.equal(afterExpired, 2);
  assert.deepEqual(sleeps, [2_000, 4_000]);
  assert.deepEqual((await readdir(state)).sort(), [FILE_A, FILE_B]);

  const recovered = await drain(SECRET, afterExpired);

  assert.equal(recovered, 0);
  assert.deepEqual(await readdir(state), []);
});

test("network errors back off, a rejected file resets backoff for the next file, and response bodies are cancelled", async t => {
  const state = makeState(t);
  await writeSpool(state, FILE_A, JSON.stringify({ id: "500000000000000001" }));
  await writeSpool(state, FILE_B, validMention("500000000000000002", "second"));

  let cancelled = 0;

  const streamResponse = (status: number) => new Response(new ReadableStream({
    cancel() { cancelled += 1; },
  }), { status });

  const sleeps: number[] = [];
  let attempt = 0;

  const afterNetwork = await drainSpool({
    state,
    signal: new AbortController().signal,
    failures: 2,
    postHook: async () => { throw new TypeError("network down"); },
    warn: () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(afterNetwork, 3);
  assert.deepEqual(sleeps, [8_000]);

  const afterRejectThen503 = await drainSpool({
    state,
    signal: new AbortController().signal,
    failures: afterNetwork,
    postHook: async () => {
      attempt += 1;

      return attempt === 1 ? streamResponse(400) : streamResponse(503);
    },
    warn: () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(afterRejectThen503, 1);
  assert.deepEqual(sleeps, [8_000, 2_000]);
  assert.equal(cancelled, 2);
  assert.deepEqual((await readdir(state)).sort(), [FILE_B, "rejected"]);

  const afterRecovery = await drainSpool({
    state,
    signal: new AbortController().signal,
    failures: afterRejectThen503,
    postHook: async () => streamResponse(200),
    warn: () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(afterRecovery, 0);
  assert.equal(cancelled, 3);
  assert.deepEqual(await readdir(state), ["rejected"]);
});

test("a failed move into rejected preserves the spool file and retries instead of deleting it", async t => {
  const state = makeState(t);
  const badBody = JSON.stringify({ id: "500000000000000001" });
  await writeSpool(state, FILE_A, badBody);
  await writeSpool(state, FILE_B, validMention("500000000000000002", "second"));
  writeFileSync(join(state, "rejected"), "not-a-directory");

  const warnings: string[] = [];
  const sleeps: number[] = [];

  const failures = await drainSpool({
    state,
    signal: new AbortController().signal,
    postHook: async () => new Response("Bad request", { status: 400 }),
    warn: line => { warnings.push(line); },
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(failures, 1);
  assert.deepEqual(sleeps, [2_000]);
  assert.deepEqual(warnings, [JSON.stringify({ event: "mention_delivery_retry", failures: 1 })]);
  assert.equal(await readFile(join(state, FILE_A), "utf8"), badBody);
  assert.ok((await readdir(state)).includes(FILE_B));
});

test("an existing rejected directory is reused and aborting stops without sleeping", async t => {
  const state = makeState(t);
  await mkdir(join(state, "rejected"), { mode: 0o700 });
  await writeSpool(state, FILE_A, JSON.stringify({ id: "500000000000000001" }));
  await writeSpool(state, FILE_B, validMention("500000000000000002", "aborted"));

  const controller = new AbortController();
  const warnings: string[] = [];
  const sleeps: number[] = [];
  let calls = 0;

  const failures = await drainSpool({
    state,
    signal: controller.signal,
    postHook: async () => {
      calls += 1;

      if (calls === 1) return new Response("Bad request", { status: 400 });
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    },
    warn: line => { warnings.push(line); },
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(failures, 0);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(warnings, [JSON.stringify({ event: "mention_delivery_rejected", file: FILE_A, status: 400 })]);
  assert.deepEqual((await readdir(state)).sort(), [FILE_B, "rejected"]);
});

test("stopping the relay ends a pending wait and skips the next wait", async () => {
  const stop = new AbortController();
  const pending = waitForRelay(60_000, stop.signal);
  stop.abort();
  await pending;
  await waitForRelay(60_000, stop.signal);
});

test("HTTP 429 honors Retry-After delta seconds, falls back on invalid or missing headers, and preserves spool order", async t => {
  const cases = [
    { label: "valid delta seconds", header: "30", expectedMinMs: 30_000, expectedExactMs: 30_000 },
    { label: "long delta seconds", header: "7200", expectedMinMs: 7_200_000, expectedExactMs: 7_200_000 },
    { label: "invalid header", header: "not-a-number", expectedMinMs: 2_000, expectedExactMs: 2_000 },
    { label: "negative header", header: "-10", expectedMinMs: 2_000, expectedExactMs: 2_000 },
    { label: "missing header", header: undefined, expectedMinMs: 2_000, expectedExactMs: 2_000 },
  ];

  for (const item of cases) {
    const state = makeState(t);
    const bodyA = validMention("500000000000000001", `first-${item.label}`);
    const bodyB = validMention("500000000000000002", `second-${item.label}`);
    await writeSpool(state, FILE_A, bodyA);
    await writeSpool(state, FILE_B, bodyB);

    const posted: string[] = [];
    const sleeps: number[] = [];

    const failures = await drainSpool({
      state,
      signal: new AbortController().signal,
      postHook: async body => {
        posted.push(body);
        const init: ResponseInit = item.header === undefined ? { status: 429 } : { status: 429, headers: { "Retry-After": item.header } };

        return new Response("rate limited", init);
      },
      warn: () => undefined,
      sleep: async ms => { sleeps.push(ms); },
    });

    assert.equal(failures, 1, item.label);
    assert.deepEqual(posted, [bodyA], `${item.label}: preserves spool order`);
    assert.equal(sleeps.length, 1, item.label);
    assert.ok((sleeps[0] ?? 0) >= item.expectedMinMs, `${item.label}: waited ${sleeps[0]}`);
    assert.equal(sleeps[0], item.expectedExactMs, item.label);
    assert.deepEqual((await readdir(state)).sort(), [FILE_A, FILE_B], `${item.label}: keeps both files`);
  }
});

test("spoolMention wakes an idle runSpoolLoop immediately without waiting for the 30s idle interval and shutdown cancels cleanly", async t => {
  mockHooks(t);
  assert.equal(IDLE_DELAY_MS, 30_000);
  const state = makeState(t);
  const stop = new AbortController();
  const wake = createSpoolWake();
  const posted: string[] = [];
  let delivered: () => void = () => undefined;
  const firstDelivery = new Promise<void>(resolve => { delivered = resolve; });

  const loop = runSpoolLoop({
    state,
    signal: stop.signal,
    wake,
    warn: () => undefined,
    sleep: waitForRelay,
    postHook: async (body, signal) => {
      posted.push(body);
      const response = await signedPost(SECRET, HOOK_URL, body, signal);
      delivered();

      return response;
    },
  });

  try {
    await new Promise(resolve => setTimeout(resolve, 30));

    const mention = {
      id: "500000000000000001",
      guild_id: "200000000000000001",
      channel_id: "300000000000000001",
      author: { id: "400000000000000001", username: "SyntheticMember" },
      content: "wake immediately",
      mentions: [{ id: "100000000000000001" }],
    };

    const spooledAt = performance.now();
    await spoolMention(state, mention, wake);
    await firstDelivery;
    const wakeLatencyMs = performance.now() - spooledAt;

    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(posted[0] ?? ""), mention);
    assert.ok(wakeLatencyMs < 200, `expected immediate wakeup (< 200ms), got ${wakeLatencyMs}ms`);

    const stopAt = performance.now();
    stop.abort();
    await loop;
    assert.ok(performance.now() - stopAt < 200, "abort cancels idle wait cleanly");
    assert.deepEqual(await readdir(state), []);
  } finally {
    stop.abort();
    await loop;
  }
});

test("runSpoolLoop preserves wake notifications arriving during drain and respects retry backoff without adding idle sleep", async t => {
  const state = makeState(t);
  const stop = new AbortController();
  const wake = createSpoolWake();
  const delivered: string[] = [];
  const backoffs: number[] = [];
  let failOnce = true;

  const mentionA = {
    id: "500000000000000001",
    guild_id: "200000000000000001",
    channel_id: "300000000000000001",
    author: { id: "400000000000000001", username: "SyntheticMember" },
    content: "first",
    mentions: [{ id: "100000000000000001" }],
  };

  const mentionB = {
    ...mentionA,
    id: "500000000000000002",
    content: "second while draining",
  };

  await spoolMention(state, mentionA, wake);

  const startedAt = performance.now();

  const loop = runSpoolLoop({
    state,
    signal: stop.signal,
    wake,
    warn: () => undefined,
    sleep: async ms => { backoffs.push(ms); },
    postHook: async body => {
      if (failOnce) {
        failOnce = false;

        return new Response("retry", { status: 503 });
      }

      const parsed = JSON.parse(body);
      delivered.push(parsed.id);

      if (parsed.id === mentionA.id) await spoolMention(state, mentionB, wake);
      else stop.abort();

      return Response.json({ accepted: true });
    },
  });

  await loop;
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(backoffs, [2_000]);
  assert.deepEqual(delivered, [mentionA.id, mentionB.id]);
  assert.ok(elapsedMs < 500, `retry and mid-drain wake should not wait for 30s idle delay (got ${elapsedMs}ms)`);
});

test("removing a failed spool file during retry backoff resets failure count and enters idle wait instead of spinning", async t => {
  const state = makeState(t);
  const stop = new AbortController();
  const bodyA = validMention("500000000000000001", "removed during backoff");
  await writeSpool(state, FILE_A, bodyA);

  const retrySleeps: number[] = [];
  const idleWaits: number[] = [];
  let scanAttempts = 0;

  const wake = createSpoolWake(async (ms, signal) => {
    idleWaits.push(ms);
    stop.abort();
    await waitForRelay(ms, signal);
  });

  const loop = runSpoolLoop({
    state,
    signal: stop.signal,
    wake,
    warn: () => undefined,
    postHook: async () => {
      scanAttempts += 1;

      return new Response("retry", { status: 503 });
    },
    sleep: async ms => {
      retrySleeps.push(ms);
      rmSync(join(state, FILE_A));
    },
  });

  const watchdog = setTimeout(() => stop.abort(), 500);

  try {
    await loop;
  } finally {
    clearTimeout(watchdog);
  }

  assert.equal(scanAttempts, 1);
  assert.deepEqual(retrySleeps, [2_000]);
  assert.deepEqual(idleWaits, [IDLE_DELAY_MS]);
  assert.equal(await drainSpool({
    state,
    signal: new AbortController().signal,
    failures: 4,
    postHook: async () => new Response("unused", { status: 200 }),
    warn: () => undefined,
    sleep: async () => undefined,
  }), 0);
});
