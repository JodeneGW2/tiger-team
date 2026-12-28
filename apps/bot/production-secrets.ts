import type { WorkerBinding } from "@alchemy.run/cloudflare";
import { runtimeConfig } from "./runtime-config.ts";
import { googleCalendarSecretNames } from "./cartridges/google-calendar.infra.ts";
import { auctionHouseSecretNames } from "./cartridges/auction-house.infra.ts";
import { warcraftLogsSecretNames } from "./cartridges/warcraftlogs.infra.ts";

export const PRODUCTION_SECRET_NAMES = [
  "DISCORD_BOT_TOKEN",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_PUBLIC_KEY",
  "FORM_SECRET",
  "DISCORD_MENTION_HOOK_SECRET",
  "AGENT_RUN_TOKEN_SECRET",
  "GIPHY_API_KEY",
  "KLIPY_API_KEY",
] as const;

export const AGENT_EVAL_SECRET_NAMES = ["AGENT_EVAL_SECRET"] as const;

export const GOOGLE_CALENDAR_SECRET_NAMES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;

export const WARCRAFT_LOGS_SECRET_NAMES = ["WCL_CLIENT_ID", "WCL_CLIENT_SECRET"] as const;

export const BLIZZARD_SECRET_NAMES = ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"] as const;

export const INCIDENT_FIXER_SECRET_NAMES = ["INCIDENT_FIXER_WEBHOOK_URL"] as const;

export function coreProductionSecretNames(environment: NodeJS.ProcessEnv = process.env): readonly string[] {
  const { switches } = runtimeConfig(environment);

  return [
    ...PRODUCTION_SECRET_NAMES,
    ...switches.agentEval ? AGENT_EVAL_SECRET_NAMES : [],
    ...switches.incidentFixer ? INCIDENT_FIXER_SECRET_NAMES : [],
  ];
}

export function productionSecretNames(environment: NodeJS.ProcessEnv = process.env): readonly string[] {
  const { switches } = runtimeConfig(environment);

  return [
    ...PRODUCTION_SECRET_NAMES,
    ...switches.agentEval ? AGENT_EVAL_SECRET_NAMES : [],
    ...googleCalendarSecretNames(environment),
    ...warcraftLogsSecretNames(environment),
    ...auctionHouseSecretNames(environment),
    ...switches.incidentFixer ? INCIDENT_FIXER_SECRET_NAMES : [],
  ];
}

export function coreInheritedProductionSecrets(
  environment: NodeJS.ProcessEnv = process.env,
): Extract<WorkerBinding, { type: "inherit" }>[] {
  return coreProductionSecretNames(environment).map(name => ({ type: "inherit", name }));
}

export function inheritedProductionSecrets(): Extract<WorkerBinding, { type: "inherit" }>[] {
  return productionSecretNames().map(name => ({ type: "inherit", name }));
}
