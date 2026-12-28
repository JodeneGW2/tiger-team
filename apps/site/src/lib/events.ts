import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { DUNGEON_TIME_ZONE } from "@tiger/core/dungeon-run";

const EMPTY_STRINGS: readonly string[] = [];

const optionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  capacity: Schema.NullOr(Schema.Finite),
  emoji: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_STRINGS))),
  reminders: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});

const attendeeRoleSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("none") }),
  Schema.Struct({ mode: Schema.Literal("temporary") }),
  Schema.Struct({ mode: Schema.Literal("existing"), roleId: Schema.String }),
]);

const DEFAULT_ATTENDEE_ROLE = { mode: "none" } as const;

const attendeeSchema = Schema.Struct({
  memberId: Schema.String,
  displayName: Schema.String,
  optionId: Schema.String,
  status: Schema.Literals(["confirmed", "waiting"]),
  joinedAt: Schema.String,
  sequence: Schema.Finite,
});

const EMPTY_ATTENDEES: readonly (typeof attendeeSchema.Encoded)[] = [];

export const guildEventSchema = Schema.Struct({
  kind: Schema.Literals(["general", "dungeon", "battleground", "raid"]).pipe(Schema.withDecodingDefault(Effect.succeed("general" as const))),
  id: Schema.String,
  creatorId: Schema.String,
  organizerName: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  title: Schema.String,
  description: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  timeZone: Schema.String,
  channelId: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  capacity: Schema.NullOr(Schema.Finite),
  options: Schema.Array(optionSchema),
  reminderMinutes: Schema.Array(Schema.Finite),
  repeat: Schema.NullOr(Schema.Struct({ frequency: Schema.Literals(["daily", "weekly", "monthly"]), interval: Schema.Finite, count: Schema.Finite })),
  publishAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  signupClosesAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  requiredRoleIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_STRINGS))),
  attendeeRole: attendeeRoleSchema.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_ATTENDEE_ROLE))),
  createThread: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  unofficial: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  optional: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  reminderMessage: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  version: Schema.Finite,
  deliveryStatus: Schema.optional(Schema.Literals(["draft", "pending", "posted"])),
  cardPosted: Schema.optional(Schema.Boolean),
  cardUnconfirmed: Schema.optional(Schema.Boolean),
  seriesId: Schema.optional(Schema.String),
  attendees: Schema.Array(attendeeSchema).pipe(Schema.withDecodingDefault(Effect.succeed(EMPTY_ATTENDEES))),
});

export const eventSessionSchema = Schema.Struct({
  memberId: Schema.String,
  displayName: Schema.String,
  canManage: Schema.Boolean,
  csrfToken: Schema.String,
  canManageRosters: Schema.optional(Schema.Boolean),
  openRosters: Schema.optional(Schema.Boolean),
});

export const eventListSchema = Schema.Struct({
  events: Schema.Array(guildEventSchema),
  nextCursor: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

export const eventGoogleStatusSchema = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  autoSyncCalendarId: Schema.NullOr(Schema.String),
  disconnectPending: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export const eventBootstrapSchema = Schema.Struct({
  session: eventSessionSchema,
  events: Schema.Array(guildEventSchema),
  google: Schema.NullOr(eventGoogleStatusSchema),
  nextCursor: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const decodeInitialReply = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal(200), data: eventBootstrapSchema }));

export function eventInitialData(text: string): typeof eventBootstrapSchema.Type | null {
  if (text.trim() === "") return null;

  try {
    const reply = decodeInitialReply(JSON.parse(text));

    return reply.data;
  } catch { throw new Error("Events could not be loaded. Try again."); }
}

export const eventGoogleCalendarsSchema = Schema.Struct({ calendars: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) });

export type GuildEvent = typeof guildEventSchema.Type;

export function organizerName(event: GuildEvent): string | null {
  if (event.kind !== "raid") return null;

  const name = event.organizerName?.trim();

  if (name) return name;

  if (!event.unofficial) return null;

  return event.attendees.find(attendee => attendee.memberId === event.creatorId)?.displayName.trim() || null;
}

export function eventHasRoles(event: Pick<GuildEvent, "kind">): boolean {
  return event.kind === "dungeon" || event.kind === "raid";
}

export function eventChannelName(kind: string, unofficial = false, optional = false): "#official-raids" | "#optional-raids" | "#lfg" {
  return kind === "raid" ? unofficial || optional ? "#optional-raids" : "#official-raids" : "#lfg";
}

export function eventCanManage(event: GuildEvent, viewer: Pick<typeof eventSessionSchema.Type, "memberId" | "canManage"> | null): boolean {
  return viewer !== null && (viewer.canManage || (event.kind === "dungeon" || event.kind === "battleground" || event.kind === "raid" && event.unofficial) && event.creatorId === viewer.memberId);
}

export type EventMembership = "Organizer" | "Signed up" | "Waiting";

export function memberEvents(events: readonly GuildEvent[], memberId: string, now: string): { readonly event: GuildEvent; readonly membership: EventMembership }[] {
  return scheduleEvents(events, "upcoming", now).flatMap(event => {
    if (event.status !== "published") return [];
    const own = event.attendees.find(attendee => attendee.memberId === memberId);

    const membershipOf = () => {
      if (event.creatorId === memberId) return "Organizer";

      if (own === undefined) return null;

      return own.status === "waiting" ? "Waiting" : "Signed up";
    };

    const membership = membershipOf();

    return membership === null ? [] : [{ event, membership }];
  });
}

export function eventHeld(event: GuildEvent): boolean {
  return event.cardPosted !== true && (event.publishAt !== null || event.cardUnconfirmed === true || (event.kind === "raid" && !event.unofficial && !event.optional));
}

export function eventSettingsText(event: GuildEvent, format: (date: Date) => string): string {
  if (event.status === "cancelled") return `Reminders are off for this cancelled ${event.kind !== "general" ? "run" : "event"}.`;

  const unit = Match.value(event.repeat?.frequency).pipe(
    Match.when("daily", () => "day"),
    Match.when("monthly", () => "month"),
    Match.orElse(() => "week"),
  );

  const repeats = event.kind !== "general"
    ? event.seriesId === undefined ? "" : "Repeats every week. Each week has its own signup list."
    : event.repeat === null ? "" : `Repeats every ${event.repeat.interval === 1 ? unit : `${event.repeat.interval} ${unit}s`}, ${event.repeat.count} events.`;

  const reminders = event.reminderMinutes.length === 0 ? "" : `Reminders ${event.reminderMinutes.join(", ")} minutes before start.`;

  const publishingOf = () => {
    if (!eventHeld(event) || event.cardUnconfirmed === true) return "";

    if (event.kind === "raid" && !event.unofficial && !event.optional) return "The roster needs officer confirmation and posts no earlier than 48 hours before the raid.";

    return event.publishAt !== null ? `Posts in Discord ${format(new Date(event.publishAt))}.` : "";
  };

  const publishing = publishingOf();

  const closes = event.kind !== "general" ? "Signups close at the start." : `Signups close ${format(new Date(event.signupClosesAt ?? event.startsAt))}.`;

  const restrictions = event.kind === "general" && event.requiredRoleIds.length > 0 ? "Signup needs one of the selected guild roles." : "";

  return [repeats, reminders, publishing, closes, restrictions].filter(Boolean).join(" ");
}

export function eventStateLabel(event: GuildEvent, now: string): "Cancelled" | "Draft" | "Scheduled" | "Ended" | null {
  if (event.status === "cancelled") return "Cancelled";

  if (event.status === "draft") return "Draft";

  if (eventHeld(event)) return "Scheduled";

  return Date.parse(event.endsAt) <= Date.parse(now) ? "Ended" : null;
}

export type EventPeriod = "upcoming" | "past" | "drafts" | "scheduled";

export function scheduleEvents(events: readonly GuildEvent[], period: EventPeriod, now: string): GuildEvent[] {
  const instant = Date.parse(now);

  const kept = events.filter(event => Match.value(period).pipe(
    Match.when("drafts", () => event.status === "draft"),
    Match.when("scheduled", () => event.status === "published" && eventHeld(event) && Date.parse(event.endsAt) > instant),
    Match.orElse(() => event.status !== "draft" && (period === "past" ? Date.parse(event.endsAt) <= instant : Date.parse(event.endsAt) > instant)),
  ));

  return kept.sort((left, right) => Match.value(period).pipe(
    Match.when("past", () => right.startsAt.localeCompare(left.startsAt)),
    Match.when("scheduled", () => (left.publishAt ?? left.startsAt).localeCompare(right.publishAt ?? right.startsAt)),
    Match.orElse(() => left.startsAt.localeCompare(right.startsAt)),
  ));
}

export function eventSignupClosed(event: GuildEvent, now: string): boolean {
  return event.status !== "published" || eventHeld(event)
    || Date.parse(event.signupClosesAt ?? event.startsAt) <= Date.parse(now);
}

export function eventLocalTime(instant: string, timeZone: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone).toPlainDateTime().toString({ smallestUnit: "minute" });
}

export function eventInstant(localTime: string, timeZone: string): string {
  return Temporal.PlainDateTime.from(localTime).toZonedDateTime(timeZone, { disambiguation: "reject" }).toInstant().toString();
}

export function eventEditorStart(event: Pick<GuildEvent, "startsAt" | "timeZone"> | null, viewerTimeZone: string, now: string) {
  if (event !== null) return { timeZone: event.timeZone, localTime: eventLocalTime(event.startsAt, event.timeZone) };
  const start = Temporal.Instant.from(now).toZonedDateTimeISO(viewerTimeZone).add({ days: 1 }).with({ hour: 20, minute: 0, second: 0 });

  return { timeZone: viewerTimeZone, localTime: start.toPlainDateTime().toString({ smallestUnit: "minute" }) };
}

export function eventGuildTime(localTime: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: DUNGEON_TIME_ZONE, weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(eventInstant(localTime, timeZone)));
}

interface EventTimeParts { hour: string; minute: string; period: "AM" | "PM" }

export function eventTimeParts(time: string): EventTimeParts {
  const value = Temporal.PlainTime.from(time);

  return { hour: String(value.hour % 12 || 12), minute: String(value.minute).padStart(2, "0"), period: value.hour < 12 ? "AM" : "PM" };
}

export function eventTimeValue(hour: string, minute: string, period: string): string | null {
  if (!/^\d{1,2}$/u.test(hour) || !/^\d{1,2}$/u.test(minute) || period !== "AM" && period !== "PM") return null;
  const hours = Number(hour);
  const minutes = Number(minute);

  if (hours < 1 || hours > 12 || minutes > 59) return null;

  return `${String(hours % 12 + (period === "PM" ? 12 : 0)).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function calendarDates(month: string): { date: string; inMonth: boolean }[] {
  const first = Temporal.PlainYearMonth.from(month).toPlainDate({ day: 1 });
  const start = first.subtract({ days: first.dayOfWeek % 7 });
  const last = first.add({ months: 1 }).subtract({ days: 1 });
  const count = Math.ceil((first.dayOfWeek % 7 + last.day) / 7) * 7;

  return Array.from({ length: count }, (_, index) => {
    const date = start.add({ days: index });

    return { date: date.toString(), inMonth: date.month === first.month };
  });
}

export function moveEventMonth(month: string, change: number): string {
  return Temporal.PlainYearMonth.from(month).add({ months: change }).toString();
}

export function eventDate(instant: string, timeZone: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone).toPlainDate().toString();
}

export function calendarRuns(events: readonly GuildEvent[], timeZone: string) {
  const days = new Map<string, GuildEvent[]>();

  for (const event of events) {
    const date = eventDate(event.startsAt, timeZone);
    const runs = days.get(date);

    if (runs) runs.push(event);
    else days.set(date, [event]);
  }

  return days;
}

export function eventDayWord(instant: string, now: string, timeZone: string): "Today" | "Tomorrow" | null {
  const day = Temporal.PlainDate.from(eventDate(instant, timeZone));
  const today = Temporal.PlainDate.from(eventDate(now, timeZone));

  return day.equals(today) ? "Today" : day.equals(today.add({ days: 1 })) ? "Tomorrow" : null;
}

export function eventAccessWasLost(path: string, status: number): boolean {
  return status === 404 && /^(?:events|dungeons|battlegrounds|raids)\/[a-f0-9]{16}(?:\/(?:signup|publish|cancel|cancel-series))?$/u.test(path);
}

export function eventMonthLabel(month: string, locale?: string): string {
  return Temporal.PlainYearMonth.from(month).toPlainDate({ day: 1 }).toLocaleString(locale, { month: "long", year: "numeric" });
}

export function rosterAccessRecovery(status: number, surface: "activity" | "website") {
  const expired = status === 401;

  return {
    message: expired ? "Your session expired. Sign in again." : "Roster access changed. Reconnect to Events.",
    login: expired && surface === "website",
    retry: !expired || surface === "activity",
  };
}
