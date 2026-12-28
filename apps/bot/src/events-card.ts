import { dungeonSignupLabel, eventRoster } from "@tiger/core/event-roster";
import type { DiscordMessagePayload, DiscordButtonComponent, DiscordEmbedField } from "@tiger/core/discord";
import { signCommandId } from "./command-context.ts";
import { eventSignupOpen, type EventAttendee, type GuildEvent } from "./events-domain.ts";
import type { EventAccessEnv } from "./events-access.ts";

function buttonEmoji(value: string): { readonly name: string; readonly id?: string; readonly animated?: boolean } {
  const custom = /^<(a?):([A-Za-z0-9_]+):(\d{17,20})>$/u.exec(value);

  return custom?.[2] === undefined || custom[3] === undefined ? { name: value } : { name: custom[2], id: custom[3], animated: custom[1] === "a" };
}

const NAME_LIMIT = 20;

const FIELD_LIMIT = 1024;

const EMBED_LIMIT = 6000;

const FIELD_COUNT_LIMIT = 25;

const ROLE_ICONS = new Map([["tank", "🛡"], ["healer", "➕"], ["dps", "⚔"]]);

function rosterName(value: string): string {
  const clean = value.replace(/[<>\r\n\t]/gu, " ").trim();
  const letters = Array.from(clean);
  const short = letters.length > NAME_LIMIT ? `${letters.slice(0, NAME_LIMIT).join("").trimEnd()}…` : clean;

  return short.replace(/[\\`*_~|[\]()]/gu, "\\$&") || "Guild member";
}

export type AttendeeIcons = ReadonlyMap<string, string>;

export type AttendeeSeats = ReadonlyMap<string, "melee" | "ranged">;

export const CARD_TEMPLATE_VERSION = 7;

type Listed = Pick<EventAttendee, "memberId" | "displayName" | "sequence">;

function attendeeLine(attendee: Listed, icons: AttendeeIcons): string {
  const icon = icons.get(attendee.memberId);

  return `${icon === undefined ? "" : `${icon} `}\`${attendee.sequence}\` ${rosterName(attendee.displayName)}`;
}

interface RoleLines {
  readonly header: string;
  readonly attendees: readonly Listed[];
  readonly tail: readonly string[];
}

function roleFields(header: string, lines: readonly string[]): DiscordEmbedField[] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;

  for (const line of lines) {
    if (current.length > 0 && size + 1 + line.length > FIELD_LIMIT) {
      chunks.push(current);
      current = [];
      size = 0;
    }

    size += (current.length > 0 ? 1 : 0) + line.length;
    current.push(line);
  }

  chunks.push(current);

  return chunks.map((chunk, index) => ({ name: index === 0 ? header : "\u200b", value: chunk.join("\n") || "No signups", inline: false }));
}

function layoutFields(roles: readonly RoleLines[], icons: AttendeeIcons, shown: number): DiscordEmbedField[] {
  return roles.flatMap(role => {
    const lines = role.attendees.slice(0, shown).map(attendee => attendeeLine(attendee, icons));

    if (role.attendees.length > shown) lines.push(`And ${role.attendees.length - shown} more`);

    return roleFields(role.header, [...lines, ...role.tail]);
  });
}

function waitingLines(label: string, waiting: readonly Listed[]): RoleLines[] {
  return waiting.length === 0 ? [] : [{ header: `⏳ ${label} waiting (${waiting.length})`, attendees: waiting, tail: [] }];
}

function awayFields(away: readonly string[], shown: number): DiscordEmbedField[] {
  if (away.length === 0) return [];
  const lines = away.slice(0, shown).map(rosterName);

  if (away.length > shown) lines.push(`And ${away.length - shown} more`);

  return roleFields(`Away (${away.length})`, lines);
}

function fieldsSize(fields: readonly DiscordEmbedField[]): number {
  return fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
}

export function eventZoneTime(instant: string, timeZone: string, parts: "full" | "time" = "full"): string {
  const date = parts === "full" ? { weekday: "short", month: "short", day: "numeric" } as const : {};

  return new Intl.DateTimeFormat("en-US", { ...date, timeZone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(instant));
}

export function discordTime(instant: string, style: "F" | "t" | "R"): string {
  return `<t:${Math.floor(Date.parse(instant) / 1000)}:${style}>`;
}

export async function eventCard(event: GuildEvent, env: Pick<EventAccessEnv, "FORM_SECRET" | "PUBLIC_SITE_ORIGIN">, icons: AttendeeIcons = new Map(), seats: AttendeeSeats = new Map(), away: readonly string[] = []): Promise<DiscordMessagePayload> {
  const confirmed = event.attendees.filter(attendee => attendee.status === "confirmed").length;
  const waiting = event.attendees.length - confirmed;
  const disabled = !eventSignupOpen(event, new Date().toISOString());
  const roster = eventRoster(event);
  const roles: RoleLines[] = [];

  if (event.kind === "dungeon" || event.kind === "raid") {
    for (const role of roster) {
      const queue = event.unofficial ? [] : waitingLines(role.label, role.waiting);
      const open = role.open ?? 0;
      const tail: string[] = [];

      if (event.kind === "raid" && open > 0) tail.push(`${open} open ${open === 1 ? "place" : "places"}`);
      else for (let index = 0; index < open; index++) tail.push("Open place");

      const icon = event.options.find(option => option.id === role.id)?.emoji ?? ROLE_ICONS.get(role.id);

      const count = `${role.confirmed.length}${role.capacity === null ? "" : `/${role.capacity}`}`;

      if (role.id === "dps" && role.confirmed.some(attendee => seats.has(attendee.memberId))) {
        const melee = role.confirmed.filter(attendee => seats.get(attendee.memberId) === "melee");
        const ranged = role.confirmed.filter(attendee => seats.get(attendee.memberId) === "ranged");
        const other = role.confirmed.filter(attendee => !seats.has(attendee.memberId));

        const groups = [{ header: `⚔ Melee (${melee.length})`, attendees: melee }, { header: `🏹 Ranged (${ranged.length})`, attendees: ranged },
          ...other.length === 0 ? [] : [{ header: `${role.label} (${other.length})`, attendees: other }]];

        roles.push(...groups.map((group, index) => ({ ...group, tail: index === groups.length - 1 ? [`${role.label}: ${count}`, ...tail] : [] })), ...queue);
        continue;
      }

      roles.push({ header: `${icon === undefined ? "" : `${icon} `}${role.label} (${count})`, attendees: role.confirmed, tail }, ...queue);
    }
  }

  if (event.unofficial) {
    const queue = event.attendees.filter(a => a.status === "waiting").sort((a, b) => a.sequence - b.sequence);

    roles.push(...waitingLines("Players", queue));
  }

  if (event.kind === "battleground") {
    const bySignup = [...event.attendees].sort((left, right) => left.sequence - right.sequence);

    roles.push({ header: `Players (${confirmed}${event.capacity === null ? "" : `/${event.capacity}`})`, attendees: bySignup.filter(attendee => attendee.status === "confirmed"), tail: [] },
      ...waitingLines("Players", bySignup.filter(attendee => attendee.status !== "confirmed")));
  }

  const title = `${event.status === "cancelled" ? "Cancelled: " : ""}${event.title}`;
  const automatic = event.kind === "raid" && !event.unofficial && !event.optional;
  const awayHint = automatic && !disabled ? "Listed seats still need your confirmation from the 24-hour reminder DM or `/signup`. Can't make it? Choose **Away for this raid**.\n" : "";
  const url = new URL(`/events?event=${encodeURIComponent(event.id)}`, env.PUBLIC_SITE_ORIGIN).href;
  const openSignupRaid = event.kind === "raid" && !automatic;
  const manage = openSignupRaid && !disabled ? `\n[Manage signup](${url})` : "";
  const organizer = event.kind !== "raid" ? "" : event.organizerName === null ? "Organizer unknown.\n" : `Organized by <@${event.creatorId}>.\n`;
  const description = `${event.description}\n\n${organizer}${awayHint}${event.kind === "raid" && event.unofficial ? "Member raid group.\n" : ""}${event.kind === "raid" && event.optional ? "Optional run: free roll loot, does not count for attendance.\n" : ""}${event.seriesId === undefined || event.status === "cancelled" ? "" : "Repeats every week.\n"}${discordTime(event.startsAt, "F")} to ${discordTime(event.endsAt, "t")} (your time zone)\nOrganizer time: ${eventZoneTime(event.startsAt, event.timeZone)}\n${confirmed}${event.capacity === null ? "" : `/${event.capacity}`} attending. ${waiting} waiting.${manage}`;

  let fields: DiscordEmbedField[] = [];

  for (const shown of [Number.POSITIVE_INFINITY, 10, 5, 0]) {
    fields = [...layoutFields(roles, icons, shown), ...automatic ? awayFields(away, shown) : []];

    if (fields.length <= FIELD_COUNT_LIMIT && title.length + description.length + fieldsSize(fields) <= EMBED_LIMIT - 200) break;
  }

  const components: DiscordButtonComponent[] = automatic ? [] : await Promise.all(event.options.map(async option => {
    const role = roster.find(item => item.id === option.id);

    const labelOf = () => {
      if ((event.kind === "dungeon" || event.kind === "raid") && role !== undefined) return dungeonSignupLabel(role);

      if (event.kind !== "battleground") return option.label;

      return event.capacity !== null && confirmed >= event.capacity ? "Join waiting list" : "Join group";
    };

    const button: DiscordButtonComponent = { type: 2, style: 1, label: labelOf(),
      custom_id: await signCommandId("event", "s", `${event.id}_${option.id}`, env.FORM_SECRET), disabled };

    return option.emoji === null ? button : { ...button, emoji: buttonEmoji(option.emoji) };
  }));

  const withdraw: DiscordButtonComponent = { type: 2, style: 2, label: automatic ? "Away for this raid" : "Withdraw", custom_id: await signCommandId("event", "w", event.id, env.FORM_SECRET), disabled };

  return { content: event.kind !== "general" && event.status !== "cancelled" ? "@here" : "", allowed_mentions: { parse: [] }, embeds: [{ title, description,
    fields, url }], components: openSignupRaid ? [{ type: 1, components }, { type: 1, components: [withdraw] }] : [{ type: 1, components: [...components, withdraw] }] };
}


export function quietCard(card: DiscordMessagePayload): DiscordMessagePayload {
  return { ...card, content: "", allowed_mentions: { parse: [] } };
}

export function newRunAlert(card: DiscordMessagePayload): DiscordMessagePayload {
  return card.content?.startsWith("@here") === true ? { ...card, allowed_mentions: { parse: ["everyone"] } } : card;
}
