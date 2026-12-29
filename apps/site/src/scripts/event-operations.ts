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

export type ResponseDecoder<Result> = ReturnType<typeof Schema.decodeUnknownOption<Schema.Decoder<Result>>>;

export interface EventOperation<Result> {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly decode: ResponseDecoder<Result>;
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

const decodeBootstrap = Schema.decodeUnknownOption(eventBootstrapSchema);

const decodeSession = Schema.decodeUnknownOption(eventSessionSchema);

const decodeList = Schema.decodeUnknownOption(eventListSchema);

const decodeGuildEvent = Schema.decodeUnknownOption(guildEventSchema);

const decodeGoogleStatus = Schema.decodeUnknownOption(eventGoogleStatusSchema);

const decodeGoogleCalendars = Schema.decodeUnknownOption(eventGoogleCalendarsSchema);

const decodeAuthorize = Schema.decodeUnknownOption(authorizeSchema);

const decodeSync = Schema.decodeUnknownOption(syncSchema);

const decodeOk = Schema.decodeUnknownOption(okSchema);

const decodeRosterList = Schema.decodeUnknownOption(listSchema);

const decodeRoster = Schema.decodeUnknownOption(rosterSchema);

const decodeAssistantReply = Schema.decodeUnknownOption(assistantReplySchema);

function operation<Result>(
  method: EventOperation<Result>["method"],
  path: string,
  decode: ResponseDecoder<Result>,
  recovery: EventOperation<Result>["recovery"] = "session",
  timeoutMs = 15_000,
): EventOperation<Result> {
  return { method, path, decode, recovery, timeoutMs };
}

const eventPath = (id: string) => `events/${encodeURIComponent(id)}`;

export const eventOperations = {
  bootstrap: operation("GET", "bootstrap", decodeBootstrap),
  session: operation("GET", "session", decodeSession),
  list: (params: URLSearchParams) => operation("GET", `events?${params}`, decodeList),
  read: (id: string) => operation("GET", eventPath(id), decodeGuildEvent),
  signup: (id: string) => operation("POST", `${eventPath(id)}/signup`, decodeGuildEvent),
  publish: (id: string) => operation("POST", `${eventPath(id)}/publish`, decodeGuildEvent),
  cancel: (id: string) => operation("POST", `${eventPath(id)}/cancel`, decodeGuildEvent),
  cancelSeries: (id: string) => operation("POST", `raids/${encodeURIComponent(id)}/cancel-series`, decodeGuildEvent),
  create: (endpoint: RunEndpoint) => operation("POST", endpoint, decodeGuildEvent, "new-run"),
  update: (endpoint: RunEndpoint, id: string) => operation("PATCH", `${endpoint}/${encodeURIComponent(id)}`, decodeGuildEvent),
  googleStatus: operation("GET", "google/status", decodeGoogleStatus, "google"),
  googleCalendars: operation("GET", "google/calendars", decodeGoogleCalendars, "google"),
  googleAuthorize: operation("POST", "google/authorize", decodeAuthorize, "google"),
  googleDisconnect: operation("POST", "google/disconnect", decodeOk, "google"),
  googleSync: operation("POST", "google/sync", decodeSync, "google"),
  googleAutoSync: operation("POST", "google/auto-sync", decodeOk, "google"),
  rosters: operation("GET", "rosters", decodeRosterList, "roster"),
  roster: (id: number) => operation("GET", `rosters/${id}`, decodeRoster, "roster"),
  saveRoster: (id: number) => operation("POST", `rosters/${id}`, decodeOk, "roster"),
  askRoster: (id: number) => operation("POST", `rosters/${id}/assistant`, decodeAssistantReply, "roster", 90_000),
} as const;
