import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { CHANNEL_BYTE_BUDGET, CHANNEL_SCOPE, type ChannelReadReply, type ChannelReadStore } from "../src/capabilities/channel-reads.ts";
import type { Stop } from "../src/capabilities/contract.ts";

export function singleChannelRead(): ChannelReadStore {
  let pending: Deferred.Deferred<ChannelReadReply, Stop> | undefined;

  return {
    run: (_callId, _query, execute) => Effect.gen(function* () {
      if (pending) return { kind: "saved" as const, reply: yield* Deferred.await(pending) };
      pending = yield* Deferred.make<ChannelReadReply, Stop>();

      const read = Effect.map(execute(), (outcome): ChannelReadReply => outcome.kind === "reply"
        ? outcome.reply
        : { messages: outcome.pick(new Set(), CHANNEL_BYTE_BUDGET).selected, scope: CHANNEL_SCOPE, limited: true });

      yield* Deferred.complete(pending, read);

      return { kind: "fresh" as const, reply: yield* Deferred.await(pending) };
    }),
  };
}
