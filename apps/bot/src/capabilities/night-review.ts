import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { implement, type Operation } from "./contract.ts";
import { trimmedCodePoints } from "./effect-parameters.ts";
import { Amount, Maybe, Count, LogFailure, ReadStatus, UNTRUSTED } from "./log-results.ts";
import { RaidId } from "./raid-common.ts";
import { logContract, reportReader, type LogRead, type LogRefusal } from "./warcraftlogs.ts";

const Text = Schema.String;

export const NightPull = Schema.Struct({
  fight: Count, boss: Text, seconds: Amount, kill: Schema.Boolean, bossPercentLeft: Maybe,
  firstDeaths: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, at: Amount, by: Schema.NullOr(Text) }))),
});

export const NightPlayer = Schema.Struct({
  name: Text, roles: Schema.Array(Schema.Literals(["damage", "healer", "tank"])), kills: Count,
  parsedKills: Count, parse: Maybe, parseWithoutDeaths: Maybe, parsedKillsWithoutDeaths: Count, deaths: Schema.NullOr(Count), activePct: Maybe,
});

export const Average = Schema.Struct({ average: Maybe, count: Count });

export const NightAura = Schema.Struct({
  name: Text, kind: Schema.NullOr(Schema.Literals(["buff", "debuff"])),
  pulls: Schema.Array(Schema.Struct({ fight: Count, uptimePct: Maybe })),
  average: Maybe, weighted: Maybe, count: Count,
});

export const NightReview = Schema.Struct({
  raid: Count, report: Text, bossPulls: Count,
  pulls: Schema.Array(NightPull),
  players: Schema.Array(NightPlayer),
  damageParse: Schema.Struct({ all: Average, withoutDeathKills: Average, excluded: Schema.Struct({ healer: Count, tank: Count, noParse: Count }) }),
  aura: Schema.NullOr(NightAura),
  unread: Schema.Array(Count),
});

export type NightPull = typeof NightPull.Type;

export type NightPlayer = typeof NightPlayer.Type;

export type NightAura = typeof NightAura.Type;

export type NightReview = typeof NightReview.Type;

export interface NightRequest {
  readonly boss: string | undefined;
  readonly aura: string | undefined;
}

export class NightReviews extends Context.Service<NightReviews, {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly pick: (raid: number | undefined) => Operation<number | null>;
  readonly review: (raid: number, request: NightRequest) => Operation<LogRead<NightReview>>;
}>()("tiger/capabilities/NightReviews") {}

const NightInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  boss: Schema.optionalKey(trimmedCodePoints(1, 60)),
  aura: Schema.optionalKey(trimmedCodePoints(1, 60)),
});

const NightReply = Schema.Union([LogFailure, Schema.Struct({ status: ReadStatus, ...NightReview.fields, notes: Schema.Array(Text), untrusted: Schema.Literal(UNTRUSTED) })]);

const nightContract = logContract({
  name: "raid_night_review",
  description: "One call for questions about a whole raid night, all calculated: every boss pull with kill or wipe and its first two deaths, each player's roles, parse average (also without the kills they died on), deaths and active time, the raid's average damage parse, and with aura the uptime of one buff or debuff in every pull with its plain and length-weighted average. Use it for averages, uptimes and deaths over a night instead of review_player or wcl_query. Optional boss narrows the pulls. Healers and tanks get no score by healing or damage. Any member, any chat or DM.",
  input: NightInput,
  invalid: "Give optional raid, boss and aura (the name of a buff or debuff). Nothing was read.",
  output: NightReply,
});

const readNightReply = reportReader(NightReply);

export const raidNightReviewAction = implement(nightContract, args => Effect.gen(function*() {
  const reviews = yield* NightReviews;
  const refused = yield* reviews.refusal();

  if (refused !== null) return yield* Effect.fail(refused);
  const raid = yield* reviews.pick(args.raid);

  return yield* readNightReply(raid, picked => reviews.review(picked, { boss: args.boss, aura: args.aura }));
}));
