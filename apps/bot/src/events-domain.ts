import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ISO_DATETIME_OFFSET_PATTERN, positiveInt, strictFields } from "@tiger/core/schema";
import { RAID_ROLE_DEFAULTS } from "@tiger/core/dungeon-run";
import { Snowflake } from "./capabilities/discord-id.ts";

const optionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,12}$/u));

const capacity = Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })));

const instant = Schema.String.check(Schema.isPattern(ISO_DATETIME_OFFSET_PATTERN)).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: value => new Date(value).toISOString(),
      encode: value => value,
    }),
  ),
);

const trimmedString = (min: number, max: number) => Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max)),
    SchemaTransformation.trim(),
  ),
);

const trimmedOptionalEmpty = (max: number) => Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isMaxLength(max)),
    SchemaTransformation.trim(),
  ),
);

const emojiText = trimmedString(1, 64).check(
  Schema.makeFilter(
    value => /^<a?:[A-Za-z0-9_]+:\d{17,20}>$/u.test(value) || /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(value),
    { message: "Choose a Unicode or Discord emoji." },
  ),
);

export const eventOptionSchema = Schema.Struct({
  id: optionId,
  label: trimmedString(1, 60),
  capacity,
  emoji: Schema.NullOr(emojiText).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Snowflake).check(Schema.isMaxLength(20)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  reminders: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});

export type EventOption = typeof eventOptionSchema.Type;

export const dungeonOptions = [
  { id: "tank", label: "Tank", capacity: 1 },
  { id: "healer", label: "Healer", capacity: 1 },
  { id: "dps", label: "DPS", capacity: 3 },
] as const;

export function roleOptions(places: { readonly tank: number; readonly healer: number; readonly dps: number }) {
  return dungeonOptions.map(option => ({ ...option, capacity: places[option.id] }));
}

function fixedRunSettings(value: { readonly status: string; readonly options: readonly EventOption[]; readonly requiredRoleIds: readonly string[]; readonly attendeeRole: { readonly mode: string }; readonly createThread: boolean; readonly autoDelete: boolean; readonly publishAt: string | null; readonly signupClosesAt: string | null; readonly repeat: object | null; readonly reminderMessage: string; readonly reminderMinutes: readonly number[] }): boolean {
  return value.status === "published" && value.options.every(option => option.emoji === null && option.requiredRoleIds.length === 0 && option.reminders)
    && value.requiredRoleIds.length === 0 && value.attendeeRole.mode === "none" && value.createThread && !value.autoDelete
    && value.signupClosesAt === null && value.repeat === null && value.reminderMessage === ""
    && (value.reminderMinutes.length === 0 || value.reminderMinutes.length === 1 && value.reminderMinutes[0] === 30);
}

export const eventRepeatRule = Schema.NullOr(Schema.Struct({
  frequency: Schema.Literals(["daily", "weekly", "monthly"]),
  interval: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  count: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 52 })),
}));

export const eventInputFields = {
  kind: Schema.Literals(["general", "dungeon", "battleground", "raid"]).pipe(Schema.withDecodingDefault(Effect.succeed("general" as const))),
  title: trimmedString(1, 120),
  description: trimmedOptionalEmpty(2000).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  startsAt: instant,
  endsAt: instant,
  timeZone: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
    Schema.makeFilter(value => {
      try {
        Temporal.Now.zonedDateTimeISO(value);

        return true;
      } catch {
        return false;
      }
    }),
  ),
  channelId: Snowflake,
  status: Schema.Literals(["draft", "published"]).pipe(Schema.withDecodingDefault(Effect.succeed("draft" as const))),
  capacity: capacity.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  options: Schema.Array(eventOptionSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
    Schema.makeFilter(options => new Set(options.map(option => option.id)).size === options.length),
  ),
  reminderMinutes: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_080 }))).check(
    Schema.isMaxLength(5),
    Schema.makeFilter(values => new Set(values).size === values.length),
  ).pipe(Schema.withDecodingDefault(Effect.sync(() => [15]))),
  publishAt: Schema.NullOr(instant).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  signupClosesAt: Schema.NullOr(instant).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Snowflake).check(Schema.isMaxLength(20)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  attendeeRole: Schema.Union([
    Schema.Struct({ mode: Schema.Literal("none") }),
    Schema.Struct({ mode: Schema.Literal("existing"), roleId: Snowflake }),
    Schema.Struct({ mode: Schema.Literal("temporary") }),
  ]).pipe(Schema.withDecodingDefault(Effect.sync(() => ({ mode: "none" as const })))),
  createThread: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  reminderMessage: trimmedOptionalEmpty(1000).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  repeat: eventRepeatRule.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  unofficial: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  optional: Schema.optionalKey(Schema.Boolean),
};

const eventInputBase = Schema.Struct(eventInputFields);

export const eventInputSchema = eventInputBase.pipe(
  Schema.decodeTo(
    Schema.toType(eventInputBase),
    SchemaTransformation.transform({
      decode: value => ({ ...value, createThread: value.kind !== "general" || value.createThread }),
      encode: value => value,
    }),
  ),
  Schema.check(
    Schema.makeFilter(
      value => value.kind !== "dungeon" || fixedRunSettings(value) && value.publishAt === null && value.capacity === 5
        && value.options.length === 3 && value.options.every((option, index) => option.id === dungeonOptions[index]?.id && option.label === dungeonOptions[index].label && option.capacity === dungeonOptions[index].capacity),
      { message: "Dungeon runs use one tank, one healer and three DPS places." },
    ),
    Schema.makeFilter(
      value => value.kind !== "battleground" || fixedRunSettings(value) && value.publishAt === null && (value.capacity === null || value.capacity <= 40)
        && value.options.length === 1 && value.options[0]?.id === "player" && value.options[0].label === "Player" && value.options[0].capacity === null,
      { message: "Battleground runs use one player list and an optional group limit up to 40." },
    ),
    Schema.makeFilter(
      value => value.kind !== "raid" || fixedRunSettings(value) && value.capacity !== null
        && (value.unofficial ? value.capacity >= 10 && value.capacity <= 40 && value.options.slice(0, 2).every(option => (option.capacity ?? 0) >= 1) : value.capacity in RAID_ROLE_DEFAULTS)
        && value.options.length === 3 && value.options.every((option, index) => option.id === dungeonOptions[index]?.id && option.label === dungeonOptions[index].label)
        && value.options.reduce((sum, option) => sum + (option.capacity ?? Number.NaN), 0) === value.capacity,
      { message: "Raids have 10, 20 or 40 places (a member raid group 10 to 40, with a tank and a healer), and the tank, healer and DPS places must add up to that size." },
    ),
    Schema.makeFilter(value => !value.unofficial || value.kind === "raid", { message: "Only a raid can be unofficial." }),
    Schema.makeFilter(value => !value.optional || value.kind === "raid" && !value.unofficial, { message: "Only an official raid can be optional." }),
    Schema.makeFilter(value => Date.parse(value.endsAt) > Date.parse(value.startsAt), { message: "End time must follow start time." }),
    Schema.makeFilter(value => value.publishAt === null || Date.parse(value.publishAt) < Date.parse(value.startsAt), { message: "Post time must precede the event." }),
    Schema.makeFilter(value => value.signupClosesAt === null || Date.parse(value.signupClosesAt) <= Date.parse(value.endsAt), { message: "Signup deadline must not follow the event end." }),
  ),
);

export type EventInput = typeof eventInputSchema.Type;

export type EventInputEncoded = typeof eventInputSchema.Encoded;

export const decodeEventInput = Schema.decodeUnknownSync(eventInputSchema, strictFields);

export const decodeEventInputOption = Schema.decodeUnknownOption(eventInputSchema, strictFields);

export const decodeEventInputStripped = Schema.decodeUnknownSync(eventInputSchema);

export const decodeEventInputStrippedOption = Schema.decodeUnknownOption(eventInputSchema);

export interface EventAttendee {
  readonly memberId: string;
  readonly displayName: string;
  readonly optionId: string;
  readonly status: "confirmed" | "waiting";
  readonly joinedAt: string;
  readonly sequence: number;
  readonly seat?: "main" | "reserve" | undefined;
}

export interface GuildEvent extends Omit<EventInput, "status"> {
  readonly id: string;
  readonly status: "draft" | "published" | "cancelled";
  readonly creatorId: string;
  readonly organizerName?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
  readonly attendees: readonly EventAttendee[];
  readonly attendeeRoleId?: string;
  readonly seriesId?: string;
  readonly deliveryStatus?: "draft" | "pending" | "posted";
  readonly cardPosted?: boolean;
  readonly cardUnconfirmed?: boolean;
}

export type EventRemoval = { readonly removed: true } | { readonly error: string; readonly status: 404 | 409 };

export type EventChange = { readonly event: GuildEvent } | { readonly error: string; readonly status: 400 | 403 | 404 | 409 | 410 };

export function editedPostTime(event: GuildEvent, next: Pick<GuildEvent, "kind" | "unofficial" | "optional" | "startsAt">): string | null {
  if (event.cardPosted) return event.publishAt;

  if (eventAwaitsRoster(next)) return new Date(rosterPostTime(next.startsAt)).toISOString();

  return eventAwaitsRoster(event) ? null : event.publishAt;
}

export function rosterPostTime(startsAt: string): number {
  return Date.parse(startsAt) - 48 * 3_600_000;
}

export function withDefaultPostTime(input: EventInput): EventInput {
  if (!eventAwaitsRoster(input)) return input;

  return { ...input, publishAt: new Date(rosterPostTime(input.startsAt)).toISOString() };
}

export function eventAwaitsRoster(event: Pick<GuildEvent, "kind" | "unofficial" | "optional">): boolean {
  return event.kind === "raid" && !event.unofficial && event.optional !== true;
}

export function eventOccurrences(input: EventInput): readonly EventInput[] {
  if (input.repeat === null) return [withDefaultPostTime(input)];
  const local = (value: string) => Temporal.Instant.from(value).toZonedDateTimeISO(input.timeZone).toPlainDateTime();
  const start = local(input.startsAt);

  return Array.from({ length: input.repeat.count }, (_, index) => {
    const shifted = start.add(repeatDuration(input, index));

    const instantAt = (value: string) => shifted.add(start.until(local(value), { largestUnit: "days" }))
      .toZonedDateTime(input.timeZone, { disambiguation: "reject" }).toInstant().toString();

    const occurrence = { ...input, startsAt: instantAt(input.startsAt), endsAt: instantAt(input.endsAt),
      publishAt: input.publishAt === null ? null : instantAt(input.publishAt),
      signupClosesAt: input.signupClosesAt === null ? null : instantAt(input.signupClosesAt) };

    decodeEventInput(occurrence);

    return withDefaultPostTime(occurrence);
  });
}

export function weeklyOccurrence(input: EventInput, index: number): EventInput {
  const first = Temporal.Instant.from(input.startsAt);
  const start = first.toZonedDateTimeISO(input.timeZone).toPlainDateTime().add({ weeks: index }).toZonedDateTime(input.timeZone, { disambiguation: "compatible" }).toInstant();

  return withDefaultPostTime(decodeEventInput({ ...input, publishAt: index === 0 ? input.publishAt : null, startsAt: start.toString(), endsAt: start.add(first.until(Temporal.Instant.from(input.endsAt))).toString() }));
}

function repeatDuration(input: EventInput, index: number): { readonly days?: number; readonly weeks?: number; readonly months?: number } {
  const amount = index * (input.repeat?.interval ?? 1);

  return Match.value(input.repeat?.frequency).pipe(
    Match.when("daily", () => ({ days: amount })),
    Match.when("monthly", () => ({ months: amount })),
    Match.orElse(() => ({ weeks: amount })),
  );
}

export function eventSignupAllowed(event: GuildEvent, optionId: string, roles: readonly string[]): boolean {
  const option = event.options.find(item => item.id === optionId);
  const matches = (required: readonly string[]) => required.length === 0 || required.some(id => roles.includes(id));

  return option !== undefined && matches(event.requiredRoleIds) && matches(option.requiredRoleIds);
}

export function eventHeld(event: GuildEvent): boolean {
  return event.cardPosted !== true && (event.publishAt !== null || event.cardUnconfirmed === true || eventAwaitsRoster(event));
}

export function eventVisibleTo(event: GuildEvent, canManage: boolean): boolean {
  return canManage || event.status !== "draft" && !eventHeld(event);
}

export function eventSignupOpen(event: GuildEvent, now: string): boolean {
  return event.status === "published" && !eventHeld(event)
    && Date.parse(now) < Date.parse(event.signupClosesAt ?? event.startsAt) && Date.parse(now) < Date.parse(event.endsAt);
}

function unseat(attendee: EventAttendee): EventAttendee {
  if (attendee.seat === undefined) return attendee;
  const { seat: _seat, ...rest } = attendee;

  return rest;
}

function allocated(event: GuildEvent, attendees: readonly EventAttendee[]): readonly EventAttendee[] {
  const ordered = [...attendees].sort((a, b) => a.sequence - b.sequence);
  const useSeats = eventAwaitsRoster(event);
  const mains = useSeats ? ordered.filter(attendee => attendee.seat === "main" && event.options.some(item => item.id === attendee.optionId)) : [];
  let total = mains.length;
  const counts = new Map<string, number>();

  for (const { optionId } of mains) counts.set(optionId, (counts.get(optionId) ?? 0) + 1);

  return ordered.map(attendee => {
    if (mains.includes(attendee)) return { ...attendee, status: "confirmed" };
    const option = event.options.find(item => item.id === attendee.optionId);
    const count = counts.get(attendee.optionId) ?? 0;

    const available = (!useSeats || attendee.seat !== "reserve") && option !== undefined && (event.capacity === null || total < event.capacity)
      && (event.unofficial || option.capacity === null || count < option.capacity);

    if (available) { total++; counts.set(attendee.optionId, count + 1); }

    return { ...attendee, status: available ? "confirmed" : "waiting" };
  });
}

export interface RosterSeat {
  readonly kind: "main" | "reserve";
  readonly role: string;
}

export function raidEventRole(role: string): "tank" | "healer" | "dps" {
  return role === "tank" || role === "healer" ? role : "dps";
}

export function seatRoster(event: GuildEvent, seats: ReadonlyMap<string, RosterSeat>, now: string): GuildEvent {
  const useSeats = eventAwaitsRoster(event);

  const seated = event.attendees.map(attendee => {
    const seat = useSeats ? seats.get(attendee.memberId) : undefined;

    return seat === undefined ? unseat(attendee) : { ...attendee, seat: seat.kind, optionId: raidEventRole(seat.role) };
  });

  const attendees = allocated(event, seated);
  const same = attendees.length === event.attendees.length && attendees.every((attendee, index) => JSON.stringify(attendee) === JSON.stringify(event.attendees[index]));

  return same ? event : { ...event, version: event.version + 1, updatedAt: now, attendees };
}

export type SignupRemovalReason = "departure" | "reconcile";

export function changeEventSignup(event: GuildEvent, memberId: string, displayName: string, choice: string | null, now: string, roles: readonly string[] = [], reason?: SignupRemovalReason, replaceReply?: string): EventChange {
  const departure = reason === "departure" && choice === null && event.kind === "raid" && event.status === "published"
    && !event.unofficial && !eventHeld(event) && Date.parse(now) < Date.parse(event.endsAt);

  const reconcile = reason === "reconcile" && choice === null && event.kind === "raid" && event.status === "published"
    && !event.unofficial && Date.parse(now) < Date.parse(event.endsAt);

  if (!departure && !reconcile && !eventSignupOpen(event, now)) return { error: "Signups are closed.", status: 409 };

  if (choice !== null && !event.options.some(option => option.id === choice)) return { error: "Choose an event option.", status: 400 };

  if (choice !== null && !eventSignupAllowed(event, choice, roles)) return { error: "Your Discord roles do not permit this signup option.", status: 403 };
  const previous = event.attendees.find(attendee => attendee.memberId === memberId);

  if (previous?.optionId === choice && previous.joinedAt !== replaceReply || previous === undefined && choice === null) return { event };
  const useSeats = eventAwaitsRoster(event);
  const attendees: EventAttendee[] = [];

  for (const attendee of event.attendees) {
    if (attendee.memberId === memberId) continue;
    attendees.push(useSeats ? attendee : unseat(attendee));
  }

  if (choice !== null) {
    if (attendees.length >= 500) return { error: "The signup list is full.", status: 409 };
    attendees.push({ memberId, displayName, optionId: choice, status: "waiting", joinedAt: now,
      sequence: Math.max(0, ...event.attendees.map(attendee => attendee.sequence)) + 1 });
  }

  return { event: { ...event, version: event.version + 1, updatedAt: now, attendees: allocated(event, attendees) } };
}

export function editGuildEvent(event: GuildEvent, input: EventInput, expectedVersion: number, now: string): EventChange {
  if (event.version !== expectedVersion) return { error: "This event changed. Reload it before saving.", status: 409 };

  if (event.status === "cancelled" || Date.parse(event.startsAt) <= Date.parse(now)) return { error: "This event cannot be changed.", status: 409 };

  if (input.channelId !== event.channelId || input.status !== event.status) return { error: "Use the publish or cancel action. The event channel cannot change.", status: 400 };
  const lost = event.attendees.filter(attendee => !input.options.some(option => option.id === attendee.optionId));

  if (lost.length > 0 && input.kind === event.kind) return { error: "An option with signups cannot be removed.", status: 409 };
  const merged = { ...event, ...input, version: event.version + 1, updatedAt: now };
  const updated = merged.kind === "raid" && !merged.unofficial ? merged : { ...merged, optional: false };
  const home = input.options.find(option => option.id === "dps") ?? input.options[0];

  const unseated = !eventAwaitsRoster(updated);

  const attendees = event.attendees.map(attendee => {
    const moved = lost.includes(attendee) ? { ...attendee, optionId: home?.id ?? attendee.optionId } : attendee;

    return unseated ? unseat(moved) : moved;
  });

  return { event: { ...updated, attendees: allocated(updated, attendees) } };
}

export const eventSnapshotFields = {
  ...eventInputFields,
  id: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  creatorId: Schema.String,
  deliveryStatus: Schema.optional(Schema.Literals(["draft", "pending", "posted"])),
  cardPosted: Schema.optional(Schema.Boolean),
  seriesId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u))),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  version: positiveInt,
  attendees: Schema.Array(Schema.Struct({
    memberId: Schema.String,
    displayName: Schema.String,
    optionId: Schema.String,
    status: Schema.Literals(["confirmed", "waiting"]),
    joinedAt: Schema.String,
    sequence: Schema.Int,
    seat: Schema.optional(Schema.Literals(["main", "reserve"])),
  })),
};

const eventSnapshotBase = Schema.Struct(eventSnapshotFields);

export const eventSnapshotSchema = eventSnapshotBase.pipe(
  Schema.decodeTo(
    Schema.toType(eventSnapshotBase),
    SchemaTransformation.transform({
      decode: value => ({ ...value, createThread: value.kind !== "general" || value.createThread }),
      encode: value => value,
    }),
  ),
);

export const decodeEventSnapshot = Schema.decodeUnknownSync(eventSnapshotSchema);
