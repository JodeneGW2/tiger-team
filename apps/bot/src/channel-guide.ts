import { DISCORD_SNOWFLAKE_PATTERN, Snowflake } from "@tiger/core/discord-id";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import { D1Failed } from "./stores/d1.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { DISCORD_POST_MARKER_PREFIX, DiscordHttpError, withHiddenMarker, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import { claimRun, deletedOrForbidden, maintenanceDiscord, readSetting, writeSetting } from "./maintenance-post.ts";

export interface ChannelGuideEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
}

interface ChannelGuide {
  readonly slug: string;
  readonly channelName: string;
  readonly channelOverride: string | undefined;
  readonly message: DiscordMessagePayload;
}

const MISSING_RETRY_MS = 60 * 60_000;

const TEXT_CHANNEL = 0;

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Snowflake, type: Schema.Finite, name: Schema.String })));

export const runChannelGuide = (
  env: ChannelGuideEnv,
  guide: ChannelGuide,
  revision: number,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PostOnceStore | SettingsStore> => {
  const { slug, channelName, channelOverride: override, message: guideMessage } = guide;
  const event = slug.replaceAll("-", "_");
  const postedKey = event;
  const pinnedKey = `${event}_pinned`;
  const revisionKey = `${event}_rev`;
  const runKey = `${event}_run`;
  const missingKey = `${event}_missing`;
  const marker = `${DISCORD_POST_MARKER_PREFIX}${slug}`;

  if (override !== undefined && override !== "" && !DISCORD_SNOWFLAKE_PATTERN.test(override)) {
    return Effect.fail(new D1Failed({ operation: "channel-guide.run", cause: new Error(`The ${channelName} channel ID is invalid`) }));
  }

  return Effect.gen(function* () {
    const ref = yield* readSetting(postedKey);
    const pinned = yield* readSetting(pinnedKey);
    const savedRevision = Number.parseInt((yield* readSetting(revisionKey)) ?? "", 10) || 1;
    const needsEdit = ref !== null && revision > savedRevision;

    if (ref !== null && pinned !== null && !needsEdit) return;

    const missingAt = Date.parse((yield* readSetting(missingKey)) ?? "");

    if (ref === null && Date.parse(now) - missingAt < MISSING_RETRY_MS) return;

    if (!(yield* claimRun(runKey, now))) return;

    const discord = maintenanceDiscord(env, transport, now);

    const findChannel = (): Effect.Effect<string | null, D1Failed, SettingsStore> =>
      Effect.gen(function* () {
        if (override !== undefined && override !== "") return override;

        const channels = yield* discord.request("GET", `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/channels`).pipe(
          Effect.flatMap(response => Effect.tryPromise({ try: async () => decodeChannels(await response.json()), catch: toError })),
          Effect.mapError(cause => new D1Failed({ operation: "channel-guide.listChannels", cause })),
        );

        const matches = channels.filter(channel => channel.type === TEXT_CHANNEL && channel.name === channelName);
        const [only] = matches;

        if (matches.length === 1 && only !== undefined) return only.id;

        console.info(JSON.stringify({ event, outcome: matches.length === 0 ? "no_channel" : "ambiguous_channel" }));
        yield* writeSetting(missingKey, now, now);

        return null;
      });

    let postedRef = ref;

    if (postedRef === null) {
      const channel = yield* findChannel();

      if (channel === null) return;

      postedRef = yield* Effect.mapError(
        discord.postOnce(postedKey, { jobId: slug, jobKey: slug, channelId: channel, message: { ...guideMessage, allowed_mentions: { parse: ["everyone"] } } }),
        cause => new D1Failed({ operation: "channel-guide.postOnce", cause }),
      );

      console.info(JSON.stringify({ event, outcome: "posted" }));
      yield* writeSetting(revisionKey, String(revision), now);
    }

    const [channel = "", message = ""] = postedRef.split(":");

    let pinFailure: unknown;

    if (pinned === null) {
      const pinOutcome = yield* Effect.result(discord.request("PUT", `/channels/${channel}/messages/pins/${message}`));

      if (Result.isSuccess(pinOutcome)) {
        yield* writeSetting(pinnedKey, postedRef, now);
      } else {
        const error = pinOutcome.failure;

        if (error instanceof DiscordHttpError && (error.status === 400 || error.status === 403 || error.status === 404)) {
          console.warn(JSON.stringify({ event, outcome: "pin_skipped", status: error.status }));
          yield* writeSetting(pinnedKey, postedRef, now);
        } else {
          pinFailure = error;
        }
      }
    }

    if (needsEdit) {
      const editOutcome = yield* Effect.result(discord.request("PATCH", `/channels/${channel}/messages/${message}`, withHiddenMarker(guideMessage, marker)));

      if (Result.isSuccess(editOutcome)) {
        console.info(JSON.stringify({ event, outcome: "edited", revision }));
      } else {
        const error = editOutcome.failure;

        if (!deletedOrForbidden(error)) {
          return yield* Effect.fail(new D1Failed({ operation: "channel-guide.edit", cause: error }));
        }

        console.warn(JSON.stringify({ event, outcome: "edit_skipped", status: error.status }));
      }

      yield* writeSetting(revisionKey, String(revision), now);
    }

    if (pinFailure !== undefined) {
      return yield* Effect.fail(new D1Failed({ operation: "channel-guide.pin", cause: pinFailure }));
    }
  });
};
