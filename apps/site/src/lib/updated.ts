import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";

const format = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_TIME_ZONE, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

export function updatedText(template: string, iso: string | null | undefined): string | null {
  if (iso === null || iso === undefined) return null;
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) return null;

  return template.replace("{when}", `${format.format(date)} Central`);
}
