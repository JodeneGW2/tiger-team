import type { OwnerRefusalStatus } from "./event-refusal.ts";
import * as Schema from "effect/Schema";

export const EditOperation = Schema.Struct({
  id: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(160)),
  digest: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(128)),
});

export type EditOperation = typeof EditOperation.Type;

const validOperation = Schema.is(EditOperation);

export function validEditOperation(source: string, operation: EditOperation): boolean {
  return validOperation(operation)
    && operation.id.startsWith(`${source}:`)
    && operation.id.length > source.length + 1;
}

export interface EditReceipt {
  readonly outcome: "applied";
  readonly eventId: string;
  readonly eventVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeZone: string;
}

interface SavedEdit<Event> {
  readonly event: Event;
  readonly receipt?: EditReceipt | undefined;
  readonly replayed?: boolean | undefined;
}

export type EditConflict = "key_conflict";

export type EditResult<Event> = SavedEdit<Event> | {
  readonly error: string;
  readonly status: OwnerRefusalStatus;
  readonly conflict?: EditConflict | undefined;
};

export function editReceiptError(
  action: "Edit" | "Reschedule",
  eventId: string,
  saved: SavedEdit<{ readonly id: string }>,
  requireReplay: boolean,
): Error | null {
  if (requireReplay && (saved.replayed !== true || saved.receipt === undefined)) {
    return new Error(`${action} owner returned a non-replayed decision for peekOperation.`);
  }

  if (saved.event.id !== eventId) return new Error(`${action} owner returned a decision for a different event.`);

  if (saved.replayed === true && saved.receipt === undefined) return new Error(`${action} owner returned a replay without a receipt.`);

  if (saved.receipt !== undefined && saved.receipt.eventId !== eventId) return new Error(`${action} owner returned a receipt for a different event.`);

  return null;
}
