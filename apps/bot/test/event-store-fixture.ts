import assert from "node:assert/strict";
import { decodeEventInput, dungeonOptions } from "../src/events-domain.ts";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@tiger/core/d1-types";
import type { EventObjectStub } from "../src/events-object.ts";
import type { EventSignupChange } from "../src/events-signup-owner.ts";
import type { DischargedWithdrawalOutcome } from "@tiger/core/lifecycle/signup-obligation";
import { drainPendingSignupObligations } from "../src/events-signup-projection.ts";
import { run } from "./run-effect.ts";
import { type EventSql, EventStore, type SeededEventContext } from "../src/events-store.ts";

export function sqliteEventSql(database = new DatabaseSync(":memory:")): EventSql {
  let depth = 0;

  return {
    exec<Row extends { readonly [column: string]: string | number | null }>(query: string, ...bindings: (string | number | null)[]) {
      const statement = database.prepare(query);
      const rows = query.startsWith("SELECT") ? statement.all(...bindings) : (statement.run(...bindings), []);

      // SAFETY: EventStore owns each selected column; this adapter preserves the SQLite row values.
      return { toArray: () => rows as Row[] };
    },
    transactionSync<Result>(closure: () => Result): Result {
      const savepoint = `event_store_atomic_${++depth}`;

      database.exec(`SAVEPOINT ${savepoint}`);

      try {
        const result = closure();

        database.exec(`RELEASE SAVEPOINT ${savepoint}`);

        return result;
      } catch (error) {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw error;
      }
    },
  };
}

export async function runStoreSignupWithProjection(
  store: EventStore,
  db: D1Database,
  ...args: Parameters<EventObjectStub["signup"]>
): Promise<EventSignupChange> {
  const [memberId, displayName, optionId, now, roles = [], reason, options] = args;
  const seeded: SeededEventContext = options === undefined ? { updateRaidMarkers: true } : { ...options, updateRaidMarkers: true };
  const result = store.signup(memberId, displayName, optionId, now, roles, reason, seeded);

  if (options?.replayOnly === true || !("event" in result)) return result;

  if (!store.hasPendingSignupObligations()) return result;

  const discharged = new Map<number, DischargedWithdrawalOutcome>();

  await run(db, drainPendingSignupObligations(store, (decisionSeq, outcome) => {
    discharged.set(decisionSeq, outcome);
  }));

  if (options?.operation !== undefined) {
    const refreshed = store.peekSignupReplay(memberId, options.operation);

    if (refreshed !== null && "event" in refreshed) {
      const withdrawalOutcome = refreshed.receipt?.outcome === "applied" ? refreshed.receipt.withdrawalOutcome : undefined;

      return withdrawalOutcome === undefined
        ? { event: refreshed.event, receipt: refreshed.receipt, replayed: result.replayed === true }
        : { event: refreshed.event, receipt: refreshed.receipt, replayed: result.replayed === true, withdrawalOutcome };
    }
  }

  const outcome = result.decisionSeq === undefined ? undefined : discharged.get(result.decisionSeq);

  return outcome === undefined ? result : { ...result, withdrawalOutcome: outcome };
}

export type SeedKind = "battleground" | "dungeon" | "general" | "raid" | "unofficial_raid";

export interface SeedOptions {
  readonly kind?: SeedKind | undefined;
  readonly status?: "draft" | "published" | "cancelled" | undefined;
  readonly creatorId?: string | undefined;
  readonly publishAt?: string | null | undefined;
}

function seedInput(kind: SeedKind, status: "draft" | "published", publishAt: string | null) {
  const common = {
    startsAt: "2026-12-17T19:00:00.000Z",
    endsAt: "2026-12-17T22:00:00.000Z",
    timeZone: "UTC",
    channelId: "300000000000000001",
    status,
    requiredRoleIds: [],
  };

  if (kind === "general") {
    return { ...common, kind, title: "Synthetic Gathering", publishAt, options: [{ id: "attend", label: "Attend", capacity: 10 }] };
  }

  const group = { ...common, createThread: true, reminderMinutes: [] };

  if (kind === "battleground") {
    return { ...group, kind, title: "Synthetic Battleground", capacity: 15, options: [{ id: "player", label: "Player", capacity: null }] };
  }

  if (kind === "dungeon") {
    return { ...group, kind, title: "Synthetic Dungeon", capacity: 5, options: dungeonOptions };
  }

  return {
    ...group,
    kind: "raid",
    title: kind === "raid" ? "Synthetic Raid" : "Synthetic Member Raid",
    publishAt,
    capacity: 10,
    unofficial: kind === "unofficial_raid",
    options: [
      { id: "tank", label: "Tank", capacity: 2 },
      { id: "healer", label: "Healer", capacity: 3 },
      { id: "dps", label: "DPS", capacity: 5 },
    ],
  };
}

export function openEventStore(defaults: {
  readonly kind: SeedKind;
  readonly status: "draft" | "published" | "cancelled";
  readonly creator: (kind: SeedKind) => string;
}) {
  const db = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(db));
  const now = "2026-12-16T18:00:00.000Z";

  return {
    db,
    store,
    seed({ kind = defaults.kind, status = defaults.status, creatorId = defaults.creator(kind), publishAt = null }: SeedOptions = {}) {
      const input = seedInput(kind, status === "draft" ? "draft" : "published", publishAt);
      const created = store.create("0123456789abcdef", decodeEventInput(input), creatorId, now);

      assert.ok("event" in created, "synthetic event must be created");

      if (status !== "cancelled") return created.event;

      const cancelled = store.transition("cancelled", now, created.event.version);

      assert.ok("event" in cancelled, "synthetic event must cancel");

      return cancelled.event;
    },
    current() {
      const snapshot = store.read();

      assert.ok(snapshot !== null, "synthetic event must exist");

      return snapshot;
    },
  };
}
