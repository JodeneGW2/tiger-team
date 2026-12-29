import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { BUFFER_LIMIT, RECEIVE_FRESH_MS, REPORT_LIMIT, STATUS_KEY, STATUS_MS, CLAIM_MS, EXPIRE_MS, HOLD_MS, IDENTIFY_RESERVE, IDENTIFY_SPACING_MS, KEEP_MS, LEASE_MS, TICK_MS, ensureDiscordStandby, handleDiscordGatewayHook, retryDelay, type Ingress, type StandbyHookEnv, type StandbyNamespace } from "../src/discord-standby.ts";
import { T0, localMention, memoryStorage, settle, signedGateway, standbyFixture, stopAll, type StandbyFixture } from "./standby-fixture.ts";

afterEach(stopAll);

const A = "500000000000000001";

const B = "500000000000000002";

const decodeStatus = Schema.decodeUnknownSync(Schema.Struct({ connected: Schema.Boolean, connection: Schema.Struct({ phase: Schema.String, run_pending: Schema.Boolean, hello_at: Schema.NullOr(Schema.String), ready_at: Schema.NullOr(Schema.String), last_ack_at: Schema.NullOr(Schema.String) }) }));

const decodeClaimed = Schema.decodeUnknownSync(Schema.Struct({ generation: Schema.Finite }));

const decodeConnectStatus = Schema.decodeUnknownSync(Schema.Struct({ connect: Schema.Struct({ failures: Schema.Finite, last_error: Schema.NullOr(Schema.String), max_concurrency: Schema.NullOr(Schema.Finite) }) }));

const decodeReceivedStatus = Schema.decodeUnknownSync(Schema.Struct({ received: Schema.Struct({ cloud: Schema.Finite, local: Schema.Finite, last_cloud_at: Schema.NullOr(Schema.String) }) }));

const decodePublishedStatus = Schema.decodeUnknownSync(Schema.Struct({ connected: Schema.Boolean, enabled: Schema.Boolean, received: Schema.Struct({ cloud: Schema.Finite }), events: Schema.Struct({ done: Schema.Finite }) }));

async function readStatus(f: StandbyFixture) {
  return decodeStatus((await f.standby.handle({ type: "status" })).body);
}



const event = (id: string): Ingress => ({ type: "event", message: localMention(id) });

async function online(f: StandbyFixture) {
  await f.standby.tick();
  await settle();
  const socket = f.sockets.at(-1);
  assert.ok(socket, "the cloud session connected");
  socket.hello();
  socket.ready();
  await settle();

  return socket;
}

async function lease(f: StandbyFixture): Promise<number> {
  const claim = await f.standby.handle({ type: "claim" });
  const { generation } = decodeClaimed(claim.body);
  const renewed = await f.standby.handle({ type: "lease", generation });
  assert.equal(renewed.status, 200);
  assert.deepEqual(renewed.body, { expires_in_ms: 90_000 });
  assert.equal(LEASE_MS, 90_000);

  return generation;
}

test("standby refuses a text count before it reports the buffer size", async () => {
  const storage = memoryStorage();
  const { sql } = storage.storage;
  const exec = sql.exec.bind(sql);

  sql.exec = (query, ...values) => query.startsWith("SELECT COUNT(*)")
    ? { toArray: () => [{ n: "1" }] }
    : exec(query, ...values);

  const f = standbyFixture({ storage });

  try {
    await assert.rejects(readStatus(f), Schema.isSchemaError);
  } finally {
    sql.exec = exec;
  }
});

test("the relay's copy is sent at once, and the cloud copy that waited for it is not sent again", async () => {
  const f = standbyFixture();
  await lease(f);
  const socket = await online(f);
  socket.mention(A, 2);
  await f.drain();
  assert.equal(f.received.length, 0, "the cloud copy waits while the lease is live");
  assert.equal(f.row(A)?.source, "cloud");
  assert.equal((await f.standby.handle(event(A))).status, 202);
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A], "the relay's copy releases it");
  assert.equal(f.row(A)?.source, "both");
  f.clock.now += HOLD_MS + 1;
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A], "the hold ending sends nothing more");
});

test("without the relay's copy the cloud copy is sent after the short hold, and a late relay copy is a duplicate", async () => {
  const f = standbyFixture();
  await lease(f);
  const socket = await online(f);
  socket.mention(A, 2);
  await f.drain();
  f.clock.now += HOLD_MS - 1;
  await f.standby.tick();
  await f.drain();
  assert.equal(f.received.length, 0);
  f.clock.now += 1;
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
  assert.equal(f.count("done"), 1);
  const late = await f.standby.handle(event(A));
  assert.deepEqual([late.status, late.body], [202, { accepted: true, duplicate: true }]);
  await f.drain();
  assert.equal(f.received.length, 1, "the delayed relay spool file does not send it again");
});

test("with no lease, because the relay host is off, the cloud copy is sent at once", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  socket.mention(A, 2);
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
});

test("a hold never outlasts the lease: it ends when the lease ends", async () => {
  const f = standbyFixture();
  await lease(f);
  const socket = await online(f);
  f.clock.now += LEASE_MS - 1_000;
  socket.mention(A, 2);
  await f.drain();
  assert.equal(f.row(A)?.due_at, f.clock.now + 1_000, "the lease ends before the 3 second hold would");
  f.clock.now += 1_000;
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A], "sent when the relay's lease expired");
});

test("a released lease sends the held copy now, and a returned lease holds the next one", async () => {
  const f = standbyFixture();
  const generation = await lease(f);
  const socket = await online(f);
  socket.mention(A, 2);
  await f.drain();
  assert.equal(f.received.length, 0);
  assert.equal((await f.standby.handle({ type: "release", generation })).status, 200);
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
  assert.equal(f.standby.leaseHealthy(), false);
  assert.equal((await f.standby.handle({ type: "lease", generation })).status, 200);
  assert.equal(f.standby.leaseHealthy(), true, "the relay is back");
  socket.mention(B, 3);
  await f.drain();
  assert.equal(f.received.length, 1, "the new cloud copy waits again");
});

test("a generation fences a stale relay process from the lease", async () => {
  const f = standbyFixture();
  const first = await lease(f);
  const second = decodeClaimed((await f.standby.handle({ type: "claim" })).body);
  assert.equal(second.generation, first + 1);
  assert.equal(f.standby.leaseHealthy(), false, "a new claim starts with no lease until it renews");
  assert.equal((await f.standby.handle({ type: "lease", generation: first })).status, 409);
  assert.equal(f.standby.leaseHealthy(), false, "the stale heartbeat did not extend anything");
  assert.equal((await f.standby.handle({ type: "release", generation: first })).status, 409);
  assert.equal((await f.standby.handle({ type: "lease", generation: second.generation })).status, 200);
  assert.equal((await f.standby.handle(event(A))).status, 202);
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
});

test("two copies of one message ID, from both sessions and a replay, are one delivery", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  socket.mention(A, 2);
  socket.mention(A, 3);
  await f.standby.handle(event(A));
  await f.standby.handle(event(A));
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM standby_events").get()?.n, 1);
});

test("a failed delivery is kept and sent again with the same ID until it works; a rejected body is not sent again", async () => {
  const f = standbyFixture();
  f.outcomes.push(503, 500, 200);
  await f.standby.handle(event(A));
  await f.drain();
  assert.deepEqual(f.received, [{ id: A, status: 503 }]);
  assert.equal(f.row(A)?.status, "pending");
  assert.equal(f.row(A)?.due_at, f.clock.now + retryDelay(1));
  f.clock.now += retryDelay(1);
  await f.standby.tick();
  await f.drain();
  assert.equal(f.row(A)?.due_at, f.clock.now + retryDelay(2));
  f.clock.now += retryDelay(2);
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A, A, A], "the same ID every time");
  assert.equal(f.row(A)?.status, "done");
  assert.equal(f.row(A)?.payload, "", "a finished event keeps only its ID");
  f.outcomes.push(400);
  await f.standby.handle(event(B));
  await f.drain();
  f.clock.now += 3_600_000;
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.filter(item => item.id === B).length, 1);
  assert.equal(f.row(B)?.status, "rejected");
});

test("a pending event survives an eviction, and a claim that never finished is sent again after its time", async () => {
  const storage = memoryStorage();
  const first = standbyFixture({ storage });
  first.outcomes.push(503);
  await first.standby.handle(event(A));
  await first.drain();
  assert.equal(first.row(A)?.status, "pending");
  const second = standbyFixture({ storage, now: first.clock.now + retryDelay(1) });
  await second.standby.tick();
  await second.drain();
  assert.deepEqual(second.received.map(item => item.id), [A]);

  storage.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, attempts, received_at) VALUES (?, ?, 'cloud', 'sending', ?, 1, ?)")
    .run(B, JSON.stringify(localMention(B)), second.clock.now + CLAIM_MS, second.clock.now);
  const third = standbyFixture({ storage, now: second.clock.now + CLAIM_MS - 1 });
  await third.standby.tick();
  await third.drain();
  assert.equal(third.received.length, 0, "the claim time has not passed");
  assert.ok((storage.alarm() ?? Infinity) <= second.clock.now + CLAIM_MS, "an alarm is set for the claim");
  third.clock.now += 1;
  await third.standby.tick();
  await third.drain();
  assert.deepEqual(third.received.map(item => item.id), [B]);
});

test("the cloud session saves the event before it moves the sequence, and keeps its own session", async () => {
  const storage = memoryStorage();
  const f = standbyFixture({ storage });
  const socket = await online(f);
  socket.mention(A, 2);
  await settle();
  const saved = f.meta("session");
  assert.equal(saved.sequence, 2);
  assert.equal(saved.sessionId, "cloud-session");
  assert.ok(f.row(A), "the event is in the buffer when the checkpoint holds its sequence");
  const identify = socket.sent.find(packet => packet.op === 2);
  assert.deepEqual(identify?.d, { token: "synthetic-bot-token", intents: 37377, properties: { os: "linux", browser: "tiger-team-cloud", device: "tiger-team-cloud" } });
  assert.equal(f.discoveries(), 1);

  const next = standbyFixture({ storage, now: f.clock.now + TICK_MS });
  await next.standby.tick();
  await settle();
  assert.equal(next.discoveries(), 0, "a resume does not spend an identify or read the start limit");
  const resumed = next.sockets.at(-1);
  resumed?.hello();
  await settle();
  assert.equal(resumed?.sent.some(packet => packet.op === 2), false);
  assert.deepEqual(resumed?.sent.find(packet => packet.op === 6)?.d, { token: "synthetic-bot-token", session_id: "cloud-session", seq: 2 });
  assert.match(next.urls[0] ?? "", /gateway-us-east1-b/u);
});

test("a full buffer holds the sequence back, so the event comes again on the resume", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  const insert = f.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, received_at) VALUES (?, '{}', 'local', 'pending', ?, ?)");

  for (let index = 0; index < BUFFER_LIMIT; index += 1) insert.run(String(600000000000000000n + BigInt(index)), T0 + 3_600_000, T0);
  socket.mention(A, 2);
  await settle();
  assert.equal(f.row(A), undefined);
  assert.equal(f.meta("session").sequence, 1, "READY is saved; the refused event did not move it");
  assert.equal((await f.standby.handle(event(B))).status, 503, "the relay keeps its spool file");
});

test("a stop closes with a resumable code and holds the receiver down; start and the flag control it", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  assert.equal((await f.standby.handle({ type: "stop" })).status, 200);
  await settle();
  assert.equal(socket.closedWith, 4000, "never 1000 or 1001, which end the Discord session");
  assert.equal(f.meta("session").sessionId, "cloud-session");
  f.clock.now += 3_600_000;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 1, "paused: no new session");
  const started = await f.standby.handle({ type: "start" });
  assert.equal(started.status, 200);
  await settle();
  assert.equal(f.sockets.length, 2);

  const off = standbyFixture({ flag: "off" });
  assert.equal((await off.standby.handle({ type: "start" })).status, 409);
  await off.standby.tick();
  await settle();
  assert.equal(off.sockets.length, 0);
  assert.equal(off.alarm(), null, "no connection and no events: no alarm");
});

test("turning the flag off closes the session on the next wake, but stored events are still sent", async () => {
  const storage = memoryStorage();
  const on = standbyFixture({ storage });
  const socket = await online(on);
  on.outcomes.push(503);
  await on.standby.handle(event(A));
  await on.drain();
  const off = standbyFixture({ storage, flag: "off", now: on.clock.now + retryDelay(1) });
  await off.standby.tick();
  await off.drain();
  assert.deepEqual(off.received.map(item => item.id), [A]);
  assert.equal(off.sockets.length, 0);
  assert.equal(socket.closedWith, undefined, "the old instance is gone; only a live instance can close its socket");
});

test("a failed or closed session waits, then reconnects from the alarm; a refused configuration waits an hour", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  socket.onclose?.({ code: 4000 });
  await settle();
  const first = f.meta("connect");
  assert.equal(first.failures, 1);
  assert.equal(first.nextAt - f.clock.now, 10_000);
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 1, "still waiting");
  f.clock.now += 10_000;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 2, "the alarm brings it back");
  assert.equal(f.discoveries(), 1, "it resumed: the saved session was still valid");
  f.sockets[1]?.hello();
  f.sockets[1]?.onclose?.({ code: 4004 });
  await settle();
  assert.equal(f.meta("connect").nextAt - f.clock.now, 3_600_000);
  assert.ok((f.alarm() ?? Infinity) <= f.clock.now + TICK_MS, "the maintenance alarm still runs, so the receiver is not dead for good");
});

test("the start limit is read with a plain call of the transport, as the Workers runtime requires, and the cloud session connects", async () => {
  const f = standbyFixture();
  await online(f);
  assert.equal(f.discoveries(), 1);
  assert.equal(f.meta("connect").failures, 0);
  assert.equal(f.meta("connect").lastError, null);
  assert.equal(f.meta("connect").maxConcurrency, 1, "the start limit was read and kept");
  assert.equal((await readStatus(f)).connected, true);
});

test("a failed connection try says why in the status and the D1 row, without a message, URL or ID", async () => {
  const f = standbyFixture();
  f.failDiscovery(new TypeError("Illegal invocation at https://discord.com/api/v10/gateway/bot with Bot synthetic-bot-token"));
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 0);
  assert.equal(f.meta("connect").failures, 1);
  assert.equal(f.meta("connect").lastError, "TypeError");

  f.failDiscovery(401);
  f.clock.now += 10_000;
  await f.standby.tick();
  await settle();
  assert.equal(f.meta("connect").failures, 2);
  assert.equal(f.meta("connect").lastError, "discovery_http_401");

  const status = decodeConnectStatus((await f.standby.handle({ type: "status" })).body);
  assert.deepEqual([status.connect.failures, status.connect.last_error, status.connect.max_concurrency], [2, "discovery_http_401", null]);
  const row = f.published.get(STATUS_KEY)?.value ?? "";
  assert.match(row, /"last_error":"discovery_http_401"/u);
  assert.doesNotMatch(row, /synthetic|discord\.com|Illegal/u);

  f.failDiscovery(undefined);
  f.clock.now += 300_000;
  await f.standby.tick();
  await settle();
  f.sockets.at(-1)?.hello();
  f.sockets.at(-1)?.ready();
  await settle();
  assert.equal(f.meta("connect").lastError, null);
});

test("an invalid session ends in a new identify after the back-off, not before", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  socket.receive({ op: 9, d: false });
  await settle();
  assert.equal(f.meta("session").sessionId, null);
  f.clock.now += 9_999;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 1, "the back-off has not ended");
  f.clock.now += 1;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 2);
  assert.equal(f.discoveries(), 2, "a new identify reads the start limit first");
});

test("two identifies are never closer than the Discord spacing for one shard", async () => {
  const f = standbyFixture();
  f.database.prepare("INSERT INTO standby_meta (key, value) VALUES ('connect', ?)").run(JSON.stringify({ failures: 0, nextAt: 0, identifyAt: T0 - 1_000, lastCode: null, maxConcurrency: null }));
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 0);
  assert.equal(f.discoveries(), 0, "no start-limit read and no identify inside the spacing");
  assert.equal(f.meta("connect").nextAt, T0 - 1_000 + IDENTIFY_SPACING_MS);
  f.clock.now = f.meta("connect").nextAt;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 1);
});

test("the cloud session leaves the last identifies of the day to the relay", async () => {
  const f = standbyFixture({ remaining: IDENTIFY_RESERVE - 1 });
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 0);
  assert.equal(f.discoveries(), 1);
  assert.equal(f.meta("connect").nextAt - f.clock.now, 900_000);
  f.setRemaining(500);
  f.clock.now += 900_000;
  await f.standby.tick();
  await settle();
  assert.equal(f.sockets.length, 1);
});

test("old events are dropped after a day, and finished IDs after six hours", async () => {
  const f = standbyFixture();
  await f.standby.handle(event(B));
  await f.drain();
  f.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, attempts, received_at) VALUES (?, ?, 'local', 'pending', ?, 3, ?)")
    .run(A, JSON.stringify(localMention(A)), T0 + 2 * EXPIRE_MS, T0);
  f.clock.now += KEEP_MS + 1;
  await f.standby.tick();
  assert.equal(f.row(B), undefined, "a done event leaves only its ID, and that goes after six hours");
  assert.equal(f.row(A)?.status, "pending");
  f.clock.now += EXPIRE_MS;
  await f.standby.tick();
  await f.drain();
  assert.equal(f.row(A)?.status, "expired");
  assert.equal(f.row(A)?.payload, "");
  assert.equal(f.received.some(item => item.id === A), false, "it was never sent");
});

test("a late delivery result does not bring back an event that expired during the send", async () => {
  for (const status of [503, 200]) {
    const f = standbyFixture();
    const release = f.hold();
    f.outcomes.push(status);
    await f.standby.handle(event(A));
    await settle();
    assert.equal(f.row(A)?.status, "sending");
    f.clock.now += EXPIRE_MS + 1;
    await f.standby.tick();
    assert.equal(f.row(A)?.status, "expired");
    release();
    await f.drain();
    assert.equal(f.row(A)?.status, "expired");
    assert.equal(f.row(A)?.payload, "");
    assert.equal(f.row(A)?.finished_at, f.clock.now);
  }
});

test("a mention from a bot or a webhook is dropped by the Worker handler, not retried", async () => {
  const f = standbyFixture();
  f.outcomes.push(200);
  await f.standby.handle({ type: "event", message: { ...localMention(A), webhook_id: "700000000000000001" } });
  await f.drain();
  assert.equal(f.row(A)?.status, "done", "the handler answers 200 ignored; the buffer does not add policy of its own");
});

function namespace(f: StandbyFixture): StandbyNamespace {
  const stub = { handle: (body: Ingress) => f.standby.handle(body), ensure: () => f.standby.tick() };

  return { idFromName: name => ({ toString: () => name }), get: () => stub };
}

test("the signed route refuses unsigned, stale, oversized and unknown bodies, and does not exist while the flag is off", async () => {
  const f = standbyFixture();
  const env = { DISCORD_STANDBY: "on", DISCORD_MENTION_HOOK_SECRET: "synthetic-standby-hook-secret", DISCORD_GATEWAY: namespace(f) };
  const now = new Date(T0).toISOString();
  const post = async (body: string, secret?: string, timestamp?: string, target: StandbyHookEnv = env) => (await handleDiscordGatewayHook(await signedGateway("/hooks/discord-gateway", body, secret, timestamp), target, now)).status;
  const stamp = (offset: number) => String(Math.floor(T0 / 1_000) + offset);

  assert.equal(await post(JSON.stringify({ type: "status" }), "wrong"), 401);
  assert.equal(await post(JSON.stringify({ type: "status" }), undefined, stamp(-301)), 401);
  assert.equal(await post(JSON.stringify({ type: "status" }), undefined, stamp(301)), 401);
  assert.equal(await post("x".repeat(33_000)), 401);
  assert.equal(await post("not-json"), 400);
  assert.equal(await post(JSON.stringify({ type: "shutdown" })), 400);
  assert.equal(await post(JSON.stringify({ type: "event", message: { id: "not-an-id" } })), 400);
  assert.equal(await post(JSON.stringify({ type: "lease", generation: 0 })), 400);
  assert.equal((await handleDiscordGatewayHook(new Request("https://tigerteam.gg/hooks/discord-gateway", { method: "POST", body: "{}" }), env, now)).status, 401);
  assert.equal(await post(JSON.stringify({ type: "status" })), 200);
  assert.equal(await post(JSON.stringify({ type: "status" }), undefined, undefined, { ...env, DISCORD_STANDBY: "off" }), 404);
  assert.equal(await post(JSON.stringify({ type: "status" }), undefined, undefined, { ...env, DISCORD_MENTION_HOOK_SECRET: "" }), 404);
  assert.equal(await post(JSON.stringify({ type: "status" }), undefined, undefined, { DISCORD_STANDBY: "on", DISCORD_MENTION_HOOK_SECRET: env.DISCORD_MENTION_HOOK_SECRET }), 404);
});

test("the route takes the old spool file, a bare mention, as an event from the relay, and the status shows no secret or message", async () => {
  const f = standbyFixture();
  const env = { DISCORD_STANDBY: "on", DISCORD_MENTION_HOOK_SECRET: "synthetic-standby-hook-secret", DISCORD_GATEWAY: namespace(f) };
  const now = new Date(T0).toISOString();
  const response = await handleDiscordGatewayHook(await signedGateway("/hooks/discord-gateway", JSON.stringify(localMention(A))), env, now);
  assert.equal(response.status, 202);
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
  const status = await (await handleDiscordGatewayHook(await signedGateway("/hooks/discord-gateway", JSON.stringify({ type: "status" })), env, now)).text();
  assert.doesNotMatch(status, /synthetic|> hello|400000000000000001/u);
  assert.equal(JSON.parse(status).events.done, 1);
});

test("the cron wakes the object only while the flag is on", async () => {
  const f = standbyFixture();
  const woken: string[] = [];
  const spy: StandbyNamespace = { idFromName: name => ({ toString: () => name }), get: () => ({ handle: () => f.standby.handle({ type: "status" }), ensure: async () => { woken.push("ensure"); } }) };
  await ensureDiscordStandby({ DISCORD_STANDBY: "off", DISCORD_GATEWAY: spy });
  await ensureDiscordStandby({ DISCORD_GATEWAY: spy });
  assert.deepEqual(woken, []);
  await ensureDiscordStandby({ DISCORD_STANDBY: "on", DISCORD_GATEWAY: spy });
  assert.deepEqual(woken, ["ensure"]);
  const fresh = standbyFixture();
  assert.equal(fresh.alarm(), null);
  await fresh.standby.tick();
  await settle();
  assert.equal(fresh.sockets.length, 1);
  assert.ok((fresh.alarm() ?? Infinity) <= fresh.clock.now + TICK_MS);
});

test("a held cloud copy sets the alarm to its own due time, with no manual tick", async () => {
  const f = standbyFixture();
  await lease(f);
  const socket = await online(f);
  socket.mention(A, 2);
  await f.drain();
  assert.equal(f.received.length, 0);
  assert.equal(f.alarm(), f.clock.now + HOLD_MS, "the 3 second hold, not the 30 second maintenance wake");
  f.clock.now = f.alarm() ?? 0;
  await f.standby.tick();
  await f.drain();
  assert.deepEqual(f.received.map(item => item.id), [A]);
});

test("with all send slots full, a due backlog event does not make the alarm fire at once; a completion sends it", async () => {
  const f = standbyFixture({ flag: "off" });
  const release = f.hold();
  const ids = ["500000000000000011", "500000000000000012", "500000000000000013", "500000000000000014", "500000000000000015"];

  for (const id of ids) await f.standby.handle(event(id));

  for (let wait = 0; wait < 200 && f.received.length < 4; wait += 1) await settle();
  await settle();
  assert.equal(f.received.length, 4, "four sends at a time");
  assert.equal(f.count("sending"), 4);
  assert.equal(f.count("pending"), 1);
  const alarm = f.alarm();
  assert.ok(alarm !== null && alarm > f.clock.now, "no alarm at the current time: nothing for it to do");

  for (let round = 0; round < 3; round += 1) {
    await f.standby.tick();
    await settle();
  }

  assert.equal(f.received.length, 4, "repeated wakes start nothing while the slots are full");
  assert.ok((f.alarm() ?? 0) > f.clock.now);
  release();
  await f.drain();
  assert.equal(f.received.length, 5, "the first completion started the fifth event");
  assert.equal(f.count("done"), 5);
  assert.equal(f.alarm(), null, "no events, flag off: no alarm");
});

test("a send that runs past its claim time wakes nothing, and a new instance sends it again at once", async () => {
  const storage = memoryStorage();
  const first = standbyFixture({ storage, flag: "off" });
  first.hold();
  await first.standby.handle(event(A));
  await settle();
  first.clock.now += CLAIM_MS + 1;
  await first.standby.tick();
  await settle();
  assert.equal(first.received.length, 1, "the same instance still has it in flight: no second send, no alarm spin");
  assert.equal(first.alarm(), null);

  const second = standbyFixture({ storage, flag: "off", now: first.clock.now });
  await second.standby.tick();
  await second.drain();
  assert.deepEqual(second.received.map(item => item.id), [A], "after an eviction nothing is in flight, so the claim is retried");
});

test("status says connected only after READY and a recent heartbeat answer, not when a connection is only pending", async () => {
  const f = standbyFixture();
  await f.standby.tick();
  await settle();
  let status = await readStatus(f);
  assert.deepEqual([status.connected, status.connection.phase, status.connection.run_pending], [false, "connecting", true], "a run is pending, nothing has answered yet");
  const socket = f.sockets.at(-1);
  socket?.hello();
  await settle();
  status = await readStatus(f);
  assert.deepEqual([status.connected, status.connection.phase, status.connection.hello_at === null], [false, "hello", false]);
  socket?.ready();
  await settle();
  status = await readStatus(f);
  assert.deepEqual([status.connected, status.connection.phase, status.connection.ready_at === null, status.connection.last_ack_at], [true, "ready", false, null]);
  socket?.receive({ op: 11 });
  await settle();
  status = await readStatus(f);
  assert.notEqual(status.connection.last_ack_at, null);
  f.clock.now += RECEIVE_FRESH_MS + 1;
  status = await readStatus(f);
  assert.equal(status.connected, false, "a silent connection stops counting as connected");
  socket?.onclose?.({ code: 4000 });
  await settle();
  status = await readStatus(f);
  assert.deepEqual([status.connected, status.connection.phase, status.connection.run_pending], [false, "idle", false]);
});

test("a resumed session is connected after RESUMED", async () => {
  const storage = memoryStorage();
  const first = standbyFixture({ storage });
  const socket = await online(first);
  socket.mention(A, 2);
  await settle();
  const next = standbyFixture({ storage, now: first.clock.now + TICK_MS });
  await next.standby.tick();
  await settle();
  next.sockets.at(-1)?.hello();
  await settle();
  assert.equal((await readStatus(next)).connected, false);
  next.sockets.at(-1)?.receive({ op: 0, t: "RESUMED", s: 3, d: {} });
  await settle();
  assert.equal((await readStatus(next)).connected, true);
});

test("the status row in D1 shows a cloud copy of a message with no secret, ID or text, and refreshes only on a change or after a minute", async () => {
  const f = standbyFixture();
  const socket = await online(f);
  await f.drain();
  const first = f.published.get(STATUS_KEY);
  assert.ok(first, "published once connected");
  assert.equal(JSON.parse(first.value).connected, true);
  socket.mention(A, 2);
  await f.drain();
  const row = f.published.get(STATUS_KEY);
  const status = decodeReceivedStatus(JSON.parse(row?.value ?? "{}"));
  assert.equal(status.received.cloud, 1, "Discord sent the event to the cloud session");
  assert.equal(status.received.local, 0);
  assert.doesNotMatch(row?.value ?? "", /synthetic|> hello|400000000000000001|500000000000000001/u);
  const before = row?.updatedAt;
  f.clock.now += TICK_MS;
  await f.standby.tick();
  await f.drain();
  assert.equal(f.published.get(STATUS_KEY)?.updatedAt, before, "nothing changed: no write");
  f.clock.now += STATUS_MS;
  await f.standby.tick();
  await f.drain();
  assert.notEqual(f.published.get(STATUS_KEY)?.updatedAt, before, "refreshed after a minute");
});

test("the status row is written to the real settings table and an operator can read it with one SELECT", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    const f = standbyFixture();
    Object.assign(f.env, { DB: d1 });
    const socket = await online(f);
    socket.mention(A, 2);
    await f.drain();
    const row = database.prepare("SELECT value, updated_by FROM settings WHERE key = 'discord_standby_status'").get();
    assert.equal(row?.updated_by, "discord-standby");
    const status = decodePublishedStatus(JSON.parse(String(row?.value)));
    assert.deepEqual([status.enabled, status.connected, status.received.cloud, status.events.done], [true, true, 1, 1]);
  } finally { database.close(); }
});

test("a test stage keeps the standby off after it copies the production settings, and only production can turn it on", () => {
  const stack = readFileSync(new URL("../alchemy.run.ts", import.meta.url), "utf8");
  const vars = readFileSync(new URL("../prod-vars.ts", import.meta.url), "utf8");
  const start = stack.indexOf("const stageEnv = fake === undefined");
  const branches = stack.slice(start, stack.indexOf("const bot = yield*", start));
  const [production = "", testStage = ""] = branches.split("\n      : {");

  assert.ok(testStage.includes("...PROD_VARS"), "the test branch copies the production settings");
  assert.ok(testStage.indexOf('DISCORD_STANDBY: "off"') > testStage.indexOf("...PROD_VARS"), "and then forces the standby off");
  assert.equal(production.includes("DISCORD_STANDBY"), false, "production takes the flag from prod-vars.ts");
  assert.match(vars, /DISCORD_STANDBY: "(on|off)"/u);
  assert.equal(stack.match(/DISCORD_STANDBY\s*:/gu)?.length, 1, "no other place in the stack sets the flag");
});

const reportChannelId = "300000000000000009";

const reportPacket = (id: string, sequence: number) => ({ op: 0, t: "MESSAGE_CREATE", s: sequence, d: { id, guild_id: "200000000000000001", channel_id: reportChannelId, author: { id: "400000000000000001", username: "Builder" }, content: "The loot window is empty", mentions: [] } });

test("the cloud session sends member posts of the report channel only while the intake has its channel and the fixer URL", async t => {
  const off = standbyFixture();
  Object.assign(off.env, { DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannelId });
  const closed = await online(off);
  closed.receive(reportPacket(A, 2));
  await off.drain();
  assert.equal(off.row(A), undefined, "without the fixer URL the post is dropped at the Gateway code");

  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES ('400000000000000001', 'Builder', '2026-10-29T12:00:00.000Z')").run();
    const fixer: string[] = [];

    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      fixer.push(String(init?.body));

      return new Response(null, { status: 204 });
    });

    const on = standbyFixture();
    Object.assign(on.env, { DB: d1, DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannelId, INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.example.invalid/synthetic" });
    const open = await online(on);
    open.receive(reportPacket(B, 2));
    open.receive(reportPacket(B, 3));
    await on.drain();
    assert.equal(on.received.length, 0, "a plain report needs no mention delivery");
    assert.equal(fixer.length, 1, "and one report, by the cloud session");
    assert.equal(on.row(`report:${B}`)?.status, "done");
    assert.equal(database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(B)?.state, "sent");

    const reply = (id: string, sequence: number, author: string) => {
      const packet = reportPacket(id, sequence);

      return { ...packet, d: { ...packet.d, type: 19, message_reference: { message_id: B }, referenced_message: { author: { id: author } } } };
    };

    open.receive(reply(A, 4, "400000000000000002"));
    open.receive(reply("500000000000000003", 5, "100000000000000001"));
    await on.drain();
    assert.equal(on.row(A), undefined, "a reply to another member uses no mention capacity");
    assert.equal(on.row(`report:${A}`)?.status, "done");
    assert.deepEqual(on.received.map(item => item.id), ["500000000000000003"], "a reply to the bot still goes to the mention hook");
    assert.equal(fixer.length, 3);
  } finally { database.close(); }
});

test("with Sentry intake on the cloud session needs a usable DSN and no fixer URL, and the report goes only to Sentry", async t => {
  const dsn = "https://publickey@o1.ingest.example.invalid/4500";
  const sentry = { SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN: dsn, INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.example.invalid/synthetic" };
  t.mock.method(console, "warn", () => undefined);

  const off = standbyFixture();
  Object.assign(off.env, { DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannelId, ...sentry, SENTRY_DSN: undefined });
  const closed = await online(off);
  closed.receive(reportPacket(A, 2));
  await off.drain();
  assert.equal(off.row(A), undefined, "without a DSN the post is dropped, and the fixer URL is no fallback");

  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES ('400000000000000001', 'Builder', '2026-10-29T12:00:00.000Z')").run();
    const urls: string[] = [];

    t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
      urls.push(String(url));

      return Response.json({ id: "x" });
    });

    const on = standbyFixture();
    Object.assign(on.env, { DB: d1, DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannelId, ...sentry });
    const open = await online(on);
    open.receive(reportPacket(B, 2));
    open.receive(reportPacket(B, 3));
    await on.drain();
    assert.deepEqual(urls, ["https://o1.ingest.example.invalid/api/4500/envelope/"], "one report, only to Sentry");
    assert.equal(on.row(`report:${B}`)?.status, "done");
    assert.equal(database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(B)?.state, "sent");
  } finally { database.close(); }
});

test("a full report buffer refuses new reports with 503 and holds the cloud sequence back", async t => {
  const reportChannel = "300000000000000009";

  const reportMessage = (id: string, mentions: readonly { readonly id: string }[] = []) => ({
    id, guild_id: "200000000000000001", channel_id: reportChannel,
    author: { id: "400000000000000001", username: "Builder" },
    content: mentions.length > 0 ? "<@100000000000000001> help" : "The loot window is empty",
    mentions: [...mentions],
  });

  const packet = (id: string, sequence: number) => ({ op: 0, t: "MESSAGE_CREATE", s: sequence, d: reportMessage(id) });
  t.mock.method(console, "warn", () => undefined);
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const f = standbyFixture();
  Object.assign(f.env, { DB: d1, DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannel, INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.example.invalid/synthetic" });
  const socket = await online(f);
  const insert = f.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, received_at) VALUES (?, '{}', 'cloud', ?, ?, ?)");

  for (let index = 0; index < REPORT_LIMIT; index += 1) {
    insert.run(`report:${600000000000000000n + BigInt(index)}`, index === 0 ? "sending" : "pending", T0 + 3_600_000, T0);
  }

  const queued = "500000000000000003";
  socket.receive(packet(A, 2));
  socket.receive(packet(queued, 3));
  await settle();
  assert.equal(f.row(`report:${A}`), undefined);
  assert.equal(f.row(`report:${queued}`), undefined);
  assert.equal(f.meta("session").sequence, 1, "READY is saved; the refused report did not move it");
  assert.equal(socket.closedWith, 4000, "the cloud session closes so it can resume");

  const refused = await f.standby.handle({ type: "event", message: reportMessage(B) });
  assert.deepEqual([refused.status, refused.body], [503, { error: "buffer_full" }]);
  assert.equal(f.row(`report:${B}`), undefined);

  const duplicate = await f.standby.handle({ type: "event", message: reportMessage("600000000000000000") });
  assert.deepEqual([duplicate.status, duplicate.body], [202, { accepted: true, duplicate: true }]);

  const otherMentionId = "500000000000000004";
  const otherMention = await f.standby.handle(event(otherMentionId));
  assert.deepEqual([otherMention.status, otherMention.body], [202, { accepted: true, duplicate: false }]);
  assert.ok(f.row(otherMentionId));

  const combinedId = "500000000000000005";
  const combinedMessage = reportMessage(combinedId, [{ id: "100000000000000001" }]);
  const combined = await f.standby.handle({ type: "event", message: combinedMessage });
  assert.deepEqual([combined.status, combined.body], [503, { error: "buffer_full" }]);
  assert.equal(f.row(combinedId), undefined, "no mention row is saved when the report row cannot fit");
  assert.equal(f.row(`report:${combinedId}`), undefined);

  f.database.prepare("DELETE FROM standby_events WHERE message_id = ?").run("report:600000000000000001");
  const retried = await f.standby.handle({ type: "event", message: combinedMessage });
  assert.deepEqual([retried.status, retried.body], [202, { accepted: true, duplicate: false }]);
  await f.drain();
  assert.ok(f.row(combinedId));
  assert.ok(f.row(`report:${combinedId}`));
});

test("a replay with a missing standby row is not treated as a duplicate", async t => {
  const reportChannel = "300000000000000009";
  const missingMentionId = "500000000000000003";

  const combinedMessage = (id: string) => ({
    id, guild_id: "200000000000000001", channel_id: reportChannel,
    author: { id: "400000000000000001", username: "Builder" },
    content: "<@100000000000000001> help",
    mentions: [{ id: "100000000000000001" }],
  });

  t.mock.method(console, "warn", () => undefined);
  const { database, d1 } = openMigratedDatabase();
  const f = standbyFixture();
  Object.assign(f.env, { DB: d1, DISCORD_ADDON_REPORT_CHANNEL_ID: reportChannel, INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.example.invalid/synthetic" });

  try {
    const insert = f.database.prepare("INSERT INTO standby_events (message_id, payload, source, status, due_at, received_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const remove = f.database.prepare("DELETE FROM standby_events WHERE message_id = ?");

    insert.run(A, "", "cloud", "done", T0, T0, T0);
    insert.run(B, JSON.stringify(combinedMessage(B)), "cloud", "pending", T0 + HOLD_MS, T0, null);

    for (let index = 0; index < REPORT_LIMIT; index += 1) {
      insert.run(`report:${600000000000000000n + BigInt(index)}`, "{}", "cloud", "pending", T0 + 3_600_000, T0, null);
    }

    const socket = await online(f);
    socket.receive({ op: 0, t: "MESSAGE_CREATE", s: 2, d: combinedMessage(A) });
    await settle();
    assert.equal(f.row(`report:${A}`), undefined);
    assert.equal(f.meta("session").sequence, 1, "a replay with a missing report row does not advance the sequence while full");
    assert.equal(socket.closedWith, 4000, "the cloud session closes so it can resume");

    const refusedDone = await f.standby.handle({ type: "event", message: combinedMessage(A) });
    assert.deepEqual([refusedDone.status, refusedDone.body], [503, { error: "buffer_full" }]);
    assert.equal(f.row(`report:${A}`), undefined);

    const refusedHeld = await f.standby.handle({ type: "event", message: combinedMessage(B) });
    assert.deepEqual([refusedHeld.status, refusedHeld.body], [503, { error: "buffer_full" }]);
    assert.equal(f.row(`report:${B}`), undefined);
    assert.equal(f.row(B)?.source, "cloud", "a refused replay keeps the held mention unchanged");
    assert.equal(f.row(B)?.due_at, T0 + HOLD_MS);

    for (let index = 0; index < BUFFER_LIMIT - 1; index += 1) {
      insert.run(String(700000000000000000n + BigInt(index)), "{}", "local", "pending", T0 + 3_600_000, T0, null);
    }

    remove.run("report:600000000000000000");
    const savedReport = await f.standby.handle({ type: "event", message: combinedMessage(A) });
    assert.deepEqual([savedReport.status, savedReport.body], [202, { accepted: true, duplicate: false }]);
    await f.drain();
    assert.ok(f.row(`report:${A}`));
    assert.equal(f.row(A)?.status, "done");
    assert.deepEqual(f.received.map(item => item.id), [], "an already done mention row is not sent again");

    insert.run("report:600000000000000000", "{}", "cloud", "pending", T0 + 3_600_000, T0, null);
    const duplicate = await f.standby.handle({ type: "event", message: combinedMessage(A) });
    assert.deepEqual([duplicate.status, duplicate.body], [202, { accepted: true, duplicate: true }]);

    remove.run("report:600000000000000000");
    const savedHeld = await f.standby.handle({ type: "event", message: combinedMessage(B) });
    assert.deepEqual([savedHeld.status, savedHeld.body], [202, { accepted: true, duplicate: false }]);
    await f.drain();
    assert.ok(f.row(`report:${B}`));
    assert.equal(f.row(B)?.source, "both", "a local replay releases the held mention when the missing report fits");
    assert.equal(f.row(B)?.status, "done");
    assert.deepEqual(f.received.map(item => item.id), [B]);

    insert.run(`report:${missingMentionId}`, "{}", "cloud", "pending", T0 + 3_600_000, T0, null);
    insert.run("700000000000009999", "{}", "local", "pending", T0 + 3_600_000, T0, null);
    const refusedMention = await f.standby.handle({ type: "event", message: combinedMessage(missingMentionId) });
    assert.deepEqual([refusedMention.status, refusedMention.body], [503, { error: "buffer_full" }]);
    assert.equal(f.row(missingMentionId), undefined);

    remove.run("700000000000009999");
    const savedMention = await f.standby.handle({ type: "event", message: combinedMessage(missingMentionId) });
    assert.deepEqual([savedMention.status, savedMention.body], [202, { accepted: true, duplicate: false }]);
    await f.drain();
    assert.ok(f.row(missingMentionId));
    assert.equal(f.row(`report:${missingMentionId}`)?.status, "pending");
    assert.equal(f.row(`report:${missingMentionId}`)?.due_at, T0 + 3_600_000);
  } finally {
    await f.drain();
    database.close();
  }
});

test("relay ingress strips excess unvalidated properties before storing in standby_events while preserving valid Discord fields", async () => {
  const f = standbyFixture();
  const env = { DISCORD_STANDBY: "on", DISCORD_MENTION_HOOK_SECRET: "synthetic-standby-hook-secret", DISCORD_GATEWAY: namespace(f) };
  const now = new Date(T0).toISOString();

  const validMessage = {
    id: A,
    guild_id: "200000000000000001",
    channel_id: "300000000000000001",
    author: { id: "400000000000000001", username: "Builder", global_name: "Guild Builder", bot: false },
    member: { nick: "Raid Builder" },
    content: "<@100000000000000001> hello",
    mentions: [{ id: "100000000000000001" }],
    webhook_id: "700000000000000001",
    has_attachments: true,
    type: 19,
    message_reference: {
      message_id: "500000000000000000",
      channel_id: "300000000000000001",
      guild_id: "200000000000000001",
    },
  };

  const release = f.hold();

  const envelopePayload = JSON.stringify({
    type: "event",
    message: {
      ...validMessage,
      unvalidated_secret: "must-be-stripped",
      nested_junk: { a: [1, 2, 3] },
      author: { ...validMessage.author, excess_author_field: "drop" },
      member: { ...validMessage.member, excess_member_field: "drop" },
      message_reference: { ...validMessage.message_reference, excess_ref_field: "drop" },
    },
  });

  const envelopeRes = await handleDiscordGatewayHook(await signedGateway("/hooks/discord-gateway", envelopePayload), env, now);

  assert.equal(envelopeRes.status, 202);
  const storedEnvelope = JSON.parse(String(f.row(A)?.payload));

  assert.deepEqual(storedEnvelope, validMessage);

  const bareValid = { ...validMessage, id: B };

  const barePayload = JSON.stringify({
    ...bareValid,
    unvalidated_bare_field: "must-be-stripped",
  });

  const bareRes = await handleDiscordGatewayHook(await signedGateway("/hooks/discord-gateway", barePayload), env, now);

  assert.equal(bareRes.status, 202);
  const storedBare = JSON.parse(String(f.row(B)?.payload));

  assert.deepEqual(storedBare, bareValid);
  release();
  await f.drain();
});
