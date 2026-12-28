import { Temporal } from "@js-temporal/polyfill";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { DUNGEON_TIME_ZONE, DUNGEON_DURATIONS, DUNGEON_DURATION_MINUTES, DUNGEON_REMINDER_MINUTES } from "@tiger/core/dungeon-run";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import { commandReply, signCommandId, verifyCommandId } from "./command-context.ts";
import { eventInputFields } from "./events-domain.ts";

const snowflake = Schema.String.check(
  Schema.isPattern(/^[1-9]\d{16,19}$/u),
  Schema.makeFilter(value => BigInt(value) <= 0xffffffffffffffffn),
);

const decodeSnowflake = Schema.decodeUnknownSync(snowflake);

const decodeSnowflakeOption = Schema.decodeUnknownOption(snowflake);

const fields = Schema.Struct({
  dungeon: eventInputFields.title,
  start: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u)),
  zone: Schema.optional(eventInputFields.timeZone),
  notes: eventInputFields.description,
});

const decodeFieldsOption = Schema.decodeUnknownOption(fields, strictFields);

export interface DungeonFormIdentity {
  readonly actorId: string;
  readonly openingId: string;
}

function packIdentity(actorId: string, openingId: string): string {
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt(decodeSnowflake(actorId)));
  view.setBigUint64(8, BigInt(decodeSnowflake(openingId)));

  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function dungeonPostId(actorId: string, openingId: string, secret: string): Promise<string> {
  return signCommandId("dungeon", "post", packIdentity(actorId, openingId), secret);
}

export async function readDungeonFormId(customId: string, action: "save" | "post", actorId: string, secret: string, now: string): Promise<DungeonFormIdentity | null> {
  const signed = await verifyCommandId(customId, secret);

  if (signed?.scope !== "dungeon" || signed.action !== action || !/^[A-Za-z0-9_-]{22}$/u.test(signed.reference)) return null;
  const bytes = Uint8Array.from(atob(signed.reference.replaceAll("-", "+").replaceAll("_", "/") + "=="), value => value.charCodeAt(0));

  if (bytes.length !== 16) return null;
  const view = new DataView(bytes.buffer);
  const actor = decodeSnowflakeOption(view.getBigUint64(0).toString());
  const opening = decodeSnowflakeOption(view.getBigUint64(8).toString());

  if (Option.isNone(actor) || Option.isNone(opening) || actor.value !== actorId || packIdentity(actor.value, opening.value) !== signed.reference) return null;
  const openedAt = Number((BigInt(opening.value) >> 22n) + 1420070400000n);
  const age = Date.parse(now) - openedAt;

  return Number.isFinite(age) && age >= 0 && age <= 30 * 60_000 ? { actorId: actor.value, openingId: opening.value } : null;
}

export async function openDungeonForm(actorId: string, openingId: string, secret: string): Promise<Response> {
  if (Option.isNone(decodeSnowflakeOption(actorId)) || Option.isNone(decodeSnowflakeOption(openingId))) return commandReply("This form cannot be opened. Use a new command.");

  return Response.json({ type: 9, data: {
    custom_id: await signCommandId("dungeon", "save", packIdentity(actorId, openingId), secret),
    title: "Organize a run",
    components: [
      { type: 18, label: "Dungeon", description: "Posts in #lfg with 1 tank, 1 healer, and 3 DPS places.", component: { type: 4, custom_id: "dungeon", style: 1, required: true, max_length: 120 } },
      { type: 18, label: "Start in guild Central Time", description: "Use YYYY-MM-DDTHH:mm. Daylight saving changes are automatic.", component: { type: 4, custom_id: "start", style: 1, required: true, max_length: 16, placeholder: "YYYY-MM-DDTHH:mm" } },
      { type: 18, label: "Duration", description: `The group gets a reminder ${DUNGEON_REMINDER_MINUTES} minutes before the start.`, component: { type: 3, custom_id: "duration", required: true, min_values: 1, max_values: 1,
        options: DUNGEON_DURATIONS.map(choice => ({ label: choice.label, value: String(choice.minutes), default: choice.minutes === DUNGEON_DURATION_MINUTES })) } },
      { type: 18, label: "Notes", description: "Optional details for the group.", component: { type: 4, custom_id: "notes", style: 2, required: false, max_length: 2000 } },
    ],
  } });
}

export function parseDungeonForm(values: ReadonlyMap<string, string>, selected: ReadonlyMap<string, readonly string[]> | undefined) {
  const input = decodeFieldsOption(Object.fromEntries(values));
  const duration = selected?.get("duration");
  const choice = duration?.length === 1 ? DUNGEON_DURATIONS.find(item => String(item.minutes) === duration[0]) : undefined;

  if (Option.isNone(input) || selected?.size !== 1 || choice === undefined) return null;

  try {
    const zone = input.value.zone ?? DUNGEON_TIME_ZONE;

    if (/^[+-]/u.test(zone)) return null;
    const start = Temporal.PlainDateTime.from(input.value.start, { overflow: "reject" }).toZonedDateTime(zone, { disambiguation: "reject" }).toInstant();

    return { title: input.value.dungeon, description: input.value.notes, startsAt: start.toString(), endsAt: start.add({ minutes: choice.minutes }).toString(), timeZone: zone };
  } catch { return null; }
}

export async function dungeonLauncherMessage(secret: string, siteOrigin: string): Promise<DiscordMessagePayload> {
  const origin = new URL(siteOrigin);

  if (origin.protocol !== "https:" && origin.protocol !== "http:") throw new TypeError("The event site requires an HTTP or HTTPS origin.");
  const eventsUrl = new URL("/events", origin.origin).href;

  return {
    content: "Organize a dungeon run. Choose the dungeon and start time. The run posts in #lfg with 1 tank, 1 healer, and 3 DPS places.",
    allowed_mentions: { parse: [] },
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: "Organize a run", custom_id: await signCommandId("dungeon", "open", "runs", secret) },
      { type: 2, style: 5, label: "Open events", url: eventsUrl },
    ] }],
  };
}
