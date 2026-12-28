import { SEAT_ROLES } from "@tiger/core/seat-board";
import * as Schema from "effect/Schema";

export const RosterSeat = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  group: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  role: Schema.Literals(SEAT_ROLES),
});

export type Seat = typeof RosterSeat.Type;

export const isSeatRole = Schema.is(RosterSeat.fields.role);

export const RosterSeats = Schema.Array(RosterSeat).check(Schema.isMaxLength(100));

export const RosterRevision = Schema.String.check(Schema.isMinCodePoints(64), Schema.isMaxCodePoints(64));
