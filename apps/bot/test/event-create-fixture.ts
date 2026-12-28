import type { DatabaseSync } from "node:sqlite";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import type { EventActor } from "../src/events-access.ts";
import { decodeEventInput, type EventInput } from "../src/events-domain.ts";

export const OFFICER = "400000000000000002";

export const OFFICER_ROLE = "600000000000000001";

export const FUTURE_START = "2026-11-10T01:00:00.000Z";

export const FUTURE_END = "2026-11-10T03:00:00.000Z";

export const EVENTS_CHANNEL = "300000000000000004";

export function makeActor(overrides: Partial<EventActor> = {}): EventActor {
  return {
    memberId: OFFICER,
    displayName: "Officer One",
    roles: [OFFICER_ROLE],
    canManage: true,
    canManageRosters: true,
    isOwner: false,
    ...overrides,
  };
}

export function officerWebsiteRequest(now: string) {
  return { memberId: OFFICER, verifiedMember: makeActor(), source: "website" as const, now, requireOfficer: true };
}

export function generalInput(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "general",
    title: "Guild Meeting",
    description: "Synthetic notes",
    startsAt: FUTURE_START,
    endsAt: FUTURE_END,
    timeZone: "America/Chicago",
    channelId: EVENTS_CHANNEL,
    status: "published",
    capacity: null,
    options: [{ id: "attending", label: "Attend", capacity: null }],
    reminderMinutes: [15],
    ...overrides,
  });
}

export function eventSessions(database: DatabaseSync, secret: string) {
  const createWebSession = async (memberId: string) => {
    const token = memberId.slice(-16).padStart(32, "a");

    database.prepare("INSERT OR REPLACE INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(token), memberId, "2026-12-01T00:00:00.000Z");

    return { token, csrf: await applicationSignatures(secret).sign("csrf", `events:${token}`) };
  };

  const createActivitySession = async (memberId: string) => {
    const token = memberId.slice(-16).padStart(32, "b");

    database.prepare("INSERT OR REPLACE INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(token), memberId, "2026-12-01T00:00:00.000Z");

    return { token, csrf: await applicationSignatures(secret).sign("activity-csrf", token) };
  };

  return { createWebSession, createActivitySession };
}
