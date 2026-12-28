import { type DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { LeaseLost } from "./capabilities/lease.ts";
import { D1Failed } from "./stores/d1.ts";
import { DeliveryStore } from "./stores/delivery-store.ts";
import { storeFailure } from "./store-effects.ts";

import { readJson } from "./channel-context.ts";
import { adminDiscord } from "./discord-admin-http.ts";

const MAX_PAGES = 5;

const PAGE = 100;

const decodeListed = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  id: Schema.String,
  author: Schema.Struct({ id: Schema.String }),
  content: Schema.String,
  message_reference: Schema.optional(Schema.NullOr(Schema.Struct({ message_id: Schema.optional(Schema.String) }))),
})));

export interface DeliveryEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
}

export interface DeliverySlot {
  readonly run: string;
  readonly slot: number;
  readonly channel: string;
  readonly reference: string;
  readonly content?: string;
  readonly owner?: string | undefined;
}

export function recordPosted(slot: DeliverySlot, id: string): Effect.Effect<void, D1Failed, DeliveryStore> {
  return Effect.flatMap(DeliveryStore, store => store.recordPosted(slot.run, slot.slot, id, new Date().toISOString(), slot.owner ?? null)).pipe(
    Effect.flatMap(recorded => recorded ? Effect.void : Effect.fail(new D1Failed({ operation: "bot-delivery.recordPosted", cause: new LeaseLost("The lease of the run was taken.") }))),
  );
}

function findPosted<R>(env: DeliveryEnv, transport: DiscordFetch<R>, slot: DeliverySlot): Effect.Effect<string | null, Error, R> {
  return Effect.gen(function* () {
    let cursor = slot.reference;

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = yield* adminDiscord(env, transport, `/channels/${slot.channel}/messages?after=${cursor}&limit=${PAGE}`);
      const messages = decodeListed(yield* readJson(response));

      const found = messages.find(message => message.author.id === env.DISCORD_APPLICATION_ID && message.message_reference?.message_id === slot.reference
        && (slot.content === undefined || message.content === slot.content));

      if (found !== undefined) return found.id;

      if (messages.length < PAGE) return null;
      cursor = messages.reduce((newest, message) => BigInt(message.id) > BigInt(newest) ? message.id : newest, cursor);
    }

    return yield* Effect.fail(new Error("The earlier post cannot be found or ruled out"));
  });
}

export function postedMessage<R>(env: DeliveryEnv, transport: DiscordFetch<R>, slot: DeliverySlot): Effect.Effect<string | null, D1Failed, DeliveryStore | R> {
  return Effect.gen(function* () {
    const store = yield* DeliveryStore;
    const id = yield* store.readSavedId(slot.run, slot.slot);

    if (id !== null) return id;
    const started = yield* store.hasStarted(slot.run, slot.slot);

    if (!started) return null;

    const found = yield* findPosted(env, transport, slot).pipe(Effect.mapError(cause => new D1Failed({ operation: "bot-delivery.findPosted", cause })));

    if (found !== null) yield* recordPosted(slot, found);

    return found;
  });
}

export function createPost<R>(slot: DeliverySlot, create: () => Effect.Effect<string, D1Failed, R>): Effect.Effect<string, D1Failed, DeliveryStore | R> {
  return Effect.gen(function* () {
    yield* Effect.flatMap(DeliveryStore, store => store.recordStarted(slot.run, slot.slot, new Date().toISOString()));

    const id = yield* create().pipe(Effect.catchCause(cause => Effect.fail(new D1Failed({ operation: "bot-delivery.create", cause: storeFailure(cause) }))));

    yield* recordPosted(slot, id);

    return id;
  });
}

export function deliverOnce<R, RT>(env: DeliveryEnv, transport: DiscordFetch<RT>, slot: DeliverySlot, create: () => Effect.Effect<string, D1Failed, R>): Effect.Effect<string, D1Failed, DeliveryStore | R | RT> {
  return Effect.flatMap(postedMessage(env, transport, slot), found =>
    found !== null ? Effect.succeed(found) : createPost(slot, create));
}
