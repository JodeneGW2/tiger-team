import { dateLabel } from "./labels.ts";
import { guildLocalDateOrPrefix } from "./stores/guild-date.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";

export function raidLabel(raid: Pick<RaidCommandRecord, "starts_at" | "title" | "instance">): string {
  const day = guildLocalDateOrPrefix(raid.starts_at);
  const title = raid.title.length > 0 ? raid.title : raid.instance;

  return `${title} · ${dateLabel(day)}`;
}
