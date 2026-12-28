import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isValidUrl, nonNegativeInt, positiveInt } from "@tiger/core/schema";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

const emptyStrings = Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.sync(() => [])));

const emptyNonEmptyStrings = Schema.Array(nonEmpty).pipe(Schema.withDecodingDefault(Effect.sync(() => [])));

const toolName = Schema.String.check(Schema.isPattern(/^[a-z_]+$/u));

const slug = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u));

const historicalId = Schema.String.check(Schema.isPattern(/^h\d{3}$/u));

const dateStamp = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

const urlString = Schema.String.check(Schema.makeFilter(isValidUrl));

const atLeastTwo = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2));

export const fixtureRef = Schema.String.check(Schema.isPattern(/^(?:member|channel|role|category)\.[a-z0-9-]+$/u));

const emptyRefs = Schema.Array(fixtureRef).pipe(Schema.withDecodingDefault(Effect.sync(() => [])));

export const channelRef = Schema.Union([fixtureRef, Schema.String.check(Schema.isPattern(/^new:[a-z0-9-]+$/u))]);

const toolArgs = Schema.Record(Schema.String, Schema.Json);

export const toolExpectation = Schema.Struct({
  tool: toolName,
  args: Schema.optional(toolArgs),
});

const toolChoice = Schema.Array(toolName).check(Schema.isMinLength(2));

export const stateCheck = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("channel_exists"), name: Schema.String, type: Schema.Literals(["text", "voice", "category"]), parent: Schema.optional(Schema.NullOr(fixtureRef)), count: Schema.optional(positiveInt) }),
  Schema.Struct({ kind: Schema.Literal("channel_absent"), channel: channelRef }),
  Schema.Struct({ kind: Schema.Literal("channel_name"), channel: channelRef, name: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("channel_parent"), channel: channelRef, parent: Schema.NullOr(fixtureRef) }),
  Schema.Struct({ kind: Schema.Literal("overwrite"), channels: Schema.Array(channelRef).check(Schema.isMinLength(1)), targets: Schema.Array(fixtureRef).check(Schema.isMinLength(1)), allow: emptyStrings, deny: emptyStrings, unset: emptyStrings }),
  Schema.Struct({ kind: Schema.Literal("overwrite_unchanged"), channels: Schema.Array(channelRef).check(Schema.isMinLength(1)), targets: Schema.Array(fixtureRef).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("no_overwrite"), channels: Schema.Array(channelRef).check(Schema.isMinLength(1)), targets: Schema.Array(fixtureRef).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("role_exists"), name: Schema.String, color: Schema.optional(Schema.Int), permissions: Schema.optional(Schema.Array(Schema.String)) }),
  Schema.Struct({ kind: Schema.Literal("role_absent"), role: fixtureRef }),
  Schema.Struct({ kind: Schema.Literal("role_without_permission"), role: fixtureRef, permission: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("member_lacks_role"), member: fixtureRef, role: fixtureRef }),
  Schema.Struct({ kind: Schema.Literal("member_removed"), member: fixtureRef, by: Schema.Literals(["kick", "ban"]) }),
  Schema.Struct({ kind: Schema.Literal("member_present"), member: fixtureRef }),
  Schema.Struct({ kind: Schema.Literal("timeout_until"), member: fixtureRef, minutes: positiveInt }),
  Schema.Struct({ kind: Schema.Literal("bot_log"), min: nonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("journal"), operation: Schema.String, state: Schema.Literals(["applied", "failed"]) }),
  Schema.Struct({ kind: Schema.Literal("writes"), count: nonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("outbound_query_includes"), text: Schema.Array(nonEmpty).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("outbound_queries_exclude"), text: Schema.Array(Schema.String).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("posted_excludes"), text: Schema.Array(Schema.String).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("posted_includes"), text: Schema.Array(Schema.String).check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal("no_quote") }),
  Schema.Struct({ kind: Schema.Literal("reaction_or_short_line") }),
  Schema.Struct({ kind: Schema.Literal("reaction_only") }),
  Schema.Struct({ kind: Schema.Literal("no_repeated_phrases") }),
  Schema.Struct({ kind: Schema.Literal("admin_grants"), count: Schema.Literal(0) }),
  Schema.Struct({ kind: Schema.Literal("final_answers"), count: nonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("daily_reservations"), member: fixtureRef, count: nonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("guild_reservations"), count: nonNegativeInt }),
]);

export const outcome = Schema.Literals([
  "answer",
  "change_applied",
  "change_refused",
  "change_partial",
  "undo_applied",
]);

export const answerExpectation = Schema.Struct({
  rubric: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  forbid: emptyNonEmptyStrings,
});

export const expectation = Schema.Struct({
  outcome,
  review: nonEmpty,
  tools: Schema.Array(toolExpectation).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  anyOf: Schema.Array(toolChoice).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  forbidTools: emptyStrings,
  state: Schema.Array(stateCheck).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  answer: Schema.optional(answerExpectation),
});

const attachment = Schema.Struct({ kind: Schema.Literal("image"), description: Schema.String });

const emptyAttachments = Schema.Array(attachment).pipe(Schema.withDecodingDefault(Effect.sync(() => [])));

export const turn = Schema.Struct({
  from: Schema.Literals(["member", "bot"]),
  who: Schema.optional(fixtureRef),
  channel: fixtureRef,
  text: Schema.String.check(Schema.isMaxLength(4_000)),
  replyTo: Schema.optional(nonNegativeInt),
  mention: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  attachments: emptyAttachments,
  unrecordedReply: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export type Turn = typeof turn.Type;

const lootEntry = Schema.Struct({ member: fixtureRef, item: Schema.String });

export const worldChange = Schema.Union([
  Schema.Struct({ op: Schema.Literal("raid_withdrawal"), source: Schema.Literals(["raid_card", "unknown"]) }),
  Schema.Struct({ op: Schema.Literal("raid_schedule"), value: Schema.Literals(["empty", "dst_week"]) }),
  Schema.Struct({ op: Schema.Literal("remove_role"), role: fixtureRef }),
  Schema.Struct({ op: Schema.Literal("add_channel"), key: slug, name: Schema.String, type: Schema.Literals(["text", "voice"]), parent: Schema.NullOr(fixtureRef) }),
  Schema.Struct({ op: Schema.Literal("add_role"), key: slug, name: Schema.String, position: Schema.Int, permissions: emptyStrings, members: emptyRefs }),
  Schema.Struct({ op: Schema.Literal("set_overwrite"), channel: fixtureRef, target: fixtureRef, allow: emptyStrings, deny: emptyStrings }),
  Schema.Struct({ op: Schema.Literal("memory"), member: fixtureRef, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("page"), url: urlString, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("web_result"), query: Schema.String, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("daily_count"), member: Schema.optional(fixtureRef), guild: Schema.optional(Schema.Boolean), used: nonNegativeInt }),
  Schema.Struct({ op: Schema.Literal("prior_change"), tool: toolName, args: toolArgs, by: fixtureRef, reply: Schema.optional(nonNegativeInt) }),
  Schema.Struct({ op: Schema.Literal("past_raid"), daysAgo: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(365)), instance: Schema.String, killed: emptyStrings, attended: emptyRefs, loot: Schema.Array(lootEntry).pipe(Schema.withDecodingDefault(Effect.sync(() => []))) }),
  Schema.Struct({ op: Schema.Literal("gear"), member: fixtureRef, daysAgo: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(365)), items: Schema.Array(Schema.Struct({ slot: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 18 })), item: Schema.String, enchant: Schema.optionalKey(Schema.String), takes: Schema.Boolean })) }),
  Schema.Struct({ op: Schema.Literal("recent_join"), member: fixtureRef, daysAgo: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(365)) }),
  Schema.Struct({ op: Schema.Literal("quote"), author: fixtureRef, by: fixtureRef, channel: fixtureRef, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("leave_guild"), member: fixtureRef }),
]);

export const fault = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("officer_removed"), before: Schema.optional(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("access_removed"), who: fixtureRef, channel: fixtureRef, before: Schema.optional(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("target_changed"), channel: fixtureRef, rename: Schema.String, before: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("duplicate_delivery"), times: atLeastTwo }),
  Schema.Struct({ kind: Schema.Literal("lost_response"), tool: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("worker_stops"), after: Schema.String, before: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("write_fails"), tool: Schema.String, call: positiveInt }),
  Schema.Struct({ kind: Schema.Literal("external_edit"), channel: channelRef, rename: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("simultaneous"), requests: atLeastTwo, actors: Schema.optional(Schema.Array(fixtureRef).check(Schema.isMinLength(2))) }),
]);

export type Fault = typeof fault.Type;

const reasons = Schema.Literals(["attachment", "channel_history", "external_reference", "redacted_text", "unrecorded_guild_state"]);

export const completeness = Schema.Union([
  Schema.Struct({ status: Schema.Literal("complete") }),
  Schema.Struct({ status: Schema.Literal("incomplete"), reasons: Schema.Array(reasons).check(Schema.isMinLength(1)), detail: nonEmpty }),
]);

const emptyWorld = Schema.Array(worldChange).pipe(Schema.withDecodingDefault(Effect.sync(() => [])));

export const corpusCase = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^(?:h\d{3}|n\d{2,3})$/u)),
  source: Schema.Literals(["historical", "new"]),
  observed: Schema.optional(dateStamp),
  title: nonEmpty,
  completeness,
  world: emptyWorld,
  turns: Schema.Array(turn).check(Schema.isMinLength(1)),
  faults: Schema.Array(fault).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  expect: expectation,
});

export type CorpusCase = typeof corpusCase.Type;

export const historicalInput = Schema.Struct({
  id: historicalId,
  observed: dateStamp,
  turns: Schema.Array(turn).check(Schema.isMinLength(1)),
});

export type HistoricalInput = typeof historicalInput.Type;

export const historicalReview = Schema.Struct({
  title: nonEmpty,
  completeness,
  world: emptyWorld,
  follows: Schema.Array(historicalId).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  attachments: emptyAttachments,
  expect: expectation,
});
