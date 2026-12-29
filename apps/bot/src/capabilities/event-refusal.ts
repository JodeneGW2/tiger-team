import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { EventId } from "./events-inputs.ts";

export const OwnerRefusalStatus = Schema.Literals([400, 403, 404, 409, 410]);

export type OwnerRefusalStatus = typeof OwnerRefusalStatus.Type;

export const EventRefusalStatus = Schema.Literals([400, 401, 403, 404, 409, 410]);

export type EventRefusalStatus = typeof EventRefusalStatus.Type;

export const EventRefusalReason = Schema.Literals([
  "invalid",
  "unauthorized",
  "not_allowed",
  "not_found",
  "conflict",
  "stale",
  "gone",
]);

export const EventEditRefusalReason = Schema.Literals([
  "invalid",
  "unauthorized",
  "not_allowed",
  "not_found",
  "conflict",
  "key_conflict",
  "stale",
  "gone",
]);

export const ownerReasons = { 400: "invalid", 403: "not_allowed", 404: "not_found", 409: "conflict", 410: "gone" } as const;

export function ownerRefusalReason(status: OwnerRefusalStatus, message: string) {
  return status === 409 && message.startsWith("This event changed.") ? "stale" : ownerReasons[status];
}

export function eventFailure<Source extends Schema.Top, Reason extends Schema.Top>(source: Source, reason: Reason) {
  const fields = { eventId: EventId, source };

  return Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("refused"), ...fields, reason, status: EventRefusalStatus, message: Schema.String }),
    Schema.Struct({ outcome: Schema.Literal("unavailable_evidence"), ...fields, message: Schema.String }),
    Schema.Struct({ outcome: Schema.Literal("unknown_commit"), ...fields, message: Schema.String }),
  ]);
}

export function refuse<Source extends string, Status extends number, Reason extends string>(eventId: string, source: Source, status: Status, reason: Reason, message: string) {
  return Effect.fail({ outcome: "refused" as const, eventId, source, reason, status, message });
}

export function failSourceRefusal<Source extends string, Status extends number, Reason extends string>(
  source: Source,
  status: Status,
  reason: Reason,
  message: string,
) {
  return Effect.fail({ outcome: "refused" as const, source, reason, status, message });
}

export function failSourceUnavailable<Source extends string, Reason extends string>(
  source: Source,
  reason: Reason,
  message: string,
) {
  return Effect.fail({ outcome: "unavailable_evidence" as const, source, reason, message });
}

export function failRefusal<Fields extends Record<string, unknown>, Status extends number, Reason extends string>(
  fields: Fields,
  status: Status,
  reason: Reason,
  message: string,
) {
  return Effect.fail({ outcome: "refused" as const, ...fields, reason, status, message });
}

export function failUnavailable<Fields extends Record<string, unknown>>(
  fields: Fields,
  message: string,
) {
  return Effect.fail({ outcome: "unavailable_evidence" as const, ...fields, message });
}

export function refuseOwnerEdit<Source extends string>(
  eventId: string,
  source: Source,
  failure: { readonly status: OwnerRefusalStatus; readonly error: string; readonly conflict?: "key_conflict" | undefined },
) {
  if (failure.conflict === "key_conflict") {
    return refuse(eventId, source, 409 as const, "key_conflict" as const, failure.error);
  }

  return refuse(eventId, source, failure.status, ownerRefusalReason(failure.status, failure.error), failure.error);
}

export function assertActor(memberId: string): Effect.Effect<void> {
  return memberId.trim() === "" ? Effect.die(new Error("Authorization returned an empty memberId.")) : Effect.void;
}

export function assertEventSnapshot(
  eventId: string,
  authorized: {
    readonly actor: { readonly memberId: string };
    readonly event: { readonly id: string; readonly channelId?: string | undefined };
    readonly channel?: { readonly id: string } | undefined;
  },
  requireChannel = false,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* assertActor(authorized.actor.memberId);

    if (authorized.event.id !== eventId) {
      return yield* Effect.die(new Error("Authorization returned a snapshot for a different event."));
    }

    if (authorized.channel === undefined ? requireChannel : authorized.channel.id !== authorized.event.channelId) {
      return yield* Effect.die(new Error("Authorization returned a channel for a different event."));
    }
  });
}
