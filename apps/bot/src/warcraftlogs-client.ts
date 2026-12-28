import type { DiscordAround } from "@tiger/core/discord";
import type { TABLE_KINDS, EVENT_KINDS } from "./capabilities/log-kinds.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { EntryScope } from "./entry-scope.ts";
import { D1Failed } from "./stores/d1.ts";
import { LogBudgetStore } from "./stores/log-budget-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { DEFAULT_TIMEOUT_MS, QUOTA_FIELDS, WclPoints, withQuota, wclApi, wclHttp, type Answer, type NamedQuery, type WclApi, type WclClientStores, type WclStop } from "./warcraftlogs-service.ts";

const WCL_SITE_ORIGIN = "https://forever.warcraftlogs.com";

const OPTIONAL_STOP = 0.8;

const ESSENTIAL_STOP = 0.95;

export interface WclEnv {
  readonly WCL_CLIENT_ID?: string | undefined;
  readonly WCL_CLIENT_SECRET?: string | undefined;
  readonly WCL_GUILD_ID?: string | undefined;
}

export interface WclConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly guildId: number;
}

export function wclConfig(env: WclEnv): WclConfig | null {
  const clientId = env.WCL_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.WCL_CLIENT_SECRET?.trim() ?? "";
  const guildId = Number(env.WCL_GUILD_ID);

  if (clientId === "" || clientSecret === "" || !Number.isSafeInteger(guildId) || guildId <= 0) return null;

  return { clientId, clientSecret, guildId };
}

export function reportUrl(code: string): string {
  return `${WCL_SITE_ORIGIN}/reports/${code}`;
}

export type WclJson = Schema.Json;

export type WclFailure = "disabled" | "access_denied" | "not_found" | "rate_limited" | "temporary_failure" | "invalid_response" | "deferred";

export type WclResult<T> =
  | { readonly ok: true; readonly value: T; readonly partial: boolean }
  | WclFailed;

interface WclFailed {
  readonly ok: false;
  readonly reason: WclFailure;
  readonly retryAfterSeconds: number | null;
}

export type Priority = "essential" | "optional";

export interface Quota {
  readonly limitPerHour: number;
  readonly pointsSpentThisHour: number;
  readonly pointsResetIn: number;
}

export function d1Budget(now: () => number): WclPoints["Service"] {
  return {
    admit(priority) {
      const stop = priority === "optional" ? OPTIONAL_STOP : ESSENTIAL_STOP;

      return Effect.map(
        Effect.flatMap(LogBudgetStore, store => store.readBlockUntil(stop)),
        untilAt => {
          if (untilAt === null) return null;
          const waitMs = Date.parse(untilAt) - now();

          return waitMs > 0 ? Math.ceil(waitMs / 1_000) : null;
        },
      );
    },
    record(quota) {
      return Effect.suspend(() => {
        const at = now();

        return Effect.flatMap(LogBudgetStore, store => store.recordQuota({
          limitPerHour: quota.limitPerHour,
          spent: Math.ceil(quota.pointsSpentThisHour),
          resetsAt: new Date(at + quota.pointsResetIn * 1_000).toISOString(),
          now: new Date(at).toISOString(),
        }));
      }).pipe(dieOnLeaseStop, program => recoverEffectVoid("warcraftlogs_client_recovery", "record_quota", program));
    },
    defer(seconds) {
      return Effect.suspend(() => {
        const at = now();

        return Effect.flatMap(LogBudgetStore, store => store.deferUntil(
          new Date(at + seconds * 1_000).toISOString(),
          new Date(at).toISOString(),
        ));
      }).pipe(dieOnLeaseStop, program => recoverEffectVoid("warcraftlogs_client_recovery", "defer_quota", program));
    },
  };
}

function defineQuery<Raw, Result>(query: NamedQuery<Raw, Result>): NamedQuery<Raw, Result> {
  return query;
}

const fightSchema = Schema.Struct({
  id: Schema.Int,
  encounterID: Schema.Int,
  name: Schema.String,
  difficulty: Schema.optional(Schema.NullOr(Schema.Int)),
  size: Schema.optional(Schema.NullOr(Schema.Int)),
  kill: Schema.optional(Schema.NullOr(Schema.Boolean)),
  bossPercentage: Schema.optional(Schema.NullOr(Schema.Finite)),
  fightPercentage: Schema.optional(Schema.NullOr(Schema.Finite)),
  startTime: Schema.Finite,
  endTime: Schema.Finite,
  inProgress: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

export type ReportFight = typeof fightSchema.Type;

export const reportSchema = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  startTime: Schema.Finite,
  endTime: Schema.Finite,
  guild: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
  zone: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
  fights: Schema.optional(Schema.NullOr(Schema.Array(fightSchema))),
});

export type ReportMeta = typeof reportSchema.Type;

const REPORT_FIELDS = "code title startTime endTime guild { id } zone { name } fights { id encounterID name difficulty size kill bossPercentage fightPercentage startTime endTime inProgress }";

const reportFightsQuery = defineQuery({
  name: "ReportFights",
  text: `query ReportFights($code: String!) { reportData { report(code: $code) { ${REPORT_FIELDS} } } ${QUOTA_FIELDS} }`,
  schema: Schema.Struct({ ...withQuota.fields, reportData: Schema.Struct({ report: Schema.NullOr(reportSchema) }) }),
  pick: raw => raw.reportData.report,
});

const guildReportSchema = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  startTime: Schema.Finite,
  endTime: Schema.Finite,
  guild: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
  guildTag: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int, name: Schema.String }))),
  zone: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
});

export type GuildReport = typeof guildReportSchema.Type;

interface GuildReportPage {
  readonly reports: readonly GuildReport[];
  readonly hasMore: boolean;
}

const guildReportsQuery = defineQuery({
  name: "GuildReports",
  text: `query GuildReports($guild: Int!, $from: Float!, $to: Float!, $page: Int!) { reportData { reports(guildID: $guild, startTime: $from, endTime: $to, page: $page, limit: 10) { has_more_pages data { code title startTime endTime guild { id } guildTag { id name } zone { name } } } } ${QUOTA_FIELDS} }`,
  schema: Schema.Struct({ ...withQuota.fields, reportData: Schema.Struct({ reports: Schema.NullOr(Schema.Struct({ has_more_pages: Schema.Boolean, data: Schema.Array(guildReportSchema) })) }) }),
  pick: raw => raw.reportData.reports === null ? null : { reports: raw.reportData.reports.data, hasMore: raw.reportData.reports.has_more_pages },
});

export type TableKind = typeof TABLE_KINDS[number];

export interface ReadOptions {
  readonly enemies?: boolean;
  readonly by?: "Ability" | "Source" | "Target";
  readonly source?: number;
  readonly target?: number;
  readonly ability?: number;
  readonly from?: number;
  readonly to?: number;
  readonly limit?: number;
  readonly filter?: string;
}

const whole = (value: number): number => {
  if (!Number.isSafeInteger(value)) throw new Error("A read option must be a whole number.");

  return value;
};

function narrow(options: ReadOptions): string {
  return [
    options.enemies === true ? ", hostilityType: Enemies" : "",
    options.by === undefined ? "" : `, viewBy: ${options.by}`,
    options.source === undefined ? "" : `, sourceID: ${whole(options.source)}`,
    options.target === undefined ? "" : `, targetID: ${whole(options.target)}`,
    options.ability === undefined ? "" : `, abilityID: ${whole(options.ability)}`,
  ].join("");
}

const tableSchema = Schema.Struct({ ...withQuota.fields, reportData: Schema.Struct({ report: Schema.NullOr(Schema.Struct({ table: Schema.Json })) }) });

const pickTable = (raw: typeof tableSchema.Type) => raw.reportData.report === null || raw.reportData.report.table === undefined || raw.reportData.report.table === null ? null : raw.reportData.report.table;

const tableQuery = (options: ReadOptions = {}, name = "FightTable") => defineQuery({
  name,
  text: `query ${name}($code: String!, $fight: Int!, $kind: TableDataType!) { reportData { report(code: $code) { table(fightIDs: [$fight], dataType: $kind${narrow(options)}${options.from === undefined ? "" : `, startTime: ${whole(options.from)}`}${options.to === undefined ? "" : `, endTime: ${whole(options.to)}`}) } } ${QUOTA_FIELDS} }`,
  schema: tableSchema,
  pick: pickTable,
});

const abilityTableQuery = tableQuery({ by: "Ability" }, "FightAbilityTable");

interface ReportActor {
  readonly id: number;
  readonly name: string;
  readonly type: string | null;
  readonly subType: string | null;
}

const actorsSchema = Schema.Struct({
  ...withQuota.fields,
  reportData: Schema.Struct({
    report: Schema.NullOr(Schema.Struct({
      masterData: Schema.NullOr(Schema.Struct({
        actors: Schema.Array(looseStruct({
          id: Schema.Int,
          name: Schema.String,
          type: Schema.optional(Schema.NullOr(Schema.String)),
          subType: Schema.optional(Schema.NullOr(Schema.String)),
        })),
      })),
    })),
  }),
});

const actorsQuery = defineQuery({
  name: "ReportActors",
  text: `query ReportActors($code: String!) { reportData { report(code: $code) { masterData { actors { id name type subType } } } } ${QUOTA_FIELDS} }`,
  schema: actorsSchema,
  pick: (raw): ReportActor[] | null => raw.reportData.report?.masterData == null ? null : raw.reportData.report.masterData.actors.map(actor => ({ id: actor.id, name: actor.name, type: actor.type ?? null, subType: actor.subType ?? null })),
});

type EventKind = typeof EVENT_KINDS[number];

const EVENT_PAGE = 10_000;

export interface EventPage {
  readonly events: WclJson;
  readonly next: number | null;
}

const eventsSchema = Schema.Struct({
  ...withQuota.fields,
  reportData: Schema.Struct({
    report: Schema.NullOr(Schema.Struct({
      events: Schema.NullOr(Schema.Struct({ data: Schema.Json, nextPageTimestamp: Schema.optional(Schema.NullOr(Schema.Finite)) })),
    })),
  }),
});

const eventsQuery = (options: ReadOptions = {}) => defineQuery({
  name: "FightEvents",
  text: `query FightEvents($code: String!, $fight: Int!, $kind: EventDataType!, $from: Float!, $to: Float!${options.filter === undefined ? "" : ", $filter: String!"}) { reportData { report(code: $code) { events(fightIDs: [$fight], dataType: $kind, startTime: $from, endTime: $to, limit: ${whole(options.limit ?? EVENT_PAGE)}${narrow(options)}${options.filter === undefined ? "" : ", filterExpression: $filter"}) { data nextPageTimestamp } } } ${QUOTA_FIELDS} }`,
  schema: eventsSchema,
  pick: (raw): EventPage | null => raw.reportData.report?.events == null ? null : { events: raw.reportData.report.events.data, next: raw.reportData.report.events.nextPageTimestamp ?? null },
});

const rankingsQuery = defineQuery({
  name: "FightParses",
  text: `query FightParses($code: String!, $fight: Int!) { reportData { report(code: $code) { rankings(fightIDs: [$fight], playerMetric: default, compare: Parses) } } ${QUOTA_FIELDS} }`,
  schema: Schema.Struct({ ...withQuota.fields, reportData: Schema.Struct({ report: Schema.NullOr(Schema.Struct({ rankings: Schema.Json })) }) }),
  pick: raw => raw.reportData.report === null || raw.reportData.report.rankings === undefined || raw.reportData.report.rankings === null ? null : raw.reportData.report.rankings,
});

export type WclTransport<R = never> = typeof fetch & { readonly around?: DiscordAround<R> };

export interface WclDeps<R = never> {
  readonly fetch: WclTransport<R>;
  readonly now?: () => number;
  readonly timeoutMs?: number | undefined;
  readonly budget?: WclPoints["Service"] | null;
}

export interface WclClient<R = never> {
  reportFights(code: string, priority?: Priority): Effect.Effect<WclResult<ReportMeta>, LeaseLost | D1Failed, R>;
  guildReports(from: number, to: number, page: number, priority?: Priority): Effect.Effect<WclResult<GuildReportPage>, LeaseLost | D1Failed, R>;
  table(code: string, fight: number, kind: TableKind, priority?: Priority, options?: ReadOptions): Effect.Effect<WclResult<WclJson>, LeaseLost | D1Failed, R>;
  rankings(code: string, fight: number, priority?: Priority): Effect.Effect<WclResult<WclJson>, LeaseLost | D1Failed, R>;
  abilityTable(code: string, fight: number, kind: TableKind, priority?: Priority): Effect.Effect<WclResult<WclJson>, LeaseLost | D1Failed, R>;
  events(code: string, fight: number, kind: EventKind, from: number, to: number, priority?: Priority, options?: ReadOptions): Effect.Effect<WclResult<EventPage>, LeaseLost | D1Failed, R>;
  actors(code: string, priority?: Priority): Effect.Effect<WclResult<readonly ReportActor[]>, LeaseLost | D1Failed, R>;
  query(text: string, variables: Readonly<Record<string, WclJson>>, priority?: Priority): Effect.Effect<WclResult<QueryAnswer>, LeaseLost | D1Failed, R>;
}

export interface QueryAnswer {
  readonly data: WclJson;
  readonly errors: readonly string[];
}

function settle<T, R>(answer: Effect.Effect<Answer<T>, WclStop, R>): Effect.Effect<WclResult<T>, LeaseLost | D1Failed, R> {
  return Effect.matchEffect(answer, {
    onSuccess: ({ value, partial }) => Effect.succeed<WclResult<T>>({ ok: true, value, partial }),
    onFailure: (error): Effect.Effect<WclResult<T>, LeaseLost | D1Failed> => error instanceof LeaseLost || error instanceof D1Failed
      ? Effect.fail(error)
      : Effect.succeed({ ok: false, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds }),
  });
}

function makeWclClient<R>(config: WclConfig, api: WclApi<R>): WclClient<R | EntryScope> {
  function sharedReads<Result>() {
    const sharing = new Map<string, { readonly priority: Priority; readonly read: Deferred.Deferred<WclResult<Result>, LeaseLost | D1Failed> }>();

    function run<Raw>(
      query: NamedQuery<Raw, Result>,
      variables: Readonly<Record<string, string | number>>,
      priority: Priority,
    ): Effect.Effect<WclResult<Result>, LeaseLost | D1Failed, R | EntryScope> {
      return Effect.uninterruptibleMask(restore => Effect.suspend(() => {
        const key = `${query.text}\n${JSON.stringify(variables)}`;
        const kept = sharing.get(key);

        if (kept === undefined) {
          const started = Deferred.makeUnsafe<WclResult<Result>, LeaseLost | D1Failed>();
          const entry = { priority, read: started };
          sharing.set(key, entry);

          const work = restore(settle(api.read(query, variables, priority))).pipe(
            Effect.onExit(() => Effect.sync(() => {
              if (sharing.get(key) === entry) sharing.delete(key);
            })),
            Deferred.into(started),
          );

          return Effect.flatMap(EntryScope, scope => Effect.forkIn(work, scope)).pipe(Effect.andThen(restore(Deferred.await(started))));
        }

        const shared = restore(Deferred.await(kept.read));

        if (kept.priority === "essential" || kept.priority === priority) return shared;

        return Effect.flatMap(shared, result => result.ok ? Effect.succeed(result) : run(query, variables, priority));
      }));
    }

    return run;
  }

  const readFights = sharedReads<ReportMeta>();
  const readGuildReports = sharedReads<GuildReportPage>();
  const readJson = sharedReads<WclJson>();
  const readEvents = sharedReads<EventPage>();
  const readActors = sharedReads<readonly ReportActor[]>();

  return {
    reportFights: (code, priority = "essential") => readFights(reportFightsQuery, { code }, priority),
    guildReports: (from, to, page, priority = "optional") => readGuildReports(guildReportsQuery, { guild: config.guildId, from, to, page }, priority),
    table: (code, fight, kind, priority = "essential", options) => readJson(tableQuery(options), { code, fight, kind }, priority),
    rankings: (code, fight, priority = "optional") => readJson(rankingsQuery, { code, fight }, priority),
    abilityTable: (code, fight, kind, priority = "essential") => readJson(abilityTableQuery, { code, fight, kind }, priority),
    events: (code, fight, kind, from, to, priority = "essential", options) => readEvents(eventsQuery(options), options?.filter === undefined ? { code, fight, kind, from, to } : { code, fight, kind, from, to, filter: options.filter }, priority),
    actors: (code, priority = "optional") => readActors(actorsQuery, { code }, priority),
    query: (text, variables, priority = "optional") => settle(api.query(text, variables, priority)),
  };
}

export function createWclClient<R = never>(config: WclConfig, deps: WclDeps<R>): WclClient<R | WclClientStores> {
  const http = wclHttp(deps.fetch, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  return makeWclClient(config, wclApi(config, deps.now ?? Date.now, http, deps.budget ?? WclPoints.none));
}
