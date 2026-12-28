import { guildLocalDate } from "../stores/guild-date.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import { MAX_AWAY_LIST, isRaidRank } from "../stores/member-policy.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import {
  AWAY_LIST_UNAVAILABLE_MESSAGE,
  AWAY_REASONS,
  type CalendarAwayNotice,
  type MyTimeOffNotice,
  type MyTimeOffReply,
  type MyTimeOffWireReply,
} from "./away-data.ts";
import { Refusal, RequestTime, defineContract, implement, lazyValue } from "./contract.ts";
import { IgnoredArguments, emptyParameters } from "./effect-parameters.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const MY_TIME_OFF_DESCRIPTION = "Read the caller's own open /away notices (from today). Each has noticeId, from, to (both days included) and reason (work, family, travel, other). Use it before remove_my_time_off, and to check whether a notice exists already.";

export const AWAY_LIST_NOT_MEMBER_MESSAGE = "Only active members have away notices.";

export const AWAY_LIST_SOURCES = ["chat", "addon"] as const;

export const AwayListSource = Schema.Literals(AWAY_LIST_SOURCES);

export type AwayListSource = typeof AwayListSource.Type;

const AwayReasonSchema = Schema.Literals(AWAY_REASONS);

export const MyTimeOffNoticeSchema = Schema.Struct({
  noticeId: Schema.String.check(Schema.isMinLength(1)),
  from: Schema.String,
  to: Schema.String,
  reason: AwayReasonSchema,
});

export const MyTimeOffWireOutput = Schema.Struct({
  today: Schema.String,
  count: Schema.Int,
  more: Schema.Int,
  notices: Schema.Array(MyTimeOffNoticeSchema),
});

export const EmptyAwayList = Schema.Struct({
  outcome: Schema.Literal("empty"),
  source: AwayListSource,
  today: Schema.String,
  count: Schema.Literal(0),
  more: Schema.Literal(0),
  notices: Schema.Tuple([]),
});

export const LoadedAwayList = Schema.Struct({
  outcome: Schema.Literal("loaded"),
  source: AwayListSource,
  today: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  more: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  notices: Schema.Array(MyTimeOffNoticeSchema).check(Schema.isMinLength(1)),
});

export const AwayListOutput = Schema.Union([LoadedAwayList, EmptyAwayList]);

export type AwayListOutput = typeof AwayListOutput.Type;

export const AwayListRefusalStatus = Schema.Literal(403);

export type AwayListRefusalStatus = typeof AwayListRefusalStatus.Type;

export const AwayListRefusalReason = Schema.Literal("not_member");

export type AwayListRefusalReason = typeof AwayListRefusalReason.Type;

export const AwayListUnavailableReason = Schema.Literals(["access", "read"]);

export type AwayListUnavailableReason = typeof AwayListUnavailableReason.Type;

export const RefusedAwayList = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: AwayListSource,
  reason: AwayListRefusalReason,
  status: AwayListRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceAwayList = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: AwayListSource,
  reason: AwayListUnavailableReason,
  message: Schema.String,
});

export const AwayListFailure = Schema.Union([RefusedAwayList, UnavailableEvidenceAwayList]);

export type AwayListFailure = typeof AwayListFailure.Type;

export class AwayListDenied extends Schema.TaggedError<AwayListDenied>()("AwayListDenied", {
  status: AwayListRefusalStatus,
  reason: AwayListRefusalReason,
  message: Schema.String,
}) {}

export class AwayListEvidenceUnavailable extends Schema.TaggedError<AwayListEvidenceUnavailable>()("AwayListEvidenceUnavailable", {
  reason: AwayListUnavailableReason,
  message: Schema.String,
}) {}

export type AwayListPage =
  | { readonly status: "ok"; readonly notices: readonly MyTimeOffNotice[]; readonly omittedCount: number }
  | { readonly status: "not_member" };

export interface AuthorizedAwayList {
  readonly memberId: string;
  readonly rank: string;
  readonly list: (
    now: string,
  ) => Effect.Effect<AwayListPage, AwayListEvidenceUnavailable>;
}

export interface AwayListAccessRequest {
  readonly source: AwayListSource;
}

export class AwayListRequest extends Context.Service<AwayListRequest, {
  readonly source: AwayListSource;
}>()("tiger/capabilities/AwayListRequest") {}

export class AwayListAccess extends Context.Service<AwayListAccess, {
  readonly authorize: (
    request: AwayListAccessRequest,
  ) => Effect.Effect<AuthorizedAwayList, AwayListDenied | AwayListEvidenceUnavailable>;
}>()("tiger/capabilities/AwayListAccess") {}

const myTimeOffParameters = lazyValue((): JsonSchema.JsonSchema => emptyParameters());

export const myTimeOffContract = defineContract({
  name: "my_time_off",
  description: MY_TIME_OFF_DESCRIPTION,
  access: AGENT_TOOLS.my_time_off,
  get parameters(): JsonSchema.JsonSchema {
    return myTimeOffParameters();
  },
  input: IgnoredArguments,
  output: AwayListOutput,
  failure: AwayListFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

function refuseAwayList(
  source: AwayListSource,
  status: AwayListRefusalStatus,
  reason: AwayListRefusalReason,
  message: string,
): Effect.Effect<never, AwayListFailure> {
  return Effect.fail<AwayListFailure>({ outcome: "refused", source, reason, status, message });
}

function failAwayListUnavailable(
  source: AwayListSource,
  reason: AwayListUnavailableReason,
  message: string,
): Effect.Effect<never, AwayListFailure> {
  return Effect.fail<AwayListFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

export const myTimeOff = implement(myTimeOffContract, () => Effect.gen(function*() {
  const { source } = yield* AwayListRequest;
  const { authorize } = yield* AwayListAccess;
  const { now } = yield* RequestTime;

  const authorized = yield* authorize({ source }).pipe(Effect.catchTags({
    AwayListDenied: denied => refuseAwayList(source, denied.status, denied.reason, denied.message),
    AwayListEvidenceUnavailable: missing => failAwayListUnavailable(source, missing.reason, missing.message),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const today = guildLocalDate(now);

  if (!isRaidRank(authorized.rank)) {
    return {
      outcome: "empty",
      source,
      today,
      count: 0,
      more: 0,
      notices: [],
    };
  }

  const page = yield* authorized.list(now).pipe(
    Effect.catchTag("AwayListEvidenceUnavailable", missing => failAwayListUnavailable(source, missing.reason, missing.message)),
  );

  if (page.status === "not_member") {
    return yield* refuseAwayList(source, 403, "not_member", AWAY_LIST_NOT_MEMBER_MESSAGE);
  }

  if (!Number.isInteger(page.omittedCount) || page.omittedCount < 0) {
    return yield* failAwayListUnavailable(source, "read", AWAY_LIST_UNAVAILABLE_MESSAGE);
  }

  const notices = page.notices.slice(0, MAX_AWAY_LIST);
  const more = page.notices.length > MAX_AWAY_LIST ? Math.max(page.omittedCount, 1) : page.omittedCount;

  if (notices.length === 0) {
    if (more > 0) {
      return yield* failAwayListUnavailable(source, "read", AWAY_LIST_UNAVAILABLE_MESSAGE);
    }

    return {
      outcome: "empty",
      source,
      today,
      count: 0,
      more: 0,
      notices: [],
    };
  }

  if (notices.length < MAX_AWAY_LIST && more > 0) {
    return yield* failAwayListUnavailable(source, "read", AWAY_LIST_UNAVAILABLE_MESSAGE);
  }

  return {
    outcome: "loaded",
    source,
    today,
    count: notices.length,
    more,
    notices,
  };
}));

export function projectMyTimeOffOutput(output: AwayListOutput): MyTimeOffReply {
  return {
    today: output.today,
    count: output.count,
    more: output.more,
    notices: output.notices,
  };
}

export function projectCalendarAway(output: AwayListOutput): readonly CalendarAwayNotice[] {
  return output.notices.map(item => ({
    id: item.noticeId,
    from: item.from,
    to: item.to,
    reason: item.reason,
  }));
}

export function projectMyTimeOffTool<R>(
  read: () => Effect.Effect<MyTimeOffWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(myTimeOffContract, { output: MyTimeOffWireOutput, failure: Refusal }, () => read());
}
