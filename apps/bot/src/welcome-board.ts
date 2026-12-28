import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type DiscordFetch, type DiscordMessagePayload } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { PublicStore, PublicStoreError } from "./stores/public-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";

import { claimRun, readSetting } from "./maintenance-post.ts";
import { classEmoji, guildEmojiSchema, seatBoardContent, seatBoardFingerprint, type SeatBoardSource } from "./seat-board-message.ts";
import { WELCOME_TITLE, welcomeMessage } from "./welcome.ts";
import { sendDiscordRequest } from "./discord-rest.ts";

export interface WelcomeBoardEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_APPLY_CHANNEL_ID: string;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly SEAT_CLASSES_JSON?: string | undefined;
  readonly SEAT_PREFERENCES_JSON?: string | undefined;
}

export const WELCOME_BOARD_KEY = "welcome_seat_board";

const WELCOME_BOARD_RUN_KEY = "welcome_seat_board_run";

const CREATION_NONCE = "tiger-team-welcome-board";

const stateSchema = Schema.Struct({
  channel_id: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  message_id: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  fingerprint: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  updated_at: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  pin_pending: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  creation: Schema.NullOr(Schema.Struct({ nonce: Schema.String, started_at: Schema.String })).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const decodeState = Schema.decodeUnknownSync(stateSchema);

type WelcomeBoardState = typeof stateSchema.Type;

const messageSchema = Schema.Struct({
  id: Schema.String,
  channel_id: Schema.optional(Schema.String),
  pinned: Schema.optional(Schema.Boolean),
  nonce: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
  author: Schema.optional(Schema.Struct({ id: Schema.String, bot: Schema.optional(Schema.Boolean) })),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.optional(Schema.String) }))),
});

const decodeMessageOption = Schema.decodeUnknownOption(messageSchema);

const decodeMessagesOption = Schema.decodeUnknownOption(Schema.Array(messageSchema));

type ChannelMessage = typeof messageSchema.Type;

const decodePinsOption = Schema.decodeUnknownOption(Schema.Struct({ items: Schema.Array(Schema.Struct({ message: messageSchema })) }));

function report(outcome: string, detail: Record<string, string | number | boolean | null> = {}): void {
  console.error(JSON.stringify({ event: "welcome_seat_board", outcome, ...detail }));
}

type WelcomeBoardStores = PublicStore | SettingsStore;

function readState(): Effect.Effect<WelcomeBoardState, D1Failed, SettingsStore> {
  return Effect.gen(function* () {
    const value = yield* readSetting(WELCOME_BOARD_KEY);

    if (value === null) return decodeState({});

    return yield* Effect.try({
      try: () => {
        const parsed: unknown = JSON.parse(value);

        if (Array.isArray(parsed)) throw new Error("Expected object");

        return decodeState(parsed);
      },
      catch: () => "unreadable" as const,
    }).pipe(
      Effect.catch(() => {
        report("state_unreadable");

        return Effect.succeed(decodeState({}));
      }),
    );
  });
}

function writeState(state: WelcomeBoardState, now: string): Effect.Effect<void, D1Failed, SettingsStore> {
  return Effect.flatMap(SettingsStore, store => store.upsertMaintenance(WELCOME_BOARD_KEY, JSON.stringify(state), now));
}

function claimCreation(state: WelcomeBoardState, now: string): Effect.Effect<boolean, D1Failed, SettingsStore> {
  const next: WelcomeBoardState = { ...state, channel_id: null, message_id: null, creation: { nonce: CREATION_NONCE, started_at: now } };

  return Effect.flatMap(SettingsStore, store => store.claimWelcomeCreation(WELCOME_BOARD_KEY, JSON.stringify(next), now));
}

interface MessageBody extends DiscordMessagePayload {
  readonly nonce?: string;
  readonly enforce_nonce?: boolean;
}

interface Discord {
  request(method: "GET" | "POST" | "PATCH" | "PUT", path: string, body?: MessageBody): Effect.Effect<Response, Error>;
}

const readBody = (response: Response): Effect.Effect<unknown, Error> => Effect.tryPromise({ try: () => response.json(), catch: toError });

const inWelcome = (operation: string) => (cause: Error): D1Failed => new D1Failed({ operation, cause });

function isOwnWelcome(env: WelcomeBoardEnv, message: ChannelMessage): boolean {
  return message.author?.bot === true && message.author.id === env.DISCORD_APPLICATION_ID && message.embeds?.[0]?.title === WELCOME_TITLE;
}

type WelcomeDiscovery =
  | { readonly status: "absent" }
  | { readonly status: "found"; readonly message: ChannelMessage }
  | { readonly status: "ambiguous"; readonly count: number }
  | { readonly status: "failed" };

function discoverWelcome(env: WelcomeBoardEnv, api: Discord, creationNonce: string | null): Effect.Effect<WelcomeDiscovery, Error> {
  return Effect.gen(function* () {
    const channel = encodeURIComponent(env.DISCORD_APPLY_CHANNEL_ID);
    const found = new Map<string, ChannelMessage>();

    const pins = yield* api.request("GET", `/channels/${channel}/messages/pins?limit=50`);

    if (!pins.ok) return { status: "failed" };
    const pinned = Option.flatMap(yield* Effect.option(readBody(pins)), decodePinsOption);

    if (Option.isNone(pinned)) return { status: "failed" };

    for (const item of pinned.value.items) found.set(item.message.id, item.message);

    const history = yield* api.request("GET", `/channels/${channel}/messages?limit=100`);

    if (!history.ok) return { status: "failed" };
    const recent = Option.flatMap(yield* Effect.option(readBody(history)), decodeMessagesOption);

    if (Option.isNone(recent)) return { status: "failed" };

    for (const message of recent.value) if (!found.has(message.id)) found.set(message.id, message);

    const welcomes = [...found.values()].filter(message => isOwnWelcome(env, message));

    if (welcomes.length === 0) return { status: "absent" };

    if (welcomes.length === 1 && welcomes[0] !== undefined) return { status: "found", message: welcomes[0] };

    if (creationNonce !== null) {
      const nonceMatches = welcomes.filter(message => message.nonce === creationNonce);

      if (nonceMatches.length === 1 && nonceMatches[0] !== undefined) return { status: "found", message: nonceMatches[0] };

      return { status: "ambiguous", count: nonceMatches.length > 1 ? nonceMatches.length : welcomes.length };
    }

    return { status: "ambiguous", count: welcomes.length };
  });
}

function pin(
  env: WelcomeBoardEnv,
  api: Discord,
  state: WelcomeBoardState,
  now: string,
): Effect.Effect<WelcomeBoardState, D1Failed, SettingsStore> {
  if (!state.pin_pending || state.message_id === null) return Effect.succeed(state);
  const messageId = state.message_id;

  return Effect.gen(function* () {
    const response = yield* api.request("PUT", `/channels/${encodeURIComponent(env.DISCORD_APPLY_CHANNEL_ID)}/messages/pins/${encodeURIComponent(messageId)}`).pipe(
      Effect.mapError(inWelcome("welcome-board.pin")),
    );

    if (!response.ok) {
      report("pin_failed", { status: response.status });

      return state;
    }

    const pinned = { ...state, pin_pending: false };

    yield* writeState(pinned, now);

    return pinned;
  });
}

function payload(content: string): DiscordMessagePayload {
  return { ...welcomeMessage(), content };
}

const decodeGuildEmojisOption = Schema.decodeUnknownOption(guildEmojiSchema);

export function runWelcomeBoard(
  env: WelcomeBoardEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, WelcomeBoardStores> {
  return Effect.gen(function* () {
    if (!(yield* claimRun(WELCOME_BOARD_RUN_KEY, now))) return;
    let state = yield* readState();
    const api: Discord = { request: (method, path, body) => sendDiscordRequest(env, transport, method, path, body) };

    if (state.message_id !== null && state.channel_id !== env.DISCORD_APPLY_CHANNEL_ID) {
      report("channel_mismatch");

      return;
    }

    const roster = yield* Effect.flatMap(PublicStore, store =>
      store.publicRoster(
        { member_id: "maintenance" },
        { seatClassesJson: env.SEAT_CLASSES_JSON, seatPreferencesJson: env.SEAT_PREFERENCES_JSON },
      ),
    ).pipe(
      Effect.mapError(error => error.cause instanceof PublicStoreError
        ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
        : error),
    );

    const source: SeatBoardSource = roster;
    const fingerprint = yield* tryD1("welcome-board.fingerprint", () => seatBoardFingerprint(source));

    if (state.message_id !== null && state.fingerprint === fingerprint) {
      yield* pin(env, api, state, now);

      return;
    }

    const guildEmoji = yield* Effect.gen(function* () {
      const emojiResponse = yield* api.request("GET", `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/emojis`);

      return emojiResponse.ok ? decodeGuildEmojisOption(yield* readBody(emojiResponse)) : Option.none();
    }).pipe(Effect.mapError(inWelcome("welcome-board.emojis")));

    const emoji = classEmoji(Option.isSome(guildEmoji) ? guildEmoji.value : []);
    const updatedUnix = Math.floor(Date.parse(now) / 1_000);
    const built = seatBoardContent(source, emoji, updatedUnix, { apply: `${env.PUBLIC_SITE_ORIGIN}/apply`, team: `${env.PUBLIC_SITE_ORIGIN}/team` });

    if ("missing" in built) {
      report("emoji_missing", { classes: built.missing.join(",") });

      return;
    }

    if (built.content.length > 2_000) {
      report("content_too_long", { length: built.content.length });

      return;
    }

    const channel = encodeURIComponent(env.DISCORD_APPLY_CHANNEL_ID);

    if (state.message_id === null) {
      const discovery = yield* discoverWelcome(env, api, state.creation?.nonce ?? null).pipe(
        Effect.mapError(inWelcome("welcome-board.discoverWelcome")),
      );

      if (discovery.status === "failed") {
        report("discovery_failed");

        return;
      }

      if (discovery.status === "ambiguous") {
        report("discovery_ambiguous", { count: discovery.count });

        return;
      }

      if (discovery.status === "found") {
        state = {
          ...state,
          channel_id: env.DISCORD_APPLY_CHANNEL_ID,
          message_id: discovery.message.id,
          pin_pending: discovery.message.pinned !== true,
          creation: null,
        };
        yield* writeState(state, now);
      } else {
        if (state.creation === null && !(yield* claimCreation(state, now))) return;

        const created = yield* Effect.gen(function* () {
          const response = yield* api.request("POST", `/channels/${channel}/messages`, { ...payload(built.content), nonce: CREATION_NONCE, enforce_nonce: true });
          const message = response.ok ? decodeMessageOption(yield* readBody(response)) : Option.none();

          return { status: response.status, message };
        }).pipe(Effect.mapError(inWelcome("welcome-board.create")));

        if (Option.isNone(created.message)) {
          report("create_failed", { status: created.status });

          return;
        }

        state = { channel_id: env.DISCORD_APPLY_CHANNEL_ID, message_id: created.message.value.id, fingerprint, updated_at: now, pin_pending: true, creation: null };
        yield* writeState(state, now);
        yield* pin(env, api, state, now);

        return;
      }
    }

    const edited = yield* api.request("PATCH", `/channels/${channel}/messages/${encodeURIComponent(state.message_id ?? "")}`, payload(built.content)).pipe(
      Effect.mapError(inWelcome("welcome-board.edit")),
    );

    if (edited.status === 404) {
      report("message_missing", { message_id: state.message_id });
    } else if (!edited.ok) {
      report("edit_failed", { status: edited.status });
    } else {
      state = { ...state, fingerprint, updated_at: now };
      yield* writeState(state, now);
    }

    yield* pin(env, api, state, now);
  });
}
