import type { WorkerBinding } from "@alchemy.run/cloudflare";
import { runtimeConfig } from "../runtime-config.ts";

export const GOOGLE_CALENDAR_BINDING_NAMES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;

export type GoogleCalendarBindingName = (typeof GOOGLE_CALENDAR_BINDING_NAMES)[number];

export function googleCalendarSecretNames(
  environment: NodeJS.ProcessEnv = process.env,
): readonly GoogleCalendarBindingName[] {
  return runtimeConfig(environment).switches.googleCalendar ? GOOGLE_CALENDAR_BINDING_NAMES : [];
}

export function googleCalendarInheritedBindings(
  environment: NodeJS.ProcessEnv = process.env,
): Extract<WorkerBinding, { type: "inherit" }>[] {
  return googleCalendarSecretNames(environment).map(name => ({ type: "inherit", name }));
}
