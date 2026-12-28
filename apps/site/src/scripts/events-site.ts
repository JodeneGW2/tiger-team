import { postEventsLogout, requestEventsApi } from "../client/events.ts";
import { startEvents } from "./events-app.ts";
import type { EventTransport } from "../lib/event-transport.ts";

const transport: EventTransport = {
  surface: "website",
  connect: async () => null,
  request: requestEventsApi,
  async logout(csrfToken) {
    const response = await postEventsLogout(csrfToken);

    if (!response.ok && response.status !== 303 && response.type !== "opaqueredirect") throw new Error("Sign out failed. Try again.");
    location.assign("/events/auth/login");
  },
  clear() {},
  onDisconnect() {},
  async openWebsite() { location.assign("/events"); },
};

const root = document.querySelector<HTMLElement>("[data-events-app]");

if (root !== null) startEvents(root, transport);
