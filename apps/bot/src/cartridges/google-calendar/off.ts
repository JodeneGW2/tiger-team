import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { eventResponse, privateEventJson } from "../../events-access.ts";
import { GoogleCalendar, type GoogleCalendarStatus } from "./service.ts";

const BASE = "/events/api/google";

export const GOOGLE_CALENDAR_OFF_STATUS: GoogleCalendarStatus = {
  configured: false,
  connected: false,
  disconnectPending: false,
  autoSyncCalendarId: null,
};

function handleOffRequest(request: Request): Response | null {
  const url = new URL(request.url);

  if (!url.pathname.startsWith(`${BASE}/`)) return null;
  const action = url.pathname.slice(BASE.length + 1);

  if (action === "status" && request.method === "GET") return privateEventJson(GOOGLE_CALENDAR_OFF_STATUS);

  return eventResponse({ error: "Google Calendar is not configured yet." }, 503);
}

export const GoogleCalendarOff: Layer.Layer<GoogleCalendar> = Layer.succeed(
  GoogleCalendar,
  GoogleCalendar.of({
    status: () => Effect.succeed(GOOGLE_CALENDAR_OFF_STATUS),
    handleRequest: request => Effect.succeed(handleOffRequest(request)),
    runMaintenance: () => Effect.void,
  }),
);
