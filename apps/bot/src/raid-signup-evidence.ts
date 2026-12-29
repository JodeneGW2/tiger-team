import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type D1Failed } from "./stores/d1.ts";
import { RosterStore } from "./stores/roster-store.ts";

import { gameNames } from "@tiger/core/game-name";

export const SIGNUP_CHANGE_LIMIT = 50;

export const receiptSource = Schema.Literals(["raid_card", "command", "reminder", "chat", "website", "activity", "addon"]);

export type WithdrawSource = typeof receiptSource.Type;

const decodeReceiptSourceOption = Schema.decodeUnknownOption(receiptSource);

export function recordWithdrawal(raidId: number, memberId: string, now: string, source: WithdrawSource): Effect.Effect<void, never, RosterStore> {
  return Effect.flatMap(RosterStore, store => store.recordWithdrawal(raidId, memberId, now, source)).pipe(
    Effect.catch(() => Effect.sync(() => {
      console.warn(JSON.stringify({
        event: "raid_signup_withdrawal_failed",
        operation: "roster.recordWithdrawal",
        failure: "storage",
      }));
    })),
  );
}

const outRow = Schema.Struct({
  display_name: Schema.String,
  departed: Schema.Finite,
  character_name: Schema.NullOr(Schema.String),
  member_id: Schema.String,
  updated_at: Schema.String,
  omitted: Schema.Finite,
  away: Schema.Finite,
  receipt: Schema.NullOr(Schema.String),
});

const decodeOutRows = Schema.decodeUnknownSync(Schema.Array(outRow));

const decodeSeatRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  member_id: Schema.String,
  character_name: Schema.String,
  role: Schema.String,
  seat_kind: Schema.Literals(["main", "reserve"]),
  confirmed_at: Schema.String,
})));

export type SignupOutSource = "roster_omitted" | "away_notice" | typeof receiptSource.Type | "unknown";

export interface SignupChange extends ReturnType<typeof gameNames> {
  readonly outAt: string;
  readonly leftGuild?: true;
  readonly source: SignupOutSource;
  readonly latestSeat?: { readonly seat: "main" | "reserve"; readonly role: string; readonly character: string; readonly confirmedAt: string };
}

function sourceOf(row: typeof outRow.Type): SignupOutSource {
  const receipt = decodeReceiptSourceOption(row.receipt);
  const matches: SignupOutSource[] = [];

  if (row.omitted === 1) matches.push("roster_omitted");

  if (row.away === 1) matches.push("away_notice");

  if (Option.isSome(receipt)) matches.push(receipt.value);

  return matches.length === 1 ? matches[0] ?? "unknown" : "unknown";
}

export function readSignupChanges(raidId: number, localDate: string): Effect.Effect<{ readonly changes: readonly SignupChange[]; readonly truncated: boolean }, D1Failed, RosterStore> {
  return Effect.gen(function* () {
    const store = yield* RosterStore;
    const outs = yield* store.listOutSignups(raidId, localDate, SIGNUP_CHANGE_LIMIT + 1);

    const rows = decodeOutRows(outs);

    if (rows.length === 0) return { changes: [], truncated: false };

    const seats = yield* store.listLatestConfirmedSeatsForOuts(raidId);

    const seatOf = new Map(decodeSeatRows(seats).map(seat => [seat.member_id, seat]));

    const changes = rows.slice(0, SIGNUP_CHANGE_LIMIT).map((row): SignupChange => {
      const seat = seatOf.get(row.member_id);
      const details = { ...gameNames(row.display_name, row.character_name), outAt: row.updated_at, source: sourceOf(row) };

      const base: SignupChange = row.departed ? { ...details, leftGuild: true } : details;

      return seat === undefined ? base : { ...base, latestSeat: { seat: seat.seat_kind, role: seat.role, character: seat.character_name, confirmedAt: seat.confirmed_at } };
    });

    return { changes, truncated: rows.length > SIGNUP_CHANGE_LIMIT };
  });
}
