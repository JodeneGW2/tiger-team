export const GUILD_ZONE = "America/Chicago";

export const FIRST_RAID_DATE = "2026-12-09";

const RAID_WEEKDAYS: readonly number[] = [0, 3];

const START_HOUR = 20;

const END_HOUR = 22;

const HOUR_MS = 3_600_000;

const guildDateFormat = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

const guildHourFormat = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_ZONE, hour: "2-digit", hourCycle: "h23" });

const longDateFormat = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });

export interface RaidNight {
  readonly date: string;
  readonly startsAt: Date;
  readonly first: boolean;
}

export function guildDate(instant: Date): string {
  const part = (type: "year" | "month" | "day"): string => guildDateFormat.formatToParts(instant).find(entry => entry.type === type)?.value ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
}

function guildInstant(date: string, hour: number): Date {
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  const daylight = new Date(midnightUtc + (hour + 5) * HOUR_MS);

  return Number(guildHourFormat.format(daylight)) === hour ? daylight : new Date(midnightUtc + (hour + 6) * HOUR_MS);
}

export function nextRaidNight(now: Date, firstDate: string = FIRST_RAID_DATE): RaidNight | null {
  const today = guildDate(now);
  const day = new Date(`${today < firstDate ? firstDate : today}T00:00:00Z`);

  for (let step = 0; step < 8; step += 1) {
    const date = day.toISOString().slice(0, 10);

    if (RAID_WEEKDAYS.includes(day.getUTCDay()) && guildInstant(date, END_HOUR).getTime() > now.getTime()) {
      return { date, startsAt: guildInstant(date, START_HOUR), first: date === firstDate };
    }

    day.setUTCDate(day.getUTCDate() + 1);
  }

  return null;
}

export function longDate(date: string): string {
  return longDateFormat.format(new Date(`${date}T00:00:00Z`));
}

export function localStart(startsAt: Date, zone?: string): string | null {
  const day = (timeZone: string | undefined): string => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(startsAt);
  const time = (timeZone: string | undefined): string => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(startsAt).replace(/\s+/gu, " ").toLowerCase();

  if (day(zone) !== day(GUILD_ZONE)) return `${day(zone)} ${time(zone)}`;

  return time(zone) === time(GUILD_ZONE) ? null : time(zone);
}

