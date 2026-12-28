import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { strictParameters, trimmedCodePoints, trimmedRange, trimmedResult } from "./effect-parameters.ts";

export const EventId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u));

export const isEventId = Schema.is(EventId);

export const EventKind = Schema.Literals(["general", "dungeon", "battleground", "raid"]);

export const EventVersion = Schema.Int.check(Schema.isGreaterThan(0));

export const EventStatus = Schema.Literals(["draft", "published", "cancelled"]);

const versioned = { eventId: EventId, version: EventVersion };

const localDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

const localTime = Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/u));

const startFields = {
  date: localDate,
  time: localTime,
  timeZone: Schema.optionalKey(Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(64))),
  durationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 1_440 }))),
};

const eventKind = Schema.Literals(["dungeon", "battleground", "raid", "event"]);

const eventTitle = trimmedCodePoints(1, 120);

const eventNotes = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(Schema.isMaxCodePoints(2_000), trimmedResult),
  SchemaTransformation.trim(),
));

const groupLimit = Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })));

const optionLabel = trimmedCodePoints(1, 60);

const raidSize = Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 40 }));

const raidPlaces = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

const raidRoles = Schema.Struct({ tanks: raidPlaces, healers: raidPlaces, dps: raidPlaces });

const signupOption = Schema.Struct({
  label: optionLabel,
  capacity: Schema.optionalKey(groupLimit),
});

const uniqueOptionLabels = Schema.makeFilter<readonly (typeof signupOption.Type)[]>(
  options => new Set(options.map(option => option.label.toLowerCase())).size === options.length,
  { message: "Each signup option needs its own label.", toJsonSchema: () => [{}, true] as const },
);

const signupOptions = Schema.Array(signupOption).check(Schema.isMinLength(1), Schema.isMaxLength(4), uniqueOptionLabels);

export const EventPeriod = Schema.Literals(["upcoming", "past", "drafts", "scheduled"]);

export const ListInput = Schema.Struct({
  period: Schema.optionalKey(EventPeriod),
});

export const RescheduleInput = Schema.Struct({ ...versioned, ...startFields });

export const EditInput = Schema.Struct({
  ...versioned,
  postDate: Schema.optionalKey(localDate),
  postTime: Schema.optionalKey(localTime),
  postNow: Schema.optionalKey(Schema.Literal(true)),
  title: Schema.optionalKey(eventTitle),
  notes: Schema.optionalKey(eventNotes),
  groupLimit: Schema.optionalKey(groupLimit),
  roles: Schema.optionalKey(Schema.Array(Schema.Struct({
    label: optionLabel,
    capacity: groupLimit,
  })).check(Schema.isMinLength(1), Schema.isMaxLength(4))),
  raidSize: Schema.optionalKey(raidSize),
  raidRoles: Schema.optionalKey(raidRoles),
  kind: Schema.optionalKey(eventKind),
  official: Schema.optionalKey(Schema.Boolean),
  optional: Schema.optionalKey(Schema.Boolean),
});

export const CancelInput = Schema.Struct(versioned);

export const DeleteInput = Schema.Struct({ ...versioned, confirm: Schema.optionalKey(Schema.Boolean) });

const joinOption = trimmedRange(1, 60);

const joinWithdraw = Schema.Boolean;

const runRaidId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999 }));

const joinState = Schema.Literals(["in", "out"]);

const joinCharacterId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999_999 }));

const cancelReason = trimmedRange(1, 200);

export const EventCancelRunInput = Schema.Struct({
  eventId: EventId,
  version: EventVersion,
  reason: Schema.optionalKey(cancelReason),
});

export const RaidCancelRunInput = Schema.Struct({
  raid: runRaidId,
  reason: cancelReason,
});

export const CancelRunInput = Schema.Union([EventCancelRunInput, RaidCancelRunInput]);

export const CANCEL_RUN_FIELDS = {
  eventId: "The eventId from guild_runs. Use with version, and with reason for official raids. Do not mix with raid.",
  version: "The version from guild_runs. Use only with eventId.",
  raid: "The raid id from raid_schedule. Use with reason. Do not mix with eventId or version.",
  reason: "The reason members see (1 to 200 characters). Required with raid, and required with eventId for official raids. Posted to #raid once unless the raid is held.",
} as const;

const CancelRunParameters = Schema.Struct({
  eventId: Schema.optionalKey(EventId.annotate({ description: CANCEL_RUN_FIELDS.eventId })),
  version: Schema.optionalKey(EventVersion.annotate({ description: CANCEL_RUN_FIELDS.version })),
  raid: Schema.optionalKey(runRaidId.annotate({ description: CANCEL_RUN_FIELDS.raid })),
  reason: Schema.optionalKey(cancelReason.annotate({ description: CANCEL_RUN_FIELDS.reason })),
});

export const CANCEL_RUN_PARAMETERS = strictParameters(CancelRunParameters);

export const EventJoinInput = Schema.Struct({
  eventId: EventId,
  option: Schema.optionalKey(joinOption),
  withdraw: Schema.optionalKey(joinWithdraw),
}).check(Schema.makeFilter(data => !(data.withdraw === true && data.option !== undefined)));

export const RaidJoinInput = Schema.Struct({
  raid: runRaidId,
  state: joinState,
  characterId: Schema.optionalKey(joinCharacterId),
});

export const JoinInput = Schema.Union([EventJoinInput, RaidJoinInput]);

export const JOIN_RUN_FIELDS = {
  eventId: "The eventId from guild_runs.",
  option: "The role or option label to join, for example Tank, Healer, DPS, Player or a guild event option. Leave out for an event with one option. Use only with eventId.",
  withdraw: "true to take the caller off the run. Do not give option with it. Use only with eventId.",
  raid: "The raid id from raid_schedule or my_signups. Do not mix with eventId, option or withdraw.",
  state: "in to sign up, out to withdraw. Use only with raid.",
  characterId: "Only with raid and state in: the id of one of the caller's own active characters from my_characters. Leave out for the main.",
} as const;

const JoinParameters = Schema.Struct({
  eventId: Schema.optionalKey(EventId.annotate({ description: JOIN_RUN_FIELDS.eventId })),
  option: Schema.optionalKey(joinOption.annotate({ description: JOIN_RUN_FIELDS.option })),
  withdraw: Schema.optionalKey(joinWithdraw.annotate({ description: JOIN_RUN_FIELDS.withdraw })),
  raid: Schema.optionalKey(runRaidId.annotate({ description: JOIN_RUN_FIELDS.raid })),
  state: Schema.optionalKey(joinState.annotate({ description: JOIN_RUN_FIELDS.state })),
  characterId: Schema.optionalKey(joinCharacterId.annotate({ description: JOIN_RUN_FIELDS.characterId })),
});

export const JOIN_RUN_PARAMETERS = strictParameters(JoinParameters);

export const SeriesInput = Schema.Struct({ eventId: EventId });

export const CreateInput = Schema.Struct({
  kind: eventKind,
  title: eventTitle,
  notes: Schema.optionalKey(eventNotes),
  ...startFields,
  postDate: Schema.optionalKey(localDate),
  postTime: Schema.optionalKey(localTime),
  groupLimit: Schema.optionalKey(groupLimit),
  reminder: Schema.optionalKey(Schema.Boolean),
  channel: Schema.optionalKey(trimmedCodePoints(1, 100)),
  signupOptions: Schema.optionalKey(signupOptions),
  thread: Schema.optionalKey(Schema.Boolean),
  raidSize: Schema.optionalKey(raidSize),
  raidRoles: Schema.optionalKey(raidRoles),
  official: Schema.optionalKey(Schema.Boolean),
  optional: Schema.optionalKey(Schema.Boolean),
  repeatWeekly: Schema.optionalKey(Schema.Boolean),
  repeatUntil: Schema.optionalKey(localDate),
});

export type ListInput = typeof ListInput.Type;

export type RescheduleInput = typeof RescheduleInput.Type;

export type EditInput = typeof EditInput.Type;

export type CancelInput = typeof CancelInput.Type;

export type EventCancelRunInput = typeof EventCancelRunInput.Type;

export type RaidCancelRunInput = typeof RaidCancelRunInput.Type;

export type CancelRunInput = typeof CancelRunInput.Type;

export type DeleteInput = typeof DeleteInput.Type;

export type EventJoinInput = typeof EventJoinInput.Type;

export type RaidJoinInput = typeof RaidJoinInput.Type;

export type JoinInput = typeof JoinInput.Type;

export type SeriesInput = typeof SeriesInput.Type;

export type CreateInput = typeof CreateInput.Type;
