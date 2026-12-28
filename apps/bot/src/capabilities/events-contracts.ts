import * as Schema from "effect/Schema";
import { RaidRef } from "./raid-common.ts";

const Count = Schema.Finite;

const Signup = Schema.Struct({ role: Schema.String, status: Schema.Literals(["confirmed", "waiting"]) });

export const RunView = Schema.Struct({
  eventId: Schema.String,
  version: Count,
  kind: Schema.Literals(["general", "dungeon", "battleground", "raid"]),
  title: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  startsAt: Schema.String,
  endsAt: Schema.String,
  timeZone: Schema.String,
  organizerTime: Schema.String,
  discordStart: Schema.String,
  discordEnd: Schema.String,
  organizer: Schema.String,
  canReschedule: Schema.Boolean,
  canCancel: Schema.Boolean,
  canDelete: Schema.Boolean,
  canPublish: Schema.Boolean,
  signupsOpen: Schema.Boolean,
  held: Schema.Boolean,
  postsAt: Schema.NullOr(Schema.Struct({ discordTime: Schema.String, organizerTime: Schema.String, posted: Schema.Boolean })),
  yourSignup: Schema.NullOr(Signup),
  repeatsWeekly: Schema.Boolean,
  official: Schema.NullOr(Schema.Boolean),
  optional: Schema.NullOr(Schema.Boolean),
  groupLimit: Schema.NullOr(Count),
  roles: Schema.Array(Schema.Struct({ label: Schema.String, capacity: Schema.NullOr(Count) })),
  notes: Schema.String,
  confirmed: Count,
  waiting: Count,
});

export type RunView = typeof RunView.Type;

export const Listing = Schema.Struct({ runs: Schema.Array(RunView), more: Schema.Boolean });

export type Listing = typeof Listing.Type;

export const Changed = Schema.Struct({ outcome: Schema.Literals(["rescheduled", "edited", "cancelled", "series_cancelled", "published", "deleted"]), run: RunView });

export type Changed = typeof Changed.Type;

export const EventCancelled = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("cancelled"),
    run: RunView,
    raid: Schema.optionalKey(RaidRef),
    noticeQueued: Schema.optionalKey(Schema.Boolean),
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    outcome: Schema.Literal("unchanged"),
    run: RunView,
    message: Schema.String,
  }),
]);

export type EventCancelled = typeof EventCancelled.Type;

export const RaidCancelled = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("unchanged"), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("cancelled"), raid: RaidRef, noticeQueued: Schema.Boolean, message: Schema.String }),
]);

export type RaidCancelled = typeof RaidCancelled.Type;

export const Cancelled = Schema.Union([EventCancelled, RaidCancelled]);

export type Cancelled = typeof Cancelled.Type;

export const EventJoined = Schema.Struct({ outcome: Schema.Literals(["withdrawn", "unchanged", "confirmed", "waiting"]), signup: Schema.NullOr(Signup), message: Schema.String, run: RunView });

export type EventJoined = typeof EventJoined.Type;

export const RaidJoined = Schema.Struct({
  outcome: Schema.Literals(["withdrawn", "signed", "unchanged"]),
  raid: Schema.String,
  character: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  placement: Schema.optionalKey(Schema.Literals(["confirmed", "waiting"])),
  previous: Schema.optionalKey(Schema.NullOr(Schema.Struct({ state: Schema.String }))),
  message: Schema.String,
});

export type RaidJoined = typeof RaidJoined.Type;

export const Joined = Schema.Union([EventJoined, RaidJoined]);

export type Joined = typeof Joined.Type;

export const Created = Schema.Struct({ outcome: Schema.Literal("created"), where: Schema.String, run: RunView });

export type Created = typeof Created.Type;

export const Refusal = Schema.Struct({ error: Schema.String });

export type Refusal = typeof Refusal.Type;

export const JoinRefusal = Schema.Struct({ outcome: Schema.optionalKey(Schema.Literal("refused")), error: Schema.String });

export type JoinRefusal = typeof JoinRefusal.Type;
