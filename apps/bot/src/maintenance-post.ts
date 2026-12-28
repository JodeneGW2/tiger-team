import * as Effect from "effect/Effect";
import { DiscordHttpError, postOnce, type DiscordMessagePayload, type PostOnceInput, type DiscordFetch } from "@tiger/core/discord";
import { discordMessages, discordResponse, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import { SettingsStore, type RunClaim } from "./stores/settings-store.ts";

const RUN_LEASE_MS = 4 * 60_000;

export const readSetting = (key: string): Effect.Effect<string | null, D1Failed, SettingsStore> =>
  Effect.flatMap(SettingsStore, store => store.read(key));

export const writeSetting = (key: string, value: string, now: string): Effect.Effect<void, D1Failed, SettingsStore> =>
  Effect.flatMap(SettingsStore, store => store.writeMaintenance(key, value, now));

function runUntil(now: string): string {
  return new Date(Date.parse(now) + RUN_LEASE_MS).toISOString();
}

export const claimRun = (key: string, now: string): Effect.Effect<boolean, D1Failed, SettingsStore> => {
  const value = JSON.stringify({ run: now, until: runUntil(now) });

  return Effect.flatMap(SettingsStore, store => store.claimRun(key, value, now));
};

export const claimTrackedRun = (key: string, now: string): Effect.Effect<RunClaim, D1Failed, SettingsStore> =>
  Effect.flatMap(SettingsStore, store => store.claimTrackedRun(key, now, runUntil(now)));

export function deletedOrForbidden(error: unknown): error is DiscordHttpError {
  return error instanceof DiscordHttpError && (error.status === 403 || error.status === 404);
}

export interface MaintenanceDiscordEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
}

export interface MaintenanceDiscordClient {
  readonly request: (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: DiscordMessagePayload) => Effect.Effect<Response, Error>;
  readonly postOnce: (key: string, input: PostOnceInput, options?: { readonly legacy?: boolean }) => Effect.Effect<string, Error, PostOnceStore | SettingsStore>;
}

export const maintenanceDiscord = (
  env: MaintenanceDiscordEnv,
  transport: DiscordFetch,
  now: string,
): MaintenanceDiscordClient => ({
  request: (method, path, payload) => discordResponse(env, path, method, payload, transport),
  postOnce: (key, input, options) => postOnce(input, {
    ledger: postOnceLedger({
      now: () => now,
      legacy: options?.legacy,
      readResultRef: () => readSetting(key),
      setResultRef: (_jobId, value) => writeSetting(key, value, now),
    }),
    transport: discordMessages(env, transport, recoveryMessageSchema),
    botUserId: env.DISCORD_APPLICATION_ID,
  }),
});
