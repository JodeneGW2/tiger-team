import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { attachStream, attachStreamDispose } from "../src/events.ts";
import { streamRosterReply } from "../src/events-roster-stream.ts";
import { runPure, withDeferredTestLayer } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const hangs = (order: string[]) => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { order.push("producer stopped"); })));

test("cancelling a stream stops its producer before the entry is disposed", async () => {
  const order: string[] = [];
  const response = await runPure(streamRosterReply(() => hangs(order)));

  assert.ok(response.body);
  await attachStreamDispose(response.body, async () => { order.push("entry disposed"); }).cancel();
  assert.deepEqual(order, ["producer stopped", "entry disposed"]);
});

test("cancelling during the first read stops the producer before the entry is disposed", async () => {
  const order: string[] = [];
  const response = await runPure(streamRosterReply(() => hangs(order)));

  assert.ok(response.body);
  const reader = attachStreamDispose(response.body, async () => { order.push("entry disposed"); }).getReader();
  const first = reader.read();

  await reader.cancel();
  assert.equal((await first).done, true);
  assert.deepEqual(order, ["producer stopped", "entry disposed"]);
});

test("cancelling during the first read waits for a slow producer cleanup before the entry is disposed", async () => {
  const order: string[] = [];
  const slow = Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep("30 millis").pipe(Effect.andThen(Effect.sync(() => { order.push("producer stopped"); })))));
  const response = await runPure(streamRosterReply(() => slow));

  assert.ok(response.body);
  const reader = attachStreamDispose(response.body, async () => { order.push("entry disposed"); }).getReader();
  const first = reader.read();

  await runPure(Effect.sleep("10 millis"));
  await reader.cancel();
  await first;
  assert.deepEqual(order, ["producer stopped", "entry disposed"]);
});

test("a stream that cannot be attached disposes the entry once and fails", async () => {
  let disposed = 0;
  const response = new Response("body");

  assert.ok(response.body);
  response.body.getReader();

  const dispose = async () => { disposed += 1; };

  await assert.rejects(attachStream(response, response.body, () => dispose), TypeError);
  assert.equal(disposed, 1);
});

test("an entry whose stream setup fails after the hand-off still closes its runtime once", async t => {
  const tracker = trackAllStores(t);
  const response = new Response("body");

  assert.ok(response.body);
  response.body.getReader();
  const body = response.body;

  await assert.rejects(withDeferredTestLayer(() => Layer.empty, { waitUntil() {} }, async (stores, _context, handoff) => {
    await stores(Effect.sync(() => undefined));

    return attachStream(response, body, handoff);
  }), TypeError);
  assert.equal(tracker.disposes, 1);
});
