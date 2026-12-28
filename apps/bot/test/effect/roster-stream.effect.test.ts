import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { streamRosterReply } from "../../src/events-roster-stream.ts";

it.effect("a partial reply arrives before completion and a denied turn sends no seats", () => Effect.gen(function*() {
  const end = Deferred.makeUnsafe<Response>();

  const response = yield* streamRosterReply(update => {
    update('{"reply":"First');
    update('{"reply":"First');
    update('{"reply":"First part","moves":[');

    return Deferred.await(end);
  });

  assert.ok(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  assert.equal((yield* Effect.promise(() => reader.read())).value, '{"delta":"First"}\n');
  assert.equal((yield* Effect.promise(() => reader.read())).value, '{"delta":" part"}\n');
  yield* Deferred.succeed(end, Response.json({ error: "Access lost" }, { status: 403 }));
  assert.equal((yield* Effect.promise(() => reader.read())).value, '{"status":403,"result":{"error":"Access lost"}}\n');
  assert.ok((yield* Effect.promise(() => reader.read())).done);
}));
