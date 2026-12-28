const WRITTEN = Date.parse("2026-09-23T00:00:00Z");

const SHIFT_DAYS = Math.max(0, Math.floor((Date.now() - WRITTEN) / 86_400_000));

export function day(date: string): string {
  const moved = new Date(`${date}T00:00:00Z`);

  moved.setUTCDate(moved.getUTCDate() + SHIFT_DAYS);

  return moved.toISOString().slice(0, 10);
}

export function shiftDates(text: string): string {
  return text.replace(/\b(20\d\d-\d\d-\d\d)/gu, (date) => day(date));
}

const MONTH_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric" });

function spoken(date: string): string {
  return MONTH_DAY.format(new Date(`${day(date)}T00:00:00Z`));
}

export const AWAY_TEXT = `${spoken("2026-09-23")} to ${spoken("2026-09-24")} for work`;
