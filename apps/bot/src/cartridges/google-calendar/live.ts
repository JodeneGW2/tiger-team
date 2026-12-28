import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { eventCalendarStatus, handleEventCalendar, runEventCalendarMaintenance } from "../../events-calendar.ts";
import type { EventAccessStore } from "../../stores/event-access-store.ts";
import type { EventCalendarStore } from "../../stores/event-calendar-store.ts";
import { GoogleCalendar } from "./service.ts";

export const GoogleCalendarLive: Layer.Layer<GoogleCalendar, never, EventAccessStore | EventCalendarStore> = Layer.effect(
  GoogleCalendar,
  Effect.map(Effect.context<EventAccessStore | EventCalendarStore>(), services =>
    GoogleCalendar.of({
      status: (env, memberId) => Effect.provideContext(eventCalendarStatus(env, memberId), services),
      handleRequest: (request, env, actor, transport, now) =>
        Effect.provideContext(handleEventCalendar(request, env, actor, transport, now), services),
      runMaintenance: (env, transport, now) =>
        Effect.provideContext(runEventCalendarMaintenance(env, transport, now), services),
    }),
  ),
);
