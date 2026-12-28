import { Temporal } from "@js-temporal/polyfill";

export function validTimeZone(timeZone: string): boolean {
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(timeZone);

    return true;
  } catch {
    return false;
  }
}
