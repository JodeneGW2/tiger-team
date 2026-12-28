import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { DISCORD_POST_MARKER_PREFIX, PostOnceError, withHiddenMarker, type DiscordFetch } from "@tiger/core/discord";
import { logBotEvent } from "./bot-log.ts";
import { claimTrackedRun, deletedOrForbidden, maintenanceDiscord, readSetting, writeSetting } from "./maintenance-post.ts";
import { RELEASES, releaseId, releaseMessage, type Release } from "./release-notes.ts";

export interface ChangelogEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_CHANGELOG_CHANNEL_ID?: string;
}

const POSTED_PREFIX = "bot_changelog:";

const PINNED_PREFIX = "bot_changelog_pinned:";

const REVISION_PREFIX = "bot_changelog_rev:";

const UNCONFIRMED_PREFIX = "bot_changelog_unconfirmed:";

const RUN_KEY = "bot_changelog_run";

const LAST_LEGACY_RELEASE_ID = "2.34.60";

const LAST_LEGACY_INDEX = RELEASES.findIndex(release => releaseId(release) === LAST_LEGACY_RELEASE_ID);

const LEGACY_RELEASE_IDS: ReadonlySet<string> = new Set(
  (LAST_LEGACY_INDEX === -1 ? RELEASES : RELEASES.slice(LAST_LEGACY_INDEX)).map(releaseId),
);

type ChangelogStores = BotLogStore | PostOnceStore | SettingsStore;

const settingsUnder = (prefix: string): Effect.Effect<ReadonlyMap<string, string>, D1Failed, SettingsStore> =>
  Effect.flatMap(SettingsStore, store => store.listByPrefix(prefix)).pipe(
    Effect.map(rows => new Map(rows.map(row => [row.key.slice(prefix.length), row.value]))),
  );

export const runChangelog = (
  env: ChangelogEnv,
  now: string,
  transport: DiscordFetch,
  releases: readonly Release[] = RELEASES,
): Effect.Effect<void, D1Failed, ChangelogStores> => {
  const channel = env.DISCORD_CHANGELOG_CHANNEL_ID;

  if (channel === undefined || channel === "") return Effect.void;

  if (!/^\d{17,20}$/u.test(channel)) {
    return Effect.fail(new D1Failed({ operation: "changelog.run", cause: new Error("Changelog channel ID is invalid") }));
  }

  return Effect.gen(function* () {
    const posted = yield* settingsUnder(POSTED_PREFIX);
    const pinned = yield* settingsUnder(PINNED_PREFIX);
    const unconfirmed = yield* settingsUnder(UNCONFIRMED_PREFIX);

    const pending = [...releases].reverse().filter(release => {
      const id = releaseId(release);

      return !pinned.has(id) && (!unconfirmed.has(id) || posted.has(id));
    });

    const revisions = yield* settingsUnder(REVISION_PREFIX);
    const edits = releases.filter(release => posted.has(releaseId(release)) && (release.revision ?? 1) > (Number.parseInt(revisions.get(releaseId(release)) ?? "", 10) || 1));

    if (pending.length === 0 && edits.length === 0) return;

    const claim = yield* claimTrackedRun(RUN_KEY, now);

    if (claim === "busy") return;

    const hasLegacyRun = claim === "legacy";
    const discord = maintenanceDiscord(env, transport, now);
    let pinFailure: unknown;

    for (const release of pending) {
      const id = releaseId(release);
      const legacy = hasLegacyRun && LEGACY_RELEASE_IDS.has(id);

      const postOutcome = yield* Effect.result(discord.postOnce(`${POSTED_PREFIX}${id}`, { jobId: id, jobKey: `changelog:${id}`, channelId: channel, message: releaseMessage(release) }, { legacy }));

      if (Result.isFailure(postOutcome)) {
        const error = postOutcome.failure;

        if (!(error instanceof PostOnceError && error.reason === "legacy_unconfirmed")) {
          return yield* Effect.fail(new D1Failed({ operation: "changelog.postOnce", cause: error }));
        }

        console.warn(JSON.stringify({ event: "bot_changelog", outcome: "legacy_unconfirmed", version: id }));
        yield* logBotEvent(`changelog-legacy-unconfirmed:${id}`, `Release ${id} needs review. No pre-upgrade changelog post was found.`, now);
        yield* writeSetting(`${UNCONFIRMED_PREFIX}${id}`, "legacy_unconfirmed", now);
        continue;
      }

      const ref = postOutcome.success;

      if (!posted.has(id)) {
        console.info(JSON.stringify({ event: "bot_changelog", outcome: "posted", version: id }));
        yield* writeSetting(`${REVISION_PREFIX}${id}`, String(release.revision ?? 1), now);
      }

      const message = ref.slice(ref.indexOf(":") + 1);

      const pinOutcome = yield* Effect.result(discord.request("PUT", `/channels/${channel}/messages/pins/${message}`));

      if (Result.isFailure(pinOutcome)) {
        const error = pinOutcome.failure;

        if (!deletedOrForbidden(error)) {
          pinFailure = error;
          continue;
        }

        console.warn(JSON.stringify({ event: "bot_changelog", outcome: "pin_skipped", version: id, status: error.status }));
      }

      yield* writeSetting(`${PINNED_PREFIX}${id}`, ref, now);
    }

    for (const release of edits) {
      const id = releaseId(release);
      const ref = (yield* readSetting(`${POSTED_PREFIX}${id}`)) ?? "";
      const [refChannel = "", message = ""] = ref.split(":");

      if (!/^\d{17,20}$/u.test(refChannel) || !/^\d{17,20}$/u.test(message)) continue;
      const payload = withHiddenMarker(releaseMessage(release), `${DISCORD_POST_MARKER_PREFIX}changelog:${id}`);

      const editOutcome = yield* Effect.result(discord.request("PATCH", `/channels/${refChannel}/messages/${message}`, payload));

      if (Result.isFailure(editOutcome)) {
        const error = editOutcome.failure;

        if (!deletedOrForbidden(error)) {
          return yield* Effect.fail(new D1Failed({ operation: "changelog.edit", cause: error }));
        }

        console.warn(JSON.stringify({ event: "bot_changelog", outcome: "edit_skipped", version: id, status: error.status }));
        yield* writeSetting(`${REVISION_PREFIX}${id}`, String(release.revision ?? 1), now);
        continue;
      }

      yield* writeSetting(`${REVISION_PREFIX}${id}`, String(release.revision ?? 1), now);
      console.info(JSON.stringify({ event: "bot_changelog", outcome: "edited", version: id, revision: release.revision ?? 1 }));
    }

    if (pinFailure !== undefined) {
      return yield* Effect.fail(new D1Failed({ operation: "changelog.pin", cause: pinFailure }));
    }
  });
};
