import type { WorkerBinding } from "@alchemy.run/cloudflare";
import { runtimeConfig } from "../runtime-config.ts";

export const WARCRAFT_LOGS_BINDING_NAMES = ["WCL_CLIENT_ID", "WCL_CLIENT_SECRET"] as const;

export type WarcraftLogsBindingName = (typeof WARCRAFT_LOGS_BINDING_NAMES)[number];

export function warcraftLogsSecretNames(
  environment: NodeJS.ProcessEnv = process.env,
): readonly WarcraftLogsBindingName[] {
  return runtimeConfig(environment).switches.warcraftLogs ? WARCRAFT_LOGS_BINDING_NAMES : [];
}

export function warcraftLogsInheritedBindings(
  environment: NodeJS.ProcessEnv = process.env,
): Extract<WorkerBinding, { type: "inherit" }>[] {
  return warcraftLogsSecretNames(environment).map(name => ({ type: "inherit", name }));
}
