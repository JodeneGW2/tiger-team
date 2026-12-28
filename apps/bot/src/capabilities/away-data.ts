export const AWAY_REASONS = ["work", "family", "travel", "other"] as const;

export interface AwayFiling {
  readonly from: string;
  readonly to: string;
  readonly reason: typeof AWAY_REASONS[number];
}

export interface AwayNotice {
  readonly noticeId?: string;
  readonly from: string;
  readonly to: string;
  readonly reason: typeof AWAY_REASONS[number];
}

export type AwayFiled =
  | { readonly outcome: "saved"; readonly notice: AwayNotice; readonly withdrawnSignups: number; readonly message: string }
  | { readonly outcome: "unchanged"; readonly notice: AwayNotice; readonly message: string }
  | { readonly error: string; readonly retryable?: true };

export const GUILD_TIME_OFF_OPEN_END = "9999-12-31";

export const GUILD_TIME_OFF_BASIS = "Notices filed with /away by current members. A member who did not file one is not listed.";

export interface GuildNotice {
  readonly member: string;
  readonly mention: string;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}

export interface GuildTimeOffRange {
  readonly from: string;
  readonly to: string | null;
}

export interface GuildTimeOffReply {
  readonly basis: string;
  readonly today: string;
  readonly range: GuildTimeOffRange;
  readonly count: number;
  readonly truncated: boolean;
  readonly notices: readonly GuildNotice[];
}

export type GuildTimeOffWireReply = GuildTimeOffReply | { readonly error: string };

export const GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE = "Time-off access could not be checked. Try again.";

export const GUILD_TIME_OFF_UNAVAILABLE_MESSAGE = "The time-off list is unavailable. Try again.";

export class GuildTimeOffReadError extends Error {
  constructor(reason: "access" | "read") {
    super(reason === "access" ? GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE : GUILD_TIME_OFF_UNAVAILABLE_MESSAGE);
  }
}

export interface MyTimeOffNotice {
  readonly noticeId: string;
  readonly from: string;
  readonly to: string;
  readonly reason: typeof AWAY_REASONS[number];
}

export interface MyTimeOffReply {
  readonly today: string;
  readonly count: number;
  readonly more: number;
  readonly notices: readonly MyTimeOffNotice[];
}

export type MyTimeOffWireReply = MyTimeOffReply | { readonly error: string };

export interface CalendarAwayNotice {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly reason: typeof AWAY_REASONS[number];
}

export const AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE = "Away notice access could not be checked. Try again.";

export const AWAY_LIST_UNAVAILABLE_MESSAGE = "Your away notices are unavailable. Try again.";

export class AwayListReadError extends Error {
  constructor(reason: "access" | "read") {
    super(reason === "access" ? AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE : AWAY_LIST_UNAVAILABLE_MESSAGE);
  }
}
