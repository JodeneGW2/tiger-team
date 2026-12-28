import { given } from "./capabilities/given.ts";
import { ISO_DATETIME_UTC_PATTERN } from "./domain/date-patterns.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { EventId, EventPeriod } from "./capabilities/events-inputs.ts";
import { eventChannels, type EventActor, type EventMemberEnv } from "./events-access.ts";
import { eventHeld, eventVisibleTo, type GuildEvent } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventIndexStore } from "./stores/event-index-store.ts";

const instant = Schema.String.check(Schema.isPattern(ISO_DATETIME_UTC_PATTERN));

const decodePeriodOption = Schema.decodeUnknownOption(EventPeriod);

const decodeCursorOption = Schema.decodeUnknownOption(Schema.Struct({
  v: Schema.Literal(1),
  period: EventPeriod,
  at: instant,
  start: instant,
  id: EventId,
}), strictFields);

const encoder = new TextEncoder();

const failPage = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events-page.${operation}`, cause });

const tryPagePromise = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: run, catch: cause => failPage(operation, cause) });

async function cursorKey(env: EventMemberEnv): Promise<CryptoKey> {
  if (env.FORM_SECRET.length < 32) throw new Error("FORM_SECRET must contain at least 32 characters.");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`event-page-v1:${env.FORM_SECRET}`));

  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function cursorAudience(env: EventMemberEnv, actor: EventActor, period: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${env.DISCORD_GUILD_ID}:${actor.memberId}:${period}`);
}

export interface EventPageRequest {
  readonly period: typeof EventPeriod.Type;
  readonly at: string;
  readonly after: { readonly start: string; readonly id: string } | null;
}

export interface EventPage {
  readonly events: readonly GuildEvent[];
  readonly nextCursor: string | null;
}

export async function parseEventPage(url: URL, now: string, env: EventMemberEnv, actor: EventActor): Promise<EventPageRequest | null> {
  const period = decodePeriodOption(url.searchParams.get("period") ?? "upcoming");
  const encoded = url.searchParams.get("cursor");

  if (Option.isNone(period) || url.searchParams.getAll("period").length > 1 || url.searchParams.getAll("cursor").length > 1) return null;

  if (encoded === null) return { period: period.value, at: now, after: null };

  if (encoded.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return null;

  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), value => value.charCodeAt(0));

    if (bytes.length < 29) return null;
    const decoded = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: cursorAudience(env, actor, period.value) }, await cursorKey(env), bytes.slice(12));
    const cursor = decodeCursorOption(JSON.parse(new TextDecoder().decode(decoded)));

    if (Option.isNone(cursor) || cursor.value.period !== period.value || Date.parse(cursor.value.at) > Date.parse(now)) return null;

    return { period: period.value, at: cursor.value.at, after: { start: cursor.value.start, id: cursor.value.id } };
  } catch { return null; }
}

function matches(event: GuildEvent, query: EventPageRequest): boolean {
  if (query.period === "drafts") return event.status === "draft";

  if (query.period === "scheduled") return event.status === "published" && eventHeld(event) && Date.parse(event.endsAt) > Date.parse(query.at);

  return event.status !== "draft" && (query.period === "past"
    ? Date.parse(event.endsAt) <= Date.parse(query.at) : Date.parse(event.endsAt) > Date.parse(query.at));
}

const PAGE_SIZE = 20;

interface ScannedPage {
  readonly events: readonly GuildEvent[];
  readonly last: { readonly start: string; readonly id: string } | null;
  readonly more: boolean;
}

function scanEventPage(objects: EventNamespace, actor: EventActor, channelIds: readonly string[], query: EventPageRequest, bounds: Pick<EventWindow, "since" | "until">): Effect.Effect<ScannedPage, D1Failed, EventIndexStore> {
  return Effect.gen(function* () {
    const store = yield* EventIndexStore;

    const rows = yield* store.scanPage({
      period: query.period,
      channelIdsJson: JSON.stringify(channelIds),
      at: query.at,
      after: query.after,
      ...given({ since: bounds.since, until: bounds.until }),
      pageSize: PAGE_SIZE,
    });

    const candidates = rows.slice(0, PAGE_SIZE);
    const events: GuildEvent[] = [];

    for (let offset = 0; offset < candidates.length; offset += 8) {
      const batch = yield* Effect.all(candidates.slice(offset, offset + 8).map(row => Effect.gen(function* () {
        const event = yield* tryPagePromise("readEvent", () => objects.getByName(row.id).read());

        if (event === null) return null;

        if (row.ends_at === null) {
          yield* store.backfillIndexEnds(event.endsAt, event.publishAt, event.version, event.id);
        }

        return event;
      })), { concurrency: "unbounded" });

      for (const event of batch) {
        if (event !== null && eventVisibleTo(event, actor.canManage) && channelIds.includes(event.channelId) && matches(event, query)) events.push(event);
      }
    }

    const last = candidates.at(-1);

    return { events, last: last === undefined ? null : { start: last.starts_at, id: last.id }, more: rows.length > PAGE_SIZE };
  });
}

export function readEventPage<R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor, objects: EventNamespace, query: EventPageRequest): Effect.Effect<EventPage, D1Failed, EventIndexStore | R> {
  if ((query.period === "drafts" || query.period === "scheduled") && !actor.canManage) return Effect.succeed({ events: [], nextCursor: null });

  return Effect.gen(function* () {
    const channelIds = (yield* eventChannels(env, transport, actor).pipe(Effect.mapError(cause => failPage("eventChannels", cause)))).map(channel => channel.id);

    if (channelIds.length === 0) return { events: [], nextCursor: null };
    const { events, last, more } = yield* scanEventPage(objects, actor, channelIds, query, {});

    let nextCursor: string | null = null;

    if (more && last !== null) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plaintext = JSON.stringify({ v: 1, period: query.period, at: query.at, start: last.start, id: last.id });
      const encrypted = yield* tryPagePromise("encryptCursor", async () => crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: cursorAudience(env, actor, query.period) }, await cursorKey(env), encoder.encode(plaintext)));
      const bytes = new Uint8Array(iv.length + encrypted.byteLength);

      bytes.set(iv);
      bytes.set(new Uint8Array(encrypted), iv.length);
      nextCursor = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
    }

    return { events, nextCursor };
  });
}

const WINDOW_PAGES = 6;

export interface EventWindow {
  readonly period: "upcoming" | "past";
  readonly at: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit: number;
  readonly keep?: (event: GuildEvent) => boolean;
}

export interface EventWindowRead {
  readonly events: readonly GuildEvent[];
  readonly cut: boolean;
}

export function readEventWindows(env: EventMemberEnv, transport: DiscordFetch, actor: EventActor, objects: EventNamespace, windows: readonly EventWindow[]): Effect.Effect<readonly EventWindowRead[], D1Failed, EventIndexStore> {
  if (windows.length === 0) return Effect.succeed([]);

  return Effect.gen(function* () {
    const channelIds = (yield* eventChannels(env, transport, actor).pipe(Effect.mapError(cause => failPage("eventChannels", cause)))).map(channel => channel.id);

    if (channelIds.length === 0) return windows.map(() => ({ events: [], cut: false }));
    const lists: EventWindowRead[] = [];

    for (const window of windows) {
      const events: GuildEvent[] = [];
      let after: EventPageRequest["after"] = null;
      let more = false;

      for (let page = 0; page < WINDOW_PAGES && events.length < window.limit; page += 1) {
        const scanned: ScannedPage = yield* scanEventPage(objects, actor, channelIds, { period: window.period, at: window.at, after }, window);

        events.push(...scanned.events.filter(event => window.keep === undefined || window.keep(event)));
        more = scanned.more && scanned.last !== null;

        if (!more) break;
        after = scanned.last;
      }

      lists.push({ events: events.slice(0, window.limit), cut: more || events.length > window.limit });
    }

    return lists;
  });
}
