export const GUILD_TIME_ZONE = "America/Chicago";

export interface CalendarInstant {
  readonly epochNanoseconds: bigint;
}

export interface CalendarDate<I extends CalendarInstant = CalendarInstant> {
  readonly dayOfWeek: number;
  toZonedDateTime(item: { readonly timeZone: string; readonly plainTime: string }): { toInstant(): I };
}

export interface RaidWindow<I extends CalendarInstant = CalendarInstant> {
  readonly startsAt: I;
  readonly endsAt: I;
}

export function raidForDate<I extends CalendarInstant>(date: CalendarDate<I>): RaidWindow<I> | null {
  if (date.dayOfWeek !== 3 && date.dayOfWeek !== 7) {
    return null;
  }

  const startsAt = date.toZonedDateTime({
    timeZone: GUILD_TIME_ZONE,
    plainTime: "20:00",
  }).toInstant();

  const endsAt = date.toZonedDateTime({
    timeZone: GUILD_TIME_ZONE,
    plainTime: "22:00",
  }).toInstant();

  return { startsAt, endsAt };
}
