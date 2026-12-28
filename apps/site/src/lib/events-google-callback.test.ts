import assert from "node:assert/strict";
import { test } from "node:test";
import { startEvents } from "../scripts/events-app.ts";
import { googleSectionHidden, type mountEvents } from "../scripts/events-ui.ts";
import type { Model } from "../scripts/events-model.ts";
import type { EventTransport } from "../lib/event-transport.ts";

function installFakeBrowser(t: test.TestContext, href: string) {
  const keys = ["window", "document", "location", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"] as const;

  t.after(() => {
    for (const key of keys) Reflect.deleteProperty(globalThis, key);
  });

  Object.defineProperty(globalThis, "window", {
    value: {
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      setTimeout,
      clearTimeout,
      innerHeight: 900,
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "document", {
    value: {
      hidden: false,
      activeElement: null,
      addEventListener() {},
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "location", {
    value: { href, hash: "", assign() {} },
    configurable: true,
  });

  Object.defineProperty(globalThis, "MutationObserver", {
    value: class {
      observe() {}
      disconnect() {}
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "requestAnimationFrame", { value: () => 0, configurable: true });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { value() {}, configurable: true });
}

async function runEventsBootstrap(t: test.TestContext, href: string, request: EventTransport["request"]) {
  installFakeBrowser(t, href);
  let model: Model | undefined;

  const fakeMount: typeof mountEvents = (_container, initial) => {
    model = initial;

    return {
      get: () => model ?? initial,
      patch: (changes: Partial<Model>) => { model = { ...(model ?? initial), ...changes }; },
      focus() {},
      scroll() {},
      send() {},
      dispose() {},
    };
  };

  const rootEl = { remove() {} };

  const appEl = {
    dataset: { layout: "focused" },
    querySelector(selector: string) {
      return selector === "[data-events-root]" ? rootEl : null;
    },
  };

  const transport: EventTransport = {
    surface: "website",
    async connect() {
      return null;
    },
    request,
    async logout() {},
    clear() {},
    onDisconnect() {},
    async openWebsite() {},
  };

  startEvents(Object.assign(appEl), transport, fakeMount);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(model !== undefined);

  return model;
}

test("google=connected preserves the calendar load error and retry control when loading calendars fails", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: true, autoSyncCalendarId: null, disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    if (path === "google/calendars") {
      return Response.json({ message: "Calendar list unavailable." }, { status: 500 });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.googleNotice.failed, true, "googleNotice stays in failed state");
  assert.match(model.googleNotice.message, /Calendar list unavailable\./u);
  assert.notEqual(model.googleNotice.message, "Google Calendar connected.");
  assert.equal(model.google?.configured, true, "google section stays configured so the error and retry control stay visible");
  assert.equal(model.settings, true, "google settings stays open so the error and retry control stay visible");
});

test("null google status in bootstrap keeps the disclosure visible with the error and retry control", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: null,
        events: [],
        nextCursor: null,
      });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.google, null);
  assert.equal(model.googleNotice.failed, true);
  assert.equal(model.googleNotice.message, "The calendar connection could not be checked.");
  assert.equal(model.settings, true);
  assert.equal(googleSectionHidden(model), false, "google section stays visible when google status is null and an error notice exists");
  assert.equal(
    googleSectionHidden({
      google: { configured: false, connected: false, autoSyncCalendarId: null, disconnectPending: false },
      googleNotice: { message: "", failed: false },
    }),
    true,
    "google section stays hidden when unconfigured and no error notice exists",
  );
});

test("google=connected does not claim connected when bootstrap reports a disconnected account", async t => {
  const model = await runEventsBootstrap(t, "https://tiger.test/events?google=connected", async path => {
    if (path === "bootstrap") {
      return Response.json({
        session: { memberId: "1", displayName: "Officer", csrfToken: "csrf-1", canManage: true, canManageRosters: false },
        google: { configured: true, connected: false, autoSyncCalendarId: null, disconnectPending: false },
        events: [],
        nextCursor: null,
      });
    }

    throw new Error(`Unexpected path: ${path}`);
  });

  assert.equal(model.google?.connected, false);
  assert.equal(model.googleNotice.message, "");
  assert.equal(model.settings, true);
});
