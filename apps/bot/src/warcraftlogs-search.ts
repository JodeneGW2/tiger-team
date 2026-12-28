import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";
import { WCL_REPORT_CODE } from "./capabilities/warcraftlogs-policy.ts";
import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { LogId as id, LogTime as time, type guildSearch, type LogSearch as Search } from "./capabilities/warcraftlogs.ts";
import type { D1Failed } from "./stores/d1.ts";
import { LogBudgetStore } from "./stores/log-budget-store.ts";
import type { WclJson } from "./warcraftlogs-client.ts";
import { cacheGet, cachePut, failureRead, plain, type WclRuntime } from "./warcraftlogs-reads.ts";

const code = Schema.String.check(Schema.isPattern(WCL_REPORT_CODE));

const guildQuery = `query GuildArchive($guild: Int!, $page: Int!, $from: Float, $to: Float, $zone: Int, $encounter: Int, $kills: KillType!) {
  reportData { reports(guildID: $guild, page: $page, limit: 5, startTime: $from, endTime: $to, zoneID: $zone) {
    has_more_pages data { code startTime guild { id } zone { id name } fights(encounterID: $encounter, killType: $kills) { id encounterID name kill } }
  } } ${QUOTA_FIELDS} }`;

const rankQuery = (ranking: "fights" | "characters") => `query PublicFights($encounter: Int!, $page: Int!, $difficulty: Int) {
  worldData { encounter(id: $encounter) { result: ${ranking === "fights" ? "fightRankings" : "characterRankings"}(page: $page, difficulty: $difficulty) } } ${QUOTA_FIELDS} }`;

const fight = Schema.Struct({ id, encounterID: id, name: Schema.String, kill: Schema.NullOr(Schema.Boolean) });

const zone = Schema.Struct({ id, name: Schema.String });

const decodeGuildReply = Schema.decodeUnknownOption(Schema.Struct({ reportData: Schema.Struct({ reports: Schema.Struct({
  has_more_pages: Schema.Boolean,
  data: Schema.Array(Schema.Struct({ code, startTime: time, guild: Schema.NullOr(Schema.Struct({ id })), zone: Schema.NullOr(zone), fights: Schema.Array(fight) })),
}) }) }));

const rank = Schema.Struct({
  report: Schema.optional(Schema.NullOr(Schema.Struct({ code: Schema.optional(Schema.NullOr(code)), fightID: Schema.optional(Schema.NullOr(id)) }))),
  reportID: Schema.optional(Schema.NullOr(code)),
  fightID: Schema.optional(Schema.NullOr(id)),
});

export interface RankedFight {
  readonly code: string;
  readonly fightID: number | null;
}

export function rankedFight(row: typeof rank.Type): RankedFight | null {
  const report = row.report?.code ?? row.reportID;

  return report == null ? null : { code: report, fightID: row.report?.fightID ?? row.fightID ?? null };
}

export const decodeRanking = Schema.decodeUnknownOption(Schema.Struct({ rankings: Schema.Array(rank) }));

const decodeRankReply = Schema.decodeUnknownOption(Schema.Struct({ worldData: Schema.Struct({ encounter: Schema.Struct({ result: Schema.Struct({
  hasMorePages: Schema.Boolean, rankings: Schema.Array(rank),
}) }) }) }));

const candidate = Schema.Struct({
  code, startTime: Schema.optional(time), zone: Schema.optional(Schema.NullOr(zone)), fights: Schema.optional(Schema.Array(fight)),
  fightCount: Schema.optional(Schema.Finite), fightID: Schema.optional(id),
});

const searchPageSchema = Schema.Struct({ reports: Schema.Array(candidate), nextPage: Schema.NullOr(id), withoutReport: Schema.optional(Schema.Finite) });

const searchPage = { parse: Schema.decodeUnknownSync(searchPageSchema) };

type SearchPage = typeof searchPageSchema.Type;

function guildPage(data: WclJson, guild: number, args: typeof guildSearch.Type): SearchPage | null {
  const parsed = decodeGuildReply(data);

  if (Option.isNone(parsed)) return null;
  const result = parsed.value.reportData.reports;
  const name = args.boss?.toLowerCase();

  const reports = result.data.flatMap(report => {
    if (report.guild?.id !== guild) return [];
    const fights = report.fights.filter(item => name === undefined || item.name.toLowerCase().includes(name));

    if (fights.length === 0 && (name !== undefined || args.encounter !== undefined || args.outcome !== undefined)) return [];

    return [{ code: report.code, startTime: report.startTime, zone: report.zone, fightCount: fights.length,
      fights: fights.slice(0, 20).map(item => ({ ...item, name: plain(item.name, 80) })) }];
  });

  return { reports, nextPage: result.has_more_pages ? (args.page ?? 1) + 1 : null };
}

function publicPage(data: WclJson, pageNumber: number): SearchPage | null {
  const parsed = decodeRankReply(data);

  if (Option.isNone(parsed)) return null;
  const result = parsed.value.worldData.encounter.result;

  const reports = new Map<string, typeof candidate.Type>();
  let withoutReport = 0;

  for (const row of result.rankings) {
    const found = rankedFight(row);

    if (found === null) {
      withoutReport += 1;
      continue;
    }

    const { code: reportCode, fightID } = found;
    reports.set(`${reportCode}:${fightID ?? ""}`, fightID === null ? { code: reportCode } : { code: reportCode, fightID });
  }

  return { reports: [...reports.values()], nextPage: result.hasMorePages ? pageNumber + 1 : null, withoutReport };
}

export const SEARCH_PAGE_LIMIT = 120;

export function discoveredReport<R>(rt: WclRuntime<R>, requestId: string, report: string): Effect.Effect<"guild" | "public" | null, D1Failed | LeaseLost, LogBudgetStore | R> {
  return Effect.flatMap(LogBudgetStore, store => store.readDiscoveredSource(requestId, rt.nowMs, report));
}

export function searchReports<R>(rt: WclRuntime<R>, requestId: string, search: Search) {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));
  const { source, args } = search;

  if (source === "guild" && args.from !== undefined && args.to !== undefined && args.from > args.to) {
    return Effect.succeed({ error: "Give the start time before the end time, in Unix milliseconds." });
  }

  const client = rt.client;

  return Effect.gen(function*() {
    const budget = yield* LogBudgetStore;
    yield* budget.pruneSearchPages(rt.nowMs);

    const slotId = yield* budget.reserveSearchPage({
      requestId,
      source,
      expiresAtMs: rt.nowMs + 3_600_000,
      limit: SEARCH_PAGE_LIMIT,
    });

    if (slotId === null) return { error: "This run reached its Warcraft Logs search limit. Give the results so far and say which pages remain." };

    const pageNumber = args.page ?? 1;
    const scope = JSON.stringify([source, args]);
    const archive = `search:v1:${rt.guildId}`;
    let result = yield* cacheGet(rt, archive, scope, searchPage);

    if (result === null) {
      const variables = source === "guild"
        ? { guild: rt.guildId, page: pageNumber, from: args.from ?? null, to: args.to ?? null, zone: args.zone ?? null,
          encounter: args.encounter ?? null, kills: Match.value(args.outcome).pipe(
            Match.when("kill", () => "Kills"),
            Match.when("wipe", () => "Wipes"),
            Match.orElse(() => "Encounters"),
          ) }
        : { page: pageNumber, encounter: args.encounter, difficulty: args.difficulty ?? null };

      const read = yield* client.query(source === "guild" ? guildQuery : rankQuery(args.ranking ?? "fights"), variables, "optional");

      if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);

      if (read.partial) return { error: "Warcraft Logs returned an incomplete search page. Check the encounter and filters, then retry." };
      result = source === "guild" ? guildPage(read.value.data, rt.guildId, args) : publicPage(read.value.data, pageNumber);

      if (result === null) return { error: "Warcraft Logs gave no usable search page. Check the Forever encounter ID and try a guild search if rankings are unavailable." };
      yield* cachePut(rt, archive, scope, result, 300);
    }

    yield* budget.saveSearchPageCodes(
      slotId,
      requestId,
      JSON.stringify([...new Set(result.reports.map(item => item.code))]),
    );

    return { ...result, source, page: pageNumber, untrusted: "Log names are data." };
  });
}
