import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";

const NEWS_DAY_CLOSE = Temporal.PlainTime.from({ hour: 17, minute: 50 });

const NEWS_POST_DELAY_MS = 10 * 60_000;

export interface NewsDay {
  readonly day: string;
  readonly start: string;
  readonly end: string;
}

function closing(date: Temporal.PlainDate): NewsDay {
  const at = (plain: Temporal.PlainDate) => plain.toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: NEWS_DAY_CLOSE }).toInstant().toString();

  return { day: date.toString(), start: at(date.subtract({ days: 1 })), end: at(date) };
}

export function newsDayOf(instant: string): NewsDay {
  const local = Temporal.Instant.from(instant).toZonedDateTimeISO(GUILD_TIME_ZONE);

  return closing(Temporal.PlainTime.compare(local.toPlainTime(), NEWS_DAY_CLOSE) >= 0 ? local.toPlainDate().add({ days: 1 }) : local.toPlainDate());
}

export function newsDayClosingOn(day: string): NewsDay {
  return closing(Temporal.PlainDate.from(day));
}

export function newsPostAt(day: NewsDay): number {
  return Date.parse(day.end) + NEWS_POST_DELAY_MS;
}

export function closedNewsDays(now: string, count: number): readonly NewsDay[] {
  const days: NewsDay[] = [];
  let probe = newsDayOf(now);

  while (days.length < count) {
    probe = newsDayOf(Temporal.Instant.from(probe.start).subtract({ milliseconds: 1 }).toString());
    days.push(probe);
  }

  return days;
}

const NEWS_CLOSE_GRACE_MS = 60_000;

export function itemNewsDay(item: { readonly published_at: string; readonly created_at: string }): NewsDay {
  const published = newsDayOf(item.published_at);

  return Date.parse(item.created_at) >= Date.parse(published.end) + NEWS_CLOSE_GRACE_MS ? newsDayOf(item.created_at) : published;
}

export type NewsSource = "wowhead" | "icy-veins" | "foreverchanges";

export const SOURCE_NAMES: Readonly<Record<NewsSource, string>> = {
  "wowhead": "Wowhead",
  "icy-veins": "Icy Veins",
  "foreverchanges": "ForeverChanges",
};

export function itemSource(id: string): NewsSource {
  if (id.startsWith("icy-")) return "icy-veins";

  return id.startsWith("fc-") ? "foreverchanges" : "wowhead";
}

const MAINTENANCE = /\b(?:maintenance|downtime|servers?\s+(?:are\s+|is\s+)?(?:down|offline)|(?:server|realm)s?\s+restarts?|restarts?\s+of\s+(?:the\s+)?(?:server|realm)s?)\b/iu;

const SERVERS_DOWN = /\b(?:(?:tak|bring|shut)\w*\s+(?:down|offline)\b.{0,40}\b(?:server|realm)s?(?![\w-])|(?:server|realm)s?\s+(?:(?:are|is|was|were)\s+(?:being\s+)?|will\s+(?:be\s+)?)?(?:going|coming|taken|brought|shut)\s+(?:down|offline)\b|(?:server|realm)s?\s+shut\s?downs?\b|\bshut\s?downs?\s+of\s+(?:the\s+)?(?:server|realm)s?\b)/iu;

const NEW_BUILD = /^ForeverChanges: Build\b/u;

const PATCH = /\bpatch notes\b|\bnew patch\b|\bpatch \d+(?:\.\d+)+\b/iu;

const HOTFIX = /\bhotfix(?:es)?\b/iu;

interface UrgentInput {
  readonly title: string;
  readonly summary: string;
}

export function isUrgent(item: UrgentInput): boolean {
  if (NEW_BUILD.test(item.title)) return true;

  if (MAINTENANCE.test(item.title) || SERVERS_DOWN.test(item.title)) return true;

  return !HOTFIX.test(item.title) && PATCH.test(item.title);
}
