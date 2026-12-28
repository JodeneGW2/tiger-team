import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";

export function guildLocalDate(instant: string): string {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
}

export function guildLocalDateOrPrefix(instant: string): string {
  try {
    return guildLocalDate(instant);
  } catch {
    return instant.slice(0, 10);
  }
}
