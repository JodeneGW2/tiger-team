import { validTimeZone } from "../stores/time-zone.ts";
import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { ZoneSource } from "../stores/reminder-store.ts";

export const MAX_YEARS_AHEAD = 1;

export interface Zone {
  readonly id: string;
  readonly source: ZoneSource;
}

export function pickZone(given: string | undefined, saved: string | null): Zone | null {
  if (given !== undefined && given.trim() !== "") return validTimeZone(given.trim()) ? { id: given.trim(), source: "given" } : null;

  if (saved !== null && validTimeZone(saved)) return { id: saved, source: "saved" };

  return { id: GUILD_TIME_ZONE, source: "default" };
}

const LOCAL = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/u;

const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/iu;

const RELATIVE = /^(?:in\s+)?((?:\d+\s*(?:weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m)\s*(?:,\s*|and\s+|&\s*)?)+)$/iu;

const PART = /(\d+)\s*(weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m)/giu;

export const WHEN_HELP = "Give `when` as a local date and time like `2026-11-12 20:00` (24-hour), or as a relative time like `in 2 hours` or `in 3 days`.";

export type When =
  | { readonly ok: true; readonly due: Temporal.ZonedDateTime }
  | { readonly ok: false; readonly error: string };

export function resolveWhen(when: string, zone: string, now: string): When {
  const text = when.trim();
  const start = Temporal.Instant.from(now).toZonedDateTimeISO(zone);

  try {
    if (WITH_OFFSET.test(text)) return { ok: true, due: Temporal.Instant.from(text).toZonedDateTimeISO(zone) };
    const local = LOCAL.exec(text);

    if (local !== null) {
      const [, year, month, day, hour, minute] = local.map(Number);

      return { ok: true, due: Temporal.PlainDateTime.from({ year: year ?? 0, month: month ?? 0, day: day ?? 0, hour: hour ?? 0, minute: minute ?? 0 }, { overflow: "reject" }).toZonedDateTime(zone, { disambiguation: "compatible" }) };
    }

    const relative = RELATIVE.exec(text);

    if (relative !== null) {
      let weeks = 0;
      let days = 0;
      let hours = 0;
      let minutes = 0;

      for (const part of (relative[1] ?? "").matchAll(PART)) {
        const amount = Number(part[1]);
        const unit = (part[2] ?? "").toLowerCase();

        if (unit.startsWith("w")) weeks += amount;
        else if (unit.startsWith("d")) days += amount;
        else if (unit.startsWith("h")) hours += amount;
        else minutes += amount;
      }

      if (weeks > 60 || days > 400 || hours > 10_000 || minutes > 600_000) return { ok: false, error: "That is too far ahead. A reminder can be at most one year away." };

      return { ok: true, due: start.add({ weeks, days }).add({ hours, minutes }) };
    }
  } catch {
    return { ok: false, error: `That date or time does not exist. ${WHEN_HELP}` };
  }

  return { ok: false, error: WHEN_HELP };
}

export function rangeError(due: Temporal.ZonedDateTime, now: string, zone: string): string | null {
  const start = Temporal.Instant.from(now).toZonedDateTimeISO(zone);

  if (Temporal.ZonedDateTime.compare(due, start) <= 0) return "That time is already past. Nothing was saved. Ask the member for a time in the future.";

  if (Temporal.ZonedDateTime.compare(due, start.add({ years: MAX_YEARS_AHEAD })) > 0) return "That is more than a year away. Nothing was saved. A reminder can be at most one year ahead.";

  return null;
}

export function dueLabel(dueAt: string, zone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(dueAt));
}
