import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";

const eventAttemptSchema = Schema.Struct({ id: Schema.String, memberId: Schema.String, version: positiveInt, series: Schema.Boolean });

const decodeEventAttempt = Schema.decodeUnknownOption(eventAttemptSchema);

type EventAttempt = typeof eventAttemptSchema.Type;

export function eventVersionBody(version: number, series = false): string {
  return JSON.stringify(series ? {} : { expectedVersion: version });
}

export type AttemptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function eventAttempts(kind: "cancellation" | "publication", storage?: AttemptStorage) {
  const key = `events-${kind}-attempt`;
  let pending: EventAttempt | null = null;

  function clear(): void {
    pending = null;

    try { storage?.removeItem(key); }
    catch {}
  }

  try {
    const saved = storage?.getItem(key);

    if (saved) pending = Option.getOrNull(decodeEventAttempt(JSON.parse(saved)));
  } catch { clear(); }

  return {
    save(choice: EventAttempt): void {
      pending = choice;

      try { storage?.setItem(key, JSON.stringify(choice)); }
      catch {}
    },
    clear,
    checkMember(memberId: string): void {
      if (pending !== null && pending.memberId !== memberId) clear();
    },
    forEvent(id: string, memberId: string): EventAttempt | null {
      if (pending !== null && (pending.id !== id || pending.memberId !== memberId)) clear();

      return pending;
    },
  };
}
