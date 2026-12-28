import { createActivityTransport, type ActivitySdk, type activityConfigSchema } from "../lib/activity-transport.ts";
import type { EventTransport } from "../lib/event-transport.ts";

export function createBrowserActivityTransport(config: typeof activityConfigSchema.Type, createSdk: () => ActivitySdk): EventTransport {
  return createActivityTransport(config, createSdk, fetch, 15_000, location.hostname.endsWith(".discordsays.com") ? "/" : "/activity/");
}
