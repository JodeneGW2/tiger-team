import { inWireOrder } from "./contract.ts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { EVENT_KINDS, TABLE_KINDS } from "./log-kinds.ts";
import { Count, Amount, Maybe, Comparison, FightLine, FightSection, LogFailure, PublicKills, PullCard, ReadStatus } from "./log-results.ts";

const FightResult = FightLine.fields.result;

export const CompactFailure = Schema.Struct({
  status: LogFailure.fields.status,
  message: Schema.String,
});

export type CompactFailure = typeof CompactFailure.Type;

const CompactNotes = Schema.Array(Schema.String).check(Schema.isMinLength(1));

export const FightRef = FightSection.fields.fight;

export type FightRef = typeof FightRef.Type;

export const PullCardReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...Struct.omit(PullCard.fields, ["raid"]), notes: Schema.optionalKey(CompactNotes) }),
]);

export type PullCardReply = typeof PullCardReply.Type;

export const IntakeSpike = Schema.Struct({
  atSeconds: Amount,
  taken: Amount,
  perSecond: Amount,
  timesAverage: Amount,
  abilities: Schema.Array(Schema.Struct({ id: Amount, ability: Schema.String, damage: Amount })),
});

export const IntakeBody = Schema.Struct({
  totalTaken: Amount,
  averagePerSecond: Amount,
  bucketsK: Schema.Array(Amount),
  spikes: Schema.Array(IntakeSpike),
  deaths: Schema.Array(Schema.Struct({ name: Schema.String, atSeconds: Amount })),
});

export const IntakeTimeline = Schema.Struct({
  raid: Count,
  fight: FightRef,
  bucketSeconds: Count,
  ...IntakeBody.fields,
});

export type IntakeSpike = typeof IntakeSpike.Type;

export type IntakeBody = typeof IntakeBody.Type;

export type IntakeTimeline = typeof IntakeTimeline.Type;

export const IntakeTimelineReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...Struct.omit(IntakeTimeline.fields, ["raid"]), notes: Schema.optionalKey(CompactNotes) }),
]);

export type IntakeTimelineReply = typeof IntakeTimelineReply.Type;

const DeathHit = Schema.Struct({
  id: Maybe,
  ability: Schema.String,
  amount: Amount,
  from: Schema.NullOr(Schema.String),
  secondsBefore: Amount,
});

export const DeathRecap = Schema.Struct({
  name: Schema.String,
  class: Schema.NullOr(Schema.String),
  atSeconds: Maybe,
  killedBy: Schema.NullOr(Schema.String),
  killedById: Maybe,
  lastHits: Schema.NullOr(Schema.Array(DeathHit)),
});

export const DeathRecaps = Schema.Struct({
  fight: FightRef,
  count: Schema.NullOr(Count),
  deaths: Schema.Array(DeathRecap),
});

export type DeathRecap = typeof DeathRecap.Type;

export type DeathRecaps = typeof DeathRecaps.Type;

export const DeathsRecapReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...DeathRecaps.fields, notes: Schema.optionalKey(CompactNotes) }),
]);

export type DeathsRecapReply = typeof DeathsRecapReply.Type;

export const CooldownKind = Schema.Literals(["bres", "def", "heal", "util", "cd"]);

export const CooldownSeen = Schema.Literals(["cast", "healing", "buffs"]);

export const CooldownUse = Schema.Struct({
  who: Schema.NullOr(Schema.String),
  spell: Schema.String,
  id: Maybe,
  kind: CooldownKind,
  t: Maybe,
  seen: CooldownSeen,
});

export const CooldownTimeline = Schema.Struct({
  fight: Count,
  uses: Schema.Array(CooldownUse),
  truncated: Schema.optionalKey(Schema.Literal(true)),
});

export type CooldownUse = typeof CooldownUse.Type;

export type CooldownTimeline = typeof CooldownTimeline.Type;

export const CooldownTimelineReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...CooldownTimeline.fields, notes: Schema.optionalKey(CompactNotes) }),
]);

export type CooldownTimelineReply = typeof CooldownTimelineReply.Type;

export const TrendRow = Schema.Struct({
  pull: Count,
  fight: Count,
  boss: Schema.String,
  result: FightResult,
  left: Maybe,
  seconds: Amount,
  deaths: Schema.NullOr(Count),
  first: Schema.NullOr(Schema.Struct({ who: Schema.String, by: Schema.NullOr(Schema.String), at: Amount })),
  top: Schema.NullOr(Schema.Struct({ ability: Schema.String, deaths: Count })),
});

export const NightTrend = Schema.Struct({
  pulls: Schema.Array(TrendRow),
  totalPulls: Count,
  truncated: Schema.Boolean,
});

export type TrendRow = typeof TrendRow.Type;

export type NightTrend = typeof NightTrend.Type;

export const NightTrendReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...NightTrend.fields, notes: Schema.optionalKey(CompactNotes) }),
]);

export type NightTrendReply = typeof NightTrendReply.Type;

export const BossStrategyReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: Schema.Literal("none"), boss: Schema.String }),
  Schema.Struct({ status: Schema.Literal("ok"), boss: Schema.String, text: Schema.String }),
]);

export type BossStrategyReply = typeof BossStrategyReply.Type;

export const PullBaselineKind = Schema.Literals(["previous", "bestTonight", "bestEarlier"]);

export const PullSummary = Schema.Struct({
  pull: Count,
  fight: Count,
  result: FightResult,
  left: Maybe,
  seconds: Amount,
});

export const PullFirstDeath = Schema.Struct({
  who: Schema.String,
  by: Schema.NullOr(Schema.String),
  id: Maybe,
  at: Amount,
});

export const PullHealUse = Schema.Struct({
  spell: Schema.String,
  who: Schema.NullOr(Schema.String),
  t: Maybe,
});

export const PullDetail = Schema.Struct({
  ...PullSummary.fields,
  deaths: Schema.NullOr(Count),
  first: Schema.NullOr(Schema.Array(PullFirstDeath)),
  bossDps: Maybe,
  addsDps: Maybe,
  heals: Schema.NullOr(Schema.Array(PullHealUse)),
});

export const TakenDelta = Schema.Struct({
  ability: Schema.String,
  id: Maybe,
  takenPerSecond: Maybe,
  delta: Maybe,
});

export const HealDelta = Schema.Struct({
  spell: Schema.String,
  count: Schema.NullOr(Count),
  seconds: Maybe,
});

export const PullDeltas = Schema.Struct({
  left: Maybe,
  seconds: Maybe,
  deaths: Maybe,
  firstAt: Maybe,
  bossDps: Maybe,
  addsDps: Maybe,
  taken: Schema.NullOr(Schema.Array(TakenDelta)),
  heals: Schema.NullOr(Schema.Array(HealDelta)),
});

export const ComparedPull = Schema.Struct({
  ...PullDetail.fields,
  kinds: Schema.Array(PullBaselineKind).check(Schema.isMinLength(1)),
  date: Schema.optional(Schema.String),
  delta: PullDeltas,
});

export const PullComparison = Schema.Union([
  Schema.Struct({ current: PullSummary, baselines: Schema.Tuple([]) }),
  Schema.Struct({ current: PullDetail, baselines: Schema.Array(ComparedPull).check(Schema.isMinLength(1)) }),
]);

export type PullBaselineKind = typeof PullBaselineKind.Type;

export type PullSummary = typeof PullSummary.Type;

export type PullDetail = typeof PullDetail.Type;

export type PullDeltas = typeof PullDeltas.Type;

export type ComparedPull = typeof ComparedPull.Type;

export type PullComparison = typeof PullComparison.Type;

export const CompareEarlierReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...Struct.omit(Comparison.fields, ["raid"]), notes: Schema.optionalKey(CompactNotes) }),
  Schema.Struct({ status: ReadStatus, current: PullSummary, baselines: Schema.Tuple([]), notes: Schema.optionalKey(CompactNotes) }),
  Schema.Struct({ status: ReadStatus, current: PullDetail, baselines: Schema.Array(ComparedPull).check(Schema.isMinLength(1)), notes: Schema.optionalKey(CompactNotes) }),
]);

export type CompareEarlierReply = typeof CompareEarlierReply.Type;

const TableKind = Schema.Literals(TABLE_KINDS);

export const ExploreRow = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Amount),
  type: Schema.optional(Schema.String),
  total: Schema.optional(Amount),
  hits: Schema.optional(Amount),
  uses: Schema.optional(Amount),
  uptime: Schema.optional(Amount),
  pct: Schema.optional(Amount),
  maxStacks: Schema.optional(Amount),
  at: Schema.optional(Amount),
  by: Schema.optional(Schema.String),
  byId: Schema.optional(Amount),
  parts: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, total: Amount, id: Schema.optional(Amount) }))),
});

const TableFields = Schema.Struct({
  fight: Count,
  type: TableKind,
  rows: Schema.Array(ExploreRow),
  count: Count,
  total: Schema.optional(Maybe),
});

export type ExploreRow = typeof ExploreRow.Type;

export const TableRows = inWireOrder(TableFields);

export type TableRows = typeof TableRows.Type;

export const TableRowsReply = inWireOrder(Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...TableFields.fields, notes: Schema.optionalKey(CompactNotes) }),
]));

export type TableRowsReply = typeof TableRowsReply.Type;

const EventKind = Schema.Literals(EVENT_KINDS);

export const EventRow = Schema.Struct({
  t: Amount,
  type: Schema.String,
  src: Schema.optional(Schema.String),
  tgt: Schema.optional(Schema.String),
  id: Schema.optional(Amount),
  amount: Schema.optional(Amount),
  unmit: Schema.optional(Amount),
  over: Schema.optional(Amount),
  stack: Schema.optional(Amount),
});

export const EventRows = Schema.Struct({
  fight: Count,
  type: EventKind,
  rows: Schema.Array(EventRow),
  next: Maybe,
});

export type EventRow = typeof EventRow.Type;

export type EventRows = typeof EventRows.Type;

export const EventRowsReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...EventRows.fields, notes: Schema.optionalKey(CompactNotes) }),
]);

export type EventRowsReply = typeof EventRowsReply.Type;

export const PublicKillsReply = Schema.Union([
  CompactFailure,
  Schema.Struct({ status: ReadStatus, ...PublicKills.fields, notes: Schema.optionalKey(CompactNotes) }),
]);

export type PublicKillsReply = typeof PublicKillsReply.Type;
