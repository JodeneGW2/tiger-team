import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WARCRAFT_LOGS_ACCESS, WARCRAFT_LOGS_MEMBER_ACCESS, type WarcraftLogsToolName } from "./warcraftlogs-access.ts";
import { RecordReply } from "./action.ts";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, strictFields, type Contract, type Operation } from "./contract.ts";
import { effectParameters, orderParameters, ownAction, strictParameters, trimmedCodePoints, trimmedRange } from "./effect-parameters.ts";
import { FIGHT_NUMBER_RANGE } from "./log-kinds.ts";
import {
  ComparisonReply, FightReply, PlayerReply, PullReply, ReportCompareReply, SummaryReply, UNTRUSTED,
  type Comparison, type FightSection, type LogFailure, type NightSummary, type PlayerNight, type PullCard, type ReadStatus, type ReportCompare,
} from "./log-results.ts";
import { NO_RAID, RaidId } from "./raid-common.ts";
import { SECTIONS, type Section } from "./warcraftlogs-sections.ts";

export const MEMBERS_ONLY = "Only guild members can read the raid logs.";

export type LogRead<T> =
  | { readonly status: typeof ReadStatus.Type; readonly data: T; readonly notes: readonly string[] }
  | typeof LogFailure.Type;

export const LogRefusal = Schema.Struct({ error: Schema.String });

export type LogRefusal = typeof LogRefusal.Type;

const checkedData = Schema.decodeUnknownSync(RecordReply.pipe(
  Schema.check(Schema.makeFilter(data => !Object.hasOwn(data, "status"))),
));

export function reportData<T extends object>(data: T): T {
  checkedData(data);

  return data;
}

export function answer<T extends object>(read: LogRead<T>) {
  return "data" in read
    ? { status: read.status, ...reportData(read.data), notes: read.notes, untrusted: UNTRUSTED } as const
    : { status: read.status, message: read.message, retryAfterSeconds: read.retryAfterSeconds };
}

const READ = { readOnly: true } as const;

const fail = (error: string): Operation<never, LogRefusal> => Effect.fail({ error });

const decodeRefusal = Schema.decodeUnknownSync(LogRefusal, strictFields);

const OptionalRaid = Schema.optionalKey(RaidId);

const FightNumber = Schema.Int.check(Schema.isBetween(FIGHT_NUMBER_RANGE));

const Baseline = Schema.Literals(["last_week", "best_kill"]);

export const LogId = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2_147_483_647));

export const LogTime = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const ReportRef = trimmedCodePoints(8, 200);

function authorizedRaidRead<Output extends Contract["output"], Data extends object>(
  output: Output,
  authorize: () => Operation<LogRefusal | null>,
  pick: () => Operation<number | null>,
  read: (raid: number) => Operation<LogRead<Data>>,
): Operation<Output["Type"], LogRefusal> {
  const readReport = reportReader(output);

  return Effect.gen(function*() {
    yield* checkAccess(authorize);
    const picked = yield* pick();

    return yield* readReport(picked, read);
  });
}

export function reportReader<Output extends Contract["output"]>(output: Output) {
  const decode = Schema.decodeUnknownSync(output, strictFields);

  return <Data extends object>(
    picked: number | null,
    read: (raid: number) => Operation<LogRead<Data>>,
  ): Operation<Output["Type"], LogRefusal> => (
    picked === null ? fail(NO_RAID) : read(picked).pipe(Effect.map(result => decode(answer(result))))
  );
}

export function logContract<
  const Name extends WarcraftLogsToolName,
  Input extends Contract["input"],
  Output extends Contract["output"],
>(spec: {
  readonly name: Name;
  readonly description: string;
  readonly input: Input;
  readonly invalid: string;
  readonly output: Output;
}) {
  const { name, description, input, invalid, output } = spec;
  const access = WARCRAFT_LOGS_ACCESS[name];

  return defineContract({
    name,
    description,
    access,
    parameters: orderParameters(strictParameters(input)),
    chat: { arguments: "required", invalid } as const satisfies Chat,
    input,
    decodeOptions: strictFields,
    output,
    failure: LogRefusal,
    annotations: { readOnly: access.access === "read" },
  });
}

export interface RaidLogReadJobs {
  readonly isMember: () => Operation<boolean>;
  readonly pick: (raid: number | undefined) => Operation<number | null>;
  readonly summary: (raid: number) => Operation<LogRead<NightSummary>>;
  readonly fight: (raid: number, fight: number, section: Section) => Operation<LogRead<FightSection>>;
  readonly pull: (raid: number, fight: number) => Operation<LogRead<PullCard>>;
  readonly player: (raid: number, player: string) => Operation<LogRead<PlayerNight>>;
  readonly compare: (raid: number, baseline: "last_week" | "best_kill", fight: number | null) => Operation<LogRead<Comparison>>;
}

export class RaidLogReads extends Context.Service<RaidLogReads, RaidLogReadJobs>()("tiger/capabilities/RaidLogReads") {}

type MemberReadName = "raid_log_summary" | "raid_log_fight" | "raid_log_pull" | "raid_log_player" | "raid_log_compare";

function checkAccess(guard: () => Operation<LogRefusal | null>): Operation<void, LogRefusal> {
  return guard().pipe(Effect.flatMap(refused => (refused === null ? Effect.void : Effect.fail(refused))));
}

function memberReadAction<
  const Name extends MemberReadName,
  Input extends Schema.Codec<{ readonly raid?: number }, Schema.JsonObject, never, never>,
  Data extends object,
  Output extends Contract["output"],
>(
  spec: {
    readonly name: Name;
    readonly description: string;
    readonly input: Input;
    readonly invalid: string;
    readonly output: Output;
  },
  read: (reads: RaidLogReadJobs, raid: number, input: Input["Type"]) => Operation<LogRead<Data>>,
) {
  const contract = logContract(spec);

  return implement(contract, args => Effect.gen(function*() {
    const reads = yield* RaidLogReads;

    return yield* authorizedRaidRead(
      spec.output,
      () => reads.isMember().pipe(Effect.map(member => (member ? null : { error: MEMBERS_ONLY }))),
      () => reads.pick(args.raid),
      raid => read(reads, raid, args),
    );
  }));
}

const SummaryInput = Schema.Struct({ raid: OptionalRaid });

const FightInput = Schema.Struct({ raid: OptionalRaid, fight: FightNumber, section: Schema.Literals(SECTIONS) });

const PullInput = Schema.Struct({ raid: OptionalRaid, fight: FightNumber });

const PlayerInput = Schema.Struct({ raid: OptionalRaid, player: trimmedCodePoints(1, 40) });

const CompareInput = Schema.Struct({ raid: OptionalRaid, fight: Schema.optionalKey(FightNumber), baseline: Baseline });

export const raidLogSummaryAction = memberReadAction({
  name: "raid_log_summary",
  description: "Read a raid's Warcraft Logs summary. Returns report link, boss kills/wipes, pull times, wipe percents, and total deaths. Defaults to the latest raid with a saved or unambiguous live report. For linkedBy=live, totals cover only tracked pulls. Any member.",
  input: SummaryInput,
  invalid: "Give an optional raid id.",
  output: SummaryReply,
}, (reads, raid) => reads.summary(raid));

export const raidLogFightAction = memberReadAction({
  name: "raid_log_fight",
  description: `Read one section of a Warcraft Logs boss fight. Sections: ${SECTIONS.join(", ")}. Give the fight number from raid_log_summary. For any member. Rows are capped. For damage by spell, add or phase, read raid-logs and use wcl_query.`,
  input: FightInput,
  invalid: "Give a fight number from raid_log_summary and a section.",
  output: FightReply,
}, (reads, raid, args) => reads.fight(raid, args.fight, args.section));

export const raidLogPullAction = memberReadAction({
  name: "raid_log_pull",
  description: "Read one boss pull card from Warcraft Logs. Returns pull number, result, best try, first death, top killers, top damage abilities, interrupts, and dispels. Damage covers only the top three abilities over the whole pull. For matched windows or individual adds, use wcl_query. Any member.",
  input: PullInput,
  invalid: "Give a fight number from raid_log_summary.",
  output: PullReply,
}, (reads, raid, args) => reads.pull(raid, args.fight));

export const raidLogPlayerAction = memberReadAction({
  name: "raid_log_player",
  description: "Read one player's Warcraft Logs numbers for a raid. Covers damage, healing, damage taken, and deaths. Give the character name. For any member.",
  input: PlayerInput,
  invalid: "Give a character name.",
  output: PlayerReply,
}, (reads, raid, args) => reads.player(raid, args.player));

export const raidLogCompareAction = memberReadAction({
  name: "raid_log_compare",
  description: "Compare a raid's Warcraft Logs to last week or best kills. Use baseline last_week or best_kill and optional fight number. Never compares wipes to kills. For any member.",
  input: CompareInput,
  invalid: "Give the baseline last_week or best_kill.",
  output: ComparisonReply,
}, (reads, raid, args) => reads.compare(raid, args.baseline, args.fight ?? null));

export type LinkReply =
  | { readonly outcome: "linked" | "replaced" | "unchanged" | "needs_confirmation"; readonly message: string; readonly url: string }
  | { readonly outcome: "refused"; readonly message: string };

export interface RaidLinkJobs {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly link: (request: { readonly raid: number | undefined; readonly report: string; readonly confirm: boolean; readonly replaces: string | undefined }) => Operation<LinkReply | null>;
}

export class RaidLinks extends Context.Service<RaidLinks, RaidLinkJobs>()("tiger/capabilities/RaidLinks") {}

const LinkInput = Schema.Struct({
  raid: OptionalRaid,
  report: ReportRef,
  confirm: Schema.optionalKey(Schema.Boolean),
  replaces: Schema.optionalKey(ReportRef),
});

const LinkOutput = Schema.Struct({
  outcome: Schema.Literals(["linked", "replaced", "unchanged", "needs_confirmation"]),
  message: Schema.String,
  url: Schema.String,
});

const decodeLink = Schema.decodeUnknownSync(LinkOutput, strictFields);

const linkRaidLogContract = logContract({
  name: "link_raid_log",
  description: "Link or replace a raid's Warcraft Logs report (like /officer raid log). Call without confirm first to check, then confirm true (with replaces when replacing). Officers and GM only.",
  input: LinkInput,
  invalid: "Give the report address. Nothing was changed.",
  output: LinkOutput,
});

export const linkRaidLogAction = implement(linkRaidLogContract, args => Effect.gen(function*() {
  const links = yield* RaidLinks;

  yield* checkAccess(links.refusal);
  const result = yield* links.link({ raid: args.raid, report: args.report, confirm: args.confirm === true, replaces: args.replaces });

  if (result === null) return yield* fail(NO_RAID);

  if (result.outcome === "refused") return yield* fail(result.message);

  return decodeLink({ outcome: result.outcome, message: result.message, url: result.url });
}));

export interface LivePullSettingJobs {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly enabled: () => Operation<boolean>;
  readonly set: (enabled: boolean) => Operation<boolean>;
}

export class LivePullSetting extends Context.Service<LivePullSetting, LivePullSettingJobs>()("tiger/capabilities/LivePullSetting") {}

const LivePullInput = Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) });

const LivePullOutput = Schema.Struct({ enabled: Schema.Boolean, changed: Schema.Boolean });

const decodeLivePull = Schema.decodeUnknownSync(LivePullOutput, strictFields);

const livePullAnalysisContract = logContract({
  name: "live_pull_analysis",
  description: "Read or change the live pull analysis. When it is on, the bot opens one forum post per raid night in #logs-and-recaps. Pull analyses and the night summary go in that post. Give enabled true or false to change it, or nothing to read it. Officers and GM only.",
  input: LivePullInput,
  invalid: "Give enabled true or false, or nothing to read the setting.",
  output: LivePullOutput,
});

export const livePullAnalysisAction = implement(livePullAnalysisContract, args => Effect.gen(function*() {
  const setting = yield* LivePullSetting;

  yield* checkAccess(setting.refusal);
  const changed = args.enabled === undefined ? false : yield* setting.set(args.enabled);

  return decodeLivePull({ enabled: yield* setting.enabled(), changed });
}));

export interface ReportCompareJobs {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly pick: (raid: number | undefined) => Operation<number | null>;
  readonly compare: (raid: number, request: { readonly theirs: string; readonly boss: string | undefined; readonly fight: number | undefined }) => Operation<LogRead<ReportCompare>>;
}

export class ReportCompares extends Context.Service<ReportCompares, ReportCompareJobs>()("tiger/capabilities/ReportCompares") {}

const CompareReportInput = Schema.Struct({
  theirs: trimmedCodePoints(8, 300),
  raid: OptionalRaid,
  boss: Schema.optionalKey(trimmedCodePoints(1, 60)),
  fight: Schema.optionalKey(FightNumber),
});

const compareReportContract = logContract({
  name: "compare_report",
  description: "Compare a boss pull of a raid with the same boss in another guild's public Warcraft Logs report. Someone pasted it in this request or earlier in the same channel or thread. It gives both sides in compact numbers (our side with our players' names) and the biggest gaps in damage taken. Defaults to the latest raid with a saved or unambiguous live report. Any current guild member can ask in any channel or in a DM.",
  input: CompareReportInput,
  invalid: "Give `theirs`, the address of the other report from the messages. Nothing was read.",
  output: ReportCompareReply,
});

export const compareReportAction = implement(compareReportContract, args => Effect.gen(function*() {
  const compares = yield* ReportCompares;

  return yield* authorizedRaidRead(
    ReportCompareReply,
    compares.refusal,
    () => compares.pick(args.raid),
    picked => compares.compare(picked, { theirs: args.theirs, boss: args.boss, fight: args.fight }),
  );
}));

export const guildSearch = Schema.Struct({
  page: Schema.optional(LogId), from: Schema.optional(LogTime), to: Schema.optional(LogTime), zone: Schema.optional(LogId),
  encounter: Schema.optional(LogId), boss: Schema.optional(trimmedRange(1, 80)),
  outcome: Schema.optional(Schema.Literals(["kill", "wipe"])),
});

export const publicSearch = Schema.Struct({
  encounter: LogId, page: Schema.optional(LogId), difficulty: Schema.optional(LogId), ranking: Schema.optional(Schema.Literals(["fights", "characters"])),
});

const Fight = Schema.Struct({ id: Schema.Int, encounterID: Schema.Int, name: Schema.String, kill: Schema.NullOr(Schema.Boolean) });

const Candidate = Schema.Struct({
  code: Schema.String, startTime: Schema.optional(Schema.Int),
  zone: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int, name: Schema.String }))),
  fightCount: Schema.optional(Schema.Int), fights: Schema.optional(Schema.Array(Fight)), fightID: Schema.optional(Schema.Int),
});

const SearchReply = Schema.Union([
  Schema.Struct({ status: Schema.String, message: Schema.String, retryAfterSeconds: Schema.NullOr(Schema.Finite) }),
  Schema.Struct({
    reports: Schema.Array(Candidate), nextPage: Schema.NullOr(Schema.Int), withoutReport: Schema.optional(Schema.Int),
    source: Schema.Literals(["guild", "public"]), page: Schema.Int, untrusted: Schema.String,
  }),
]);

export type SearchReply = typeof SearchReply.Type;

export type LogSearch = { source: "guild"; args: typeof guildSearch.Type } | { source: "public"; args: typeof publicSearch.Type };

const OutcomeChoice = Schema.Literals(["kill", "wipe"]);

const RankingChoice = Schema.Literals(["fights", "characters"]);

const SearchBoss = trimmedCodePoints(1, 80);

const GuildSearchInput = Schema.Struct({
  action: Schema.Literal("guild"),
  page: Schema.optionalKey(LogId),
  from: Schema.optionalKey(LogTime),
  to: Schema.optionalKey(LogTime),
  zone: Schema.optionalKey(LogId),
  encounter: Schema.optionalKey(LogId),
  boss: Schema.optionalKey(SearchBoss),
  outcome: Schema.optionalKey(OutcomeChoice),
});

const PublicSearchInput = Schema.Struct({
  action: Schema.Literal("public"),
  encounter: LogId,
  page: Schema.optionalKey(LogId),
  difficulty: Schema.optionalKey(LogId),
  ranking: Schema.optionalKey(RankingChoice),
});

const WclSearchInput = Schema.Union([GuildSearchInput, PublicSearchInput]);

const WclSearchParameters = Schema.Struct({
  encounter: Schema.optionalKey(LogId),
  page: Schema.optionalKey(LogId),
  difficulty: Schema.optionalKey(LogId),
  ranking: Schema.optionalKey(RankingChoice),
  from: Schema.optionalKey(LogTime),
  to: Schema.optionalKey(LogTime),
  zone: Schema.optionalKey(LogId),
  boss: Schema.optionalKey(SearchBoss),
  outcome: Schema.optionalKey(OutcomeChoice),
  action: Schema.Literals(["guild", "public"]),
});

const INVALID_SEARCH_ACTION = "Give action guild or public. Nothing was changed.";

const INVALID_SEARCH_BY_ACTION = {
  guild: "Give optional page, from and to (Unix milliseconds), zone, boss, encounter and outcome (kill or wipe).",
  public: "Give a Forever encounter ID, optional difficulty, page and ranking (fights or characters).",
} as const;

function searchInvalidMessage(value: Schema.Json): string {
  const action = ownAction(value);

  return action === "guild" || action === "public" ? INVALID_SEARCH_BY_ACTION[action] : INVALID_SEARCH_ACTION;
}

function toLogSearch(input: typeof WclSearchInput.Type): LogSearch {
  if (input.action === "guild") {
    const { action: _action, ...args } = input;

    return { source: "guild", args };
  }

  const { action: _action, ...args } = input;

  return { source: "public", args };
}

export interface WclSearchJobs {
  readonly authorize?: (() => Operation<LogRefusal | null>) | undefined;
  readonly search: (search: LogSearch) => Operation<SearchReply | LogRefusal>;
}

export class WclSearch extends Context.Service<WclSearch, WclSearchJobs>()("tiger/capabilities/WclSearch") {}

const decodeSearch = Schema.decodeUnknownSync(SearchReply, strictFields);

const wclSearchContract = defineContract({
  name: "wcl_search",
  description: "For wipe analysis, follow the raid-logs skill. Find boss fights to check buff use and damage ticks across Warcraft Logs reports. Use guild for all Tiger Team reports by date, zone, boss, encounter or outcome. Use public for ranked fights by Forever encounter ID. Read the returned report codes with wcl_query.",
  access: WARCRAFT_LOGS_MEMBER_ACCESS.wcl_search,
  parameters: orderParameters(effectParameters(WclSearchParameters, strictFields)),
  chat: { arguments: "required", invalid: searchInvalidMessage } as const satisfies Chat,
  input: WclSearchInput,
  decodeOptions: strictFields,
  output: SearchReply,
  failure: LogRefusal,
  annotations: READ,
});

export const wclSearchAction = implement(wclSearchContract, input => Effect.gen(function*() {
  const jobs = yield* WclSearch;

  if (jobs.authorize !== undefined) yield* checkAccess(jobs.authorize);
  const reply = yield* jobs.search(toLogSearch(input));

  if ("error" in reply) return yield* Effect.fail(decodeRefusal(reply));

  return decodeSearch(reply);
}));
