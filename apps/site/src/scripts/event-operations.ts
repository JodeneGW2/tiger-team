import * as Schema from "effect/Schema";
import {
  eventBootstrapSchema,
  eventGoogleCalendarsSchema,
  eventGoogleStatusSchema,
  eventListSchema,
  eventSessionSchema,
  guildEventSchema,
} from "../lib/events.ts";
import { assistantReplySchema, listSchema, okSchema, rosterSchema } from "./roster-model.ts";

export interface EventOperation<Result> {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly schema: Schema.Decoder<Result>;
  readonly recovery: "session" | "new-run" | "google" | "roster";
  readonly timeoutMs: number;
}

export interface EventRequestOptions {
  readonly body?: string;
  readonly key?: string;
  readonly signal?: AbortSignal | undefined;
  readonly onText?: (text: string) => void;
  readonly onRefusal?: () => void;
}

export type Request = <Result>(operation: EventOperation<Result>, options?: EventRequestOptions) => Promise<Result>;

export type RunEndpoint = "dungeons" | "battlegrounds" | "raids";

const authorizeSchema = Schema.Struct({ url: Schema.String });

const syncSchema = Schema.Struct({ ok: Schema.Literal(true), url: Schema.String });

function operation<Result>(
  method: EventOperation<Result>["method"],
  path: string,
  schema: Schema.Decoder<Result>,
  recovery: EventOperation<Result>["recovery"] = "session",
  timeoutMs = 15_000,
): EventOperation<Result> {
  return { method, path, schema, recovery, timeoutMs };
}

const eventPath = (id: string) => `events/${encodeURIComponent(id)}`;

export const eventOperations = {
  bootstrap: operation("GET", "bootstrap", eventBootstrapSchema),
  session: operation("GET", "session", eventSessionSchema),
  list: (params: URLSearchParams) => operation("GET", `events?${params}`, eventListSchema),
  read: (id: string) => operation("GET", eventPath(id), guildEventSchema),
  signup: (id: string) => operation("POST", `${eventPath(id)}/signup`, guildEventSchema),
  publish: (id: string) => operation("POST", `${eventPath(id)}/publish`, guildEventSchema),
  cancel: (id: string) => operation("POST", `${eventPath(id)}/cancel`, guildEventSchema),
  cancelSeries: (id: string) => operation("POST", `raids/${encodeURIComponent(id)}/cancel-series`, guildEventSchema),
  create: (endpoint: RunEndpoint) => operation("POST", endpoint, guildEventSchema, "new-run"),
  update: (endpoint: RunEndpoint, id: string) => operation("PATCH", `${endpoint}/${encodeURIComponent(id)}`, guildEventSchema),
  googleStatus: operation("GET", "google/status", eventGoogleStatusSchema, "google"),
  googleCalendars: operation("GET", "google/calendars", eventGoogleCalendarsSchema, "google"),
  googleAuthorize: operation("POST", "google/authorize", authorizeSchema, "google"),
  googleDisconnect: operation("POST", "google/disconnect", okSchema, "google"),
  googleSync: operation("POST", "google/sync", syncSchema, "google"),
  googleAutoSync: operation("POST", "google/auto-sync", okSchema, "google"),
  rosters: operation("GET", "rosters", listSchema, "roster"),
  roster: (id: number) => operation("GET", `rosters/${id}`, rosterSchema, "roster"),
  saveRoster: (id: number) => operation("POST", `rosters/${id}`, okSchema, "roster"),
  askRoster: (id: number) => operation("POST", `rosters/${id}/assistant`, assistantReplySchema, "roster", 90_000),
} as const;
