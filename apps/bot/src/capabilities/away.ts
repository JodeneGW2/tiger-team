import { guildLocalDate } from "../stores/guild-date.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import { MAX_GUILD_TIME_OFF_NOTICES } from "../stores/membership-store.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import {
  GUILD_TIME_OFF_BASIS,
  GUILD_TIME_OFF_UNAVAILABLE_MESSAGE,
  GUILD_TIME_OFF_OPEN_END,
  type GuildNotice,
  type GuildTimeOffRange,
  type GuildTimeOffReply,
  type GuildTimeOffWireReply,
} from "./away-data.ts";
import { Refusal, RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { CalendarDate, jsonInputWithMessage, strictParameters } from "./effect-parameters.ts";
import { parseArguments } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export const AWAY_REMOVE_INVALID_MESSAGE = "Give the noticeId from my_time_off. Nothing was changed.";

const GUILD_TIME_OFF_DESCRIPTION = "List the vacation and time-off notices that members filed with /away. Officers only. With no arguments, returns every notice that is current or upcoming from today (guild time). Give from and/or to (YYYY-MM-DD) for a date range, such as the date of one raid. Each notice has the member, from and to dates (both days included) and the reason kind (work, family, travel, other).";

const GUILD_TIME_OFF_FIELDS = {
  from: "First day of the range, YYYY-MM-DD. Default: today in guild time.",
  to: "Last day of the range, YYYY-MM-DD. Default: no end.",
} as const;

export const GUILD_TIME_OFF_INVALID_MESSAGE = "Give optional from and to dates as YYYY-MM-DD only.";

export const GUILD_TIME_OFF_DENIED_MESSAGE = "Only current officers and the GM can read the time-off list.";

export const GUILD_TIME_OFF_REVERSED_DATES_MESSAGE = "The to date is before the from date.";

export const GuildTimeOffInput = Schema.Struct({
  from: Schema.optionalKey(CalendarDate.annotate({ description: GUILD_TIME_OFF_FIELDS.from })),
  to: Schema.optionalKey(CalendarDate.annotate({ description: GUILD_TIME_OFF_FIELDS.to })),
});

export type GuildTimeOffInput = typeof GuildTimeOffInput.Type;

const GuildNoticeSchema = Schema.Struct({
  member: Schema.String, mention: Schema.String, from: Schema.String, to: Schema.String, reason: Schema.String,
});

const GuildTimeOffRangeSchema = Schema.Struct({ from: Schema.String, to: Schema.NullOr(Schema.String) });

export const GuildTimeOffWireOutput = Schema.Struct({
  basis: Schema.String, today: Schema.String, range: GuildTimeOffRangeSchema,
  count: Schema.Int, truncated: Schema.Boolean, notices: Schema.Array(GuildNoticeSchema),
});

export const EmptyGuildTimeOff = Schema.Struct({
  outcome: Schema.Literal("empty"),
  basis: Schema.String,
  today: Schema.String,
  range: GuildTimeOffRangeSchema,
  count: Schema.Literal(0),
  truncated: Schema.Literal(false),
  notices: Schema.Tuple([]),
});

export const LoadedGuildTimeOff = Schema.Struct({
  outcome: Schema.Literal("loaded"),
  basis: Schema.String,
  today: Schema.String,
  range: GuildTimeOffRangeSchema,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  truncated: Schema.Boolean,
  notices: Schema.Array(GuildNoticeSchema).check(Schema.isMinLength(1)),
});

export const GuildTimeOffOutput = Schema.Union([LoadedGuildTimeOff, EmptyGuildTimeOff]);

export type GuildTimeOffOutput = typeof GuildTimeOffOutput.Type;

export const GuildTimeOffRefusalStatus = Schema.Literals([400, 403]);

export type GuildTimeOffRefusalStatus = typeof GuildTimeOffRefusalStatus.Type;

export const GuildTimeOffRefusalReason = Schema.Literals(["not_officer", "reversed_dates"]);

export type GuildTimeOffRefusalReason = typeof GuildTimeOffRefusalReason.Type;

export const GuildTimeOffUnavailableReason = Schema.Literals(["access", "read"]);

export type GuildTimeOffUnavailableReason = typeof GuildTimeOffUnavailableReason.Type;

export const RefusedGuildTimeOff = Schema.Struct({
  outcome: Schema.Literal("refused"),
  reason: GuildTimeOffRefusalReason,
  status: GuildTimeOffRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceGuildTimeOff = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  reason: GuildTimeOffUnavailableReason,
  message: Schema.String,
});

export const GuildTimeOffFailure = Schema.Union([RefusedGuildTimeOff, UnavailableEvidenceGuildTimeOff]);

export type GuildTimeOffFailure = typeof GuildTimeOffFailure.Type;

export class GuildTimeOffDenied extends Schema.TaggedError<GuildTimeOffDenied>()("GuildTimeOffDenied", {
  status: GuildTimeOffRefusalStatus,
  reason: GuildTimeOffRefusalReason,
  message: Schema.String,
}) {}

export class GuildTimeOffEvidenceUnavailable extends Schema.TaggedError<GuildTimeOffEvidenceUnavailable>()("GuildTimeOffEvidenceUnavailable", {
  reason: GuildTimeOffUnavailableReason,
  message: Schema.String,
}) {}

export type GuildTimeOffPage =
  | { readonly status: "ok"; readonly notices: readonly GuildNotice[]; readonly truncated: boolean }
  | { readonly status: "denied" };

export interface GuildTimeOffReadRequest {
  readonly from: string;
  readonly to: string;
  readonly limit: number;
}

export interface AuthorizedGuildTimeOff {
  readonly memberId: string;
  readonly list: (
    request: GuildTimeOffReadRequest,
  ) => Effect.Effect<GuildTimeOffPage, GuildTimeOffEvidenceUnavailable>;
}

export class GuildTimeOffAccess extends Context.Service<GuildTimeOffAccess, {
  readonly authorize: () => Effect.Effect<AuthorizedGuildTimeOff, GuildTimeOffDenied | GuildTimeOffEvidenceUnavailable>;
}>()("tiger/capabilities/GuildTimeOffAccess") {}

export const guildTimeOffContract = defineContract({
  name: "guild_time_off",
  description: GUILD_TIME_OFF_DESCRIPTION,
  access: AGENT_TOOLS.guild_time_off,
  get parameters(): JsonSchema.JsonSchema {
    return strictParameters(GuildTimeOffInput);
  },
  input: jsonInputWithMessage(GuildTimeOffInput, GUILD_TIME_OFF_INVALID_MESSAGE),
  decodeOptions: strictFields,
  output: GuildTimeOffOutput,
  failure: GuildTimeOffFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

function refuseGuildTimeOff(
  status: GuildTimeOffRefusalStatus,
  reason: GuildTimeOffRefusalReason,
  message: string,
): Effect.Effect<never, GuildTimeOffFailure> {
  return Effect.fail<GuildTimeOffFailure>({ outcome: "refused", reason, status, message });
}

function failGuildTimeOffUnavailable(
  reason: GuildTimeOffUnavailableReason,
  message: string,
): Effect.Effect<never, GuildTimeOffFailure> {
  return Effect.fail<GuildTimeOffFailure>({ outcome: "unavailable_evidence", reason, message });
}

export const guildTimeOff = implement(guildTimeOffContract, input => Effect.gen(function*() {
  const { authorize } = yield* GuildTimeOffAccess;
  const { now } = yield* RequestTime;

  const authorized = yield* authorize().pipe(Effect.catchTags({
    GuildTimeOffDenied: denied => refuseGuildTimeOff(denied.status, denied.reason, denied.message),
    GuildTimeOffEvidenceUnavailable: missing => failGuildTimeOffUnavailable(missing.reason, missing.message),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const today = guildLocalDate(now);
  const from = input.from ?? today;
  const to = input.to ?? GUILD_TIME_OFF_OPEN_END;

  if (to < from) {
    return yield* refuseGuildTimeOff(400, "reversed_dates", GUILD_TIME_OFF_REVERSED_DATES_MESSAGE);
  }

  const page = yield* authorized.list({ from, to, limit: MAX_GUILD_TIME_OFF_NOTICES }).pipe(
    Effect.catchTag("GuildTimeOffEvidenceUnavailable", missing => failGuildTimeOffUnavailable(missing.reason, missing.message)),
  );

  if (page.status === "denied") {
    return yield* refuseGuildTimeOff(403, "not_officer", GUILD_TIME_OFF_DENIED_MESSAGE);
  }

  const notices = page.notices.slice(0, MAX_GUILD_TIME_OFF_NOTICES);
  const truncated = page.truncated || page.notices.length > MAX_GUILD_TIME_OFF_NOTICES;
  const range: GuildTimeOffRange = { from, to: input.to ?? null };

  if (notices.length === 0) {
    if (truncated) {
      return yield* failGuildTimeOffUnavailable("read", GUILD_TIME_OFF_UNAVAILABLE_MESSAGE);
    }

    return {
      outcome: "empty",
      basis: GUILD_TIME_OFF_BASIS,
      today,
      range,
      count: 0,
      truncated: false,
      notices: [],
    };
  }

  return {
    outcome: "loaded",
    basis: GUILD_TIME_OFF_BASIS,
    today,
    range,
    count: notices.length,
    truncated,
    notices,
  };
}));

export function projectGuildTimeOffOutput(output: GuildTimeOffOutput): GuildTimeOffReply {
  return {
    basis: output.basis,
    today: output.today,
    range: output.range,
    count: output.count,
    truncated: output.truncated,
    notices: output.notices,
  };
}

export function projectGuildTimeOffTool<R>(
  read: (input: Schema.Json) => Effect.Effect<GuildTimeOffWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(guildTimeOffContract, { output: GuildTimeOffWireOutput, failure: Refusal }, raw => read(parseArguments(raw)));
}
