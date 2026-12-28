import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { EventAccessEnv, EventActor } from "../../events-access.ts";
import type { EventNamespace } from "../../events-object.ts";
import type { D1Failed } from "../../stores/d1.ts";

export interface GoogleCalendarStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly disconnectPending: boolean;
  readonly autoSyncCalendarId: string | null;
}

export interface GoogleCalendarEnv extends EventAccessEnv {
  readonly GOOGLE_CLIENT_ID?: string;
  readonly GOOGLE_CLIENT_SECRET?: string;
  readonly EVENT_OBJECT?: EventNamespace;
}

export interface GoogleCalendarService {
  readonly status: (env: GoogleCalendarEnv, memberId: string) => Effect.Effect<GoogleCalendarStatus, D1Failed>;
  readonly handleRequest: (
    request: Request,
    env: GoogleCalendarEnv,
    actor: EventActor,
    transport: DiscordFetch,
    now: string,
  ) => Effect.Effect<Response | null>;
  readonly runMaintenance: (
    env: GoogleCalendarEnv,
    transport: DiscordFetch,
    now: string,
  ) => Effect.Effect<void, D1Failed>;
}

export class GoogleCalendar extends Context.Service<GoogleCalendar, GoogleCalendarService>()(
  "@tiger/bot/cartridges/GoogleCalendar",
) {}
