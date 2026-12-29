import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { relayClaimSchema, relayEventSchema, relayLeaseSchema, relayReleaseSchema } from "@tiger/core/relay-ingress";
import { ACK_FRESH_MS, IngressLease, LEASE_RENEW_MS } from "../src/ingress.ts";

const relayRequestSchema = Schema.Union([relayEventSchema, relayClaimSchema, relayLeaseSchema, relayReleaseSchema]);

type RelayRequest = typeof relayRequestSchema.Type;

const decodeRelayRequest = (body: string): RelayRequest =>
  Schema.decodeUnknownSync(Schema.fromJsonString(relayRequestSchema))(body, { onExcessProperty: "error" });

function fixture() {
  const clock = { now: 1_000_000, ack: 1_000_000 };
  const sent: RelayRequest[] = [];
  const answers: (number | Error)[] = [];
  let generation = 1;

  const lease = new IngressLease({ now: () => clock.now, lastAck: () => clock.ack, post: async body => {
    const parsed = decodeRelayRequest(body);
    sent.push(parsed);
    const answer = answers.shift();

    if (answer instanceof Error) throw answer;

    if (answer !== undefined) return new Response(answer === 200 ? JSON.stringify({ generation }) : null, { status: answer });

    return parsed.type === "claim" ? Response.json({ generation: generation++ }) : Response.json({ ok: true });
  } });

  return { lease, clock, sent, answers };
}

const spooledMessage = { id: "500000000000000001", channel_id: "300000000000000001", content: "hi", author: { id: "400000000000000001", username: "Builder" }, mentions: [] };

const spooled = JSON.stringify(spooledMessage);

test("an old spool file goes to the ingress inside an envelope, unchanged", async () => {
  const f = fixture();
  assert.equal(await f.lease.send(spooled), "sent");
  assert.deepEqual(f.sent[0], { type: "event", message: spooledMessage });
});

test("a valid spooled message strips excess unvalidated properties and preserves valid Discord fields, while malformed JSON and invalid payloads fall back to legacy", async () => {
  const f = fixture();

  const fullMessage = {
    id: "500000000000000001",
    guild_id: "200000000000000001",
    channel_id: "300000000000000001",
    content: "<@100000000000000001> hi",
    type: 19,
    author: { id: "400000000000000001", username: "Builder", global_name: "Guild Builder", bot: false },
    member: { nick: "Raid Builder" },
    mentions: [{ id: "100000000000000001" }],
    webhook_id: "700000000000000001",
    has_attachments: true,
    message_reference: {
      message_id: "500000000000000000",
      channel_id: "300000000000000001",
      guild_id: "200000000000000001",
    },
  };

  const extended = { ...fullMessage, extra: { nested: [1, "two"], flag: true }, custom_tag: "drop-me" };

  assert.equal(await f.lease.send(JSON.stringify(extended)), "sent");
  assert.deepEqual(f.sent[0], { type: "event", message: fullMessage });

  const sentCount = f.sent.length;

  for (const invalid of [
    "{not json",
    "null",
    "[]",
    JSON.stringify({ content: "missing id" }),
    JSON.stringify({ id: "500000000000000001" }),
    JSON.stringify({ id: 123456789 }),
    JSON.stringify({ id: "12345" }),
    JSON.stringify({ id: "50000000000000000a" }),
  ]) {
    assert.equal(await f.lease.send(invalid), "legacy", invalid);
  }

  assert.equal(f.sent.length, sentCount, "invalid spooled payloads are never posted");
  assert.equal(await f.lease.renew(), "skipped", "invalid spooled payloads mark ingress unhealthy until a valid event is sent");
});

test("an ingress that is off, old or failing sends the file to the mention hook, as before", async () => {
  const f = fixture();
  f.answers.push(404, 500, new Error("network"));

  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal(await f.lease.send(spooled), "legacy");
  assert.equal(await f.lease.send(spooled), "sent");
});

test("the lease is renewed only with a recent Discord answer and an accepted last event", async () => {
  assert.equal(LEASE_RENEW_MS, 30_000);
  const f = fixture();
  assert.equal(await f.lease.renew(), "renewed");
  assert.deepEqual(f.sent.map(item => item.type), ["claim", "lease"]);
  assert.deepEqual(f.sent[1], { type: "lease", generation: 1 });

  f.clock.now += ACK_FRESH_MS + 1;
  assert.equal(await f.lease.renew(), "skipped", "no Discord answer for a minute: the lease lapses by itself");
  f.clock.ack = f.clock.now;
  assert.equal(await f.lease.renew(), "renewed");

  f.answers.push(503);
  assert.equal(await f.lease.send(spooled), "legacy");
  const before = f.sent.length;
  assert.equal(await f.lease.renew(), "skipped", "the last event was not accepted");
  assert.equal(f.sent.length, before, "nothing is sent while the ingress fails");
  assert.equal(await f.lease.send(spooled), "sent");
  assert.equal(await f.lease.renew(), "renewed");
});

test("an event that the route refuses with 404 stops renewal until an event is accepted", async () => {
  const f = fixture();
  assert.equal(await f.lease.send(spooled), "sent");
  assert.equal(await f.lease.renew(), "renewed");

  f.answers.push(404);
  assert.equal(await f.lease.send(spooled), "legacy");
  const before = f.sent.length;
  assert.equal(await f.lease.renew(), "skipped", "the last event was refused, so the lease is not renewed");
  assert.equal(f.sent.length, before);

  assert.equal(await f.lease.send(spooled), "sent");
  assert.equal(await f.lease.renew(), "renewed");
});

test("a newer relay process fences this one, which then stops renewing", async () => {
  const f = fixture();
  assert.equal(await f.lease.renew(), "renewed");
  f.answers.push(409);
  assert.equal(await f.lease.renew(), "fenced");
  const before = f.sent.length;
  assert.equal(await f.lease.renew(), "fenced");
  await f.lease.release();
  assert.equal(f.sent.length, before, "a fenced process sends neither a renewal nor a release");
  assert.equal(await f.lease.send(spooled), "sent", "it still delivers events");
});

test("a clean stop releases the lease; a missing ingress is not an error", async () => {
  const f = fixture();
  await f.lease.renew();
  await f.lease.release();
  assert.deepEqual(f.sent.at(-1), { type: "release", generation: 1 });

  const off = fixture();
  off.answers.push(404);
  assert.equal(await off.lease.renew(), "disabled");
  await off.lease.release();
  assert.equal(off.sent.length, 1, "no claim, so no release");
});

test("status-only ingress calls cancel unused response bodies while successful claims decode generation", async () => {
  const cancelled: string[] = [];

  const queue: Array<{ readonly label: string; readonly status: number; readonly body?: string }> = [
    { label: "event-ok", status: 202 },
    { label: "event-fail", status: 503 },
    { label: "claim-disabled", status: 404 },
    { label: "claim-fail", status: 500 },
    { label: "claim-ok", status: 200, body: JSON.stringify({ generation: 7 }) },
    { label: "lease-ok", status: 200 },
    { label: "lease-disabled", status: 404 },
    { label: "lease-fail", status: 503 },
    { label: "release-ok", status: 200 },
    { label: "lease-fenced", status: 409 },
  ];

  const lease = new IngressLease({
    now: () => 1_000_000,
    lastAck: () => 1_000_000,
    post: async () => {
      const next = queue.shift();
      assert.ok(next !== undefined);

      if (next.body !== undefined) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(next.body));
            controller.close();
          },
          cancel() { cancelled.push(next.label); },
        }), { status: next.status, headers: { "Content-Type": "application/json" } });
      }

      return new Response(new ReadableStream({
        cancel() { cancelled.push(next.label); },
      }), { status: next.status });
    },
  });

  assert.equal(await lease.send(spooled), "sent");
  assert.equal(await lease.send(spooled), "legacy");
  assert.equal(await lease.renew(), "disabled");
  assert.equal(await lease.renew(), "failed");
  assert.equal(await lease.renew(), "skipped");

  queue.unshift({ label: "event-recover", status: 202 });
  assert.equal(await lease.send(spooled), "sent");
  assert.equal(await lease.renew(), "renewed");
  assert.equal(await lease.renew(), "disabled");
  assert.equal(await lease.renew(), "failed");
  await lease.release();
  assert.equal(await lease.renew(), "fenced");

  assert.deepEqual(cancelled, [
    "event-ok",
    "event-fail",
    "claim-disabled",
    "claim-fail",
    "event-recover",
    "lease-ok",
    "lease-disabled",
    "lease-fail",
    "release-ok",
    "lease-fenced",
  ]);
});
