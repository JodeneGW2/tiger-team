import { activityMode } from "../src/events-activity-mode.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { PROD_VARS } from "../prod-vars.ts";
import { registrationTarget, syncCommands } from "../src/command-registration.ts";
import type { RegistrationResult, RegistrationTarget } from "../src/command-registration.ts";

const proxy = (): boolean => Boolean(process.env.AGENT_VAULT_VAULT);

export async function syncFromShell(target: RegistrationTarget, token: string, fetcher: typeof fetch = fetch): Promise<RegistrationResult> {
  const exit = await Effect.runPromiseExit(syncCommands(target, token, withDiscordGlobalLimit(fetcher, createDiscordGlobalLimit()), proxy(), activityMode(process.env.DISCORD_ACTIVITY_MODE ?? PROD_VARS.DISCORD_ACTIVITY_MODE)));

  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

export async function runRegistration(fetcher: typeof fetch = fetch): Promise<RegistrationResult> {
  return syncFromShell(registrationTarget(PROD_VARS, process.env), process.env.DISCORD_BOT_TOKEN ?? "", fetcher);
}

if (import.meta.main) {
  runRegistration()
    .then((result) => {
      console.log(result.changed ? `Registered ${result.commandCount} commands.` : `${result.commandCount} commands are current.`);
    })
    .catch(() => {
      console.error("Discord command registration failed.");
      process.exitCode = 1;
    });
}
