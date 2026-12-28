import type { D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { DatabaseSync } from "node:sqlite";
import { dungeonOptions, decodeEventInput, roleOptions, type EventInput } from "../src/events-domain.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";

export const START = "2026-11-04T02:00:00.000Z";

export const END = "2026-11-04T04:00:00.000Z";

export const CHANNEL = "300000000000000002";

export function dungeonInput(): EventInput {
  return decodeEventInput({
    kind: "dungeon",
    title: "Deadmines",
    description: "",
    startsAt: START,
    endsAt: END,
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    capacity: 5,
    options: dungeonOptions,
    reminderMinutes: [30],
    repeat: null,
  });
}

export function raidInput(options: { readonly optional?: boolean; readonly unofficial?: boolean; readonly dps?: number; readonly capacity?: number } = {}): EventInput {
  const dps = options.dps ?? 7;
  const capacity = options.capacity ?? 10;

  return decodeEventInput({
    kind: "raid",
    optional: options.optional ?? true,
    unofficial: options.unofficial ?? false,
    title: "Karazhan",
    description: "",
    startsAt: START,
    endsAt: END,
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    capacity,
    options: roleOptions({ tank: 1, healer: capacity - dps - 1, dps }),
    reminderMinutes: [30],
    repeat: null,
  });
}

export function makeStore() {
  const database = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(database);
  const store = new EventStore(sql);

  return { database, sql, store };
}

export const BOT = "100000000000000001";

export function stubDiscordFetch(onCall?: () => void): typeof fetch {
  return async (input, init) => {
    onCall?.();
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === "/users/@me") return Response.json({ id: BOT });

    if (method === "GET" && path.endsWith("/emojis")) return Response.json([]);

    if (method === "GET" && path.includes("/messages/")) return Response.json({ id: "900000000000000001" });

    if (method === "POST" && path.endsWith("/threads")) return Response.json({ id: "900000000000000002" });

    if (method === "PATCH") return Response.json({ id: "900000000000000001" });

    if (method === "PUT" || method === "DELETE") return new Response(null, { status: 204 });

    return Response.json([]);
  };
}

export function interceptSignupRun(stmt: D1PreparedStatement, run: (bound: D1PreparedStatement) => Promise<D1Result>): D1PreparedStatement {
  return {
    bind: (...values) => interceptSignupRun(stmt.bind(...values), run),
    first: () => stmt.first(),
    all: () => stmt.all(),
    run: () => run(stmt),
  };
}
