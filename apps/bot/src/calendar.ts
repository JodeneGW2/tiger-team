import * as Effect from "effect/Effect";
import { type D1Failed } from "./stores/d1.ts";
import { EventCalendarStore, type PersonalCalendarRaidRow } from "./stores/event-calendar-store.ts";
import { sentenceLabel, signupStateLabel } from "./labels.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";

type CalendarEnv = Pick<RaidJobEnv, "FORM_SECRET" | "DISCORD_GUILD_ID" | "DISCORD_RAID_CHANNEL_ID">;

const TOKEN = /^(\d{17,20})\.([A-Za-z0-9_-]{43})$/u;

const encoder = new TextEncoder();

async function signingKey(secret: string, use: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);
}

function tokenBody(memberId: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`calendar:${memberId}`);
}

export async function calendarToken(memberId: string, secret: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(secret, "sign"), tokenBody(memberId)));
  const signature = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

  return `${memberId}.${signature}`;
}

async function memberFromToken(token: string, secret: string): Promise<string | null> {
  const match = TOKEN.exec(token);

  if (match?.[1] === undefined || match[2] === undefined) return null;
  const bytes = Uint8Array.from(atob(match[2].replaceAll("-", "+").replaceAll("_", "/") + "="), character => character.charCodeAt(0));
  const valid = await crypto.subtle.verify("HMAC", await signingKey(secret, "verify"), bytes, tokenBody(match[1]));

  return valid ? match[1] : null;
}

function escapeText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
    .replaceAll("\n", "\\n").replaceAll(",", "\\,").replaceAll(";", "\\;");
}

function fold(line: string): string {
  let result = "";
  let bytes = 0;

  for (const character of line) {
    const size = encoder.encode(character).length;

    if (bytes + size > 75) {
      result += "\r\n ";
      bytes = 1;
    }

    result += character;
    bytes += size;
  }

  return result;
}

function utcTime(value: string): string {
  return new Date(value).toISOString().replaceAll(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

function dateValue(value: string): string {
  return value.replaceAll("-", "");
}

function nextDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);

  return dateValue(date.toISOString().slice(0, 10));
}

function raidLink(raid: PersonalCalendarRaidRow, env: CalendarEnv): string {
  const channel = raid.discord_thread ?? env.DISCORD_RAID_CHANNEL_ID;
  const message = raid.discord_thread === null && raid.discord_msg !== null ? `/${raid.discord_msg}` : "";

  return `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${channel}${message}`;
}

const calendar = (
  memberId: string,
  env: CalendarEnv,
  now: string,
): Effect.Effect<string | null, D1Failed, EventCalendarStore> =>
  Effect.gen(function* () {
    const store = yield* EventCalendarStore;
    const feed = yield* store.readPersonalFeed(memberId, now);

    if (feed === null) return null;

    const stamp = utcTime(now);
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Tiger Team//Personal Raid Calendar//EN", "CALSCALE:GREGORIAN", "X-WR-CALNAME:Tiger Team raids"];

    for (const raid of feed.raids) {
      const link = raidLink(raid, env);
      const state = raid.state === null ? "Not signed up" : signupStateLabel(raid.state);

      lines.push("BEGIN:VEVENT", `UID:raid-${raid.id}-${memberId}@tigerteam.gg`, `DTSTAMP:${stamp}`,
        `DTSTART:${utcTime(raid.starts_at)}`, `DTEND:${utcTime(raid.ends_at)}`,
        `SUMMARY:${escapeText(raid.title.trim() || raid.instance)}`,
        `DESCRIPTION:${escapeText(`Sign-up: ${state}\nDiscord: ${link}`)}`, `URL:${link}`, "END:VEVENT");
    }

    for (const notice of feed.away) {
      const reason = notice.reason_class === null ? "Away" : `Away: ${sentenceLabel(notice.reason_class)}`;

      lines.push("BEGIN:VEVENT", `UID:away-${notice.id}-${memberId}@tigerteam.gg`, `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${dateValue(notice.from_date)}`, `DTEND;VALUE=DATE:${nextDate(notice.to_date)}`,
        `SUMMARY:${escapeText(reason)}`, "END:VEVENT");
    }

    lines.push("END:VCALENDAR");

    return `${lines.map(fold).join("\r\n")}\r\n`;
  });

const noStore = { "Cache-Control": "private, no-store" };

const calendarFeed = (
  memberId: string,
  env: CalendarEnv,
  now: string,
): Effect.Effect<Response, never, EventCalendarStore> =>
  Effect.gen(function* () {
    const body = yield* calendar(memberId, env, now);

    return body === null
      ? new Response("Not found", { status: 404, headers: noStore })
      : new Response(body, { headers: { ...noStore, "Content-Type": "text/calendar; charset=utf-8" } });
  }).pipe(Effect.catch(() => Effect.succeed(new Response("Calendar unavailable", { status: 503, headers: noStore }))));

export async function prepareCalendarFeed(request: Request, env: CalendarEnv, now: string): Promise<Effect.Effect<Response, never, EventCalendarStore>> {
  const token = /^\/calendar\/([^/]+)\.ics$/u.exec(new URL(request.url).pathname)?.[1];
  const memberId = token === undefined ? null : await memberFromToken(token, env.FORM_SECRET);

  return memberId === null ? Effect.succeed(new Response("Not found", { status: 404, headers: noStore })) : calendarFeed(memberId, env, now);
}
