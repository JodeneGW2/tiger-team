import type { DiscordFetch } from "@tiger/core/discord";
import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { D1Failed } from "./stores/d1.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { COMMAND_DEFINITIONS } from "./commands.ts";
import { commandRegistration, syncCommands, type RegistrationTarget } from "./command-registration.ts";
import { PRODUCTION_ORIGIN } from "./e2e-stage.ts";
import { activityMode, type ActivityMode } from "./events-activity-mode.ts";
import { readSetting, writeSetting } from "./maintenance-post.ts";

interface CommandSyncEnv {
  readonly DISCORD_ACTIVITY_MODE?: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly PUBLIC_SITE_ORIGIN: string;
}

const KEY = "command_sync";

const decodeState = Schema.decodeUnknownOption(Schema.Struct({ hash: Schema.String }));

async function definitionsHash(target: RegistrationTarget, mode: ActivityMode): Promise<string> {
  return sha256Hex(JSON.stringify({ target, mode, entryPointPolicy: "preserve-portal-primary-when-disabled", commands: commandRegistration(mode) }));
}

export const runCommandSync = (
  env: CommandSyncEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<boolean, D1Failed, SettingsStore> => {
  if (env.PUBLIC_SITE_ORIGIN !== PRODUCTION_ORIGIN) return Effect.succeed(false);

  return Effect.gen(function* () {
    const target = { applicationId: env.DISCORD_APPLICATION_ID, guildId: env.DISCORD_GUILD_ID };
    const mode = activityMode(env.DISCORD_ACTIVITY_MODE);
    const hash = yield* Effect.promise(() => definitionsHash(target, mode));
    const value = yield* readSetting(KEY);
    const saved = value === null ? Option.none() : decodeState(JSON.parse(value));

    if (Option.isSome(saved) && saved.value.hash === hash) return false;
    yield* syncCommands(target, env.DISCORD_BOT_TOKEN, transport, false, mode).pipe(Effect.mapError(cause => new D1Failed({ operation: "command-sync.sync", cause })));
    yield* writeSetting(KEY, JSON.stringify({ hash, commands: COMMAND_DEFINITIONS.length }), now);
    console.info(JSON.stringify({ event: "command_sync", commands: COMMAND_DEFINITIONS.length }));

    return true;
  });
};
