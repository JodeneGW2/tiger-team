import { splitPost } from "./discord-format.ts";
import { failureCode, recoverEffectVoid } from "./background-failures.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { D1Failed, tryD1Sync as trySync, tryD1 } from "./stores/d1.ts";
import { AgentUsageStore } from "./stores/agent-usage-store.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { LogReportStore } from "./stores/log-report-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { LIVE_WATCH_FRESH_MS, PullStore, type LiveWatchRow, type PullCandidate, type PullGroup, type PullGroupTimes, type PullRef, type PullRow, type PullScope } from "./stores/pull-store.ts";
import { RaidSnapshotStore } from "./stores/raid-snapshot-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { discordHttpError, DiscordHttpError, discordMessagesPath, postOnce, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { createHistoryReadabilityVerifier, discordMessageSchema, hasPostOnceAttempt, postOnceLedger, sendDiscordRequest } from "./discord-rest.ts";
import { CREW_NAMES, CREWS, type CrewSlug } from "@tiger/core/crews";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { raidCrewOf } from "./domain/raid-snapshot.ts";
import { PiRefusedError } from "@tiger/core/pi-tools-client";
import { BOT_RUN_BACKSTOP, BOT_RUN_MODEL, type PiBotService } from "@tiger/core/pi-bot";
import { runTrackedAgent } from "./agent-usage.ts";
import { parseSkill } from "./agent-skills.ts";
import type { GuildEvent } from "./events-domain.ts";
import { claimOrRetry } from "./job-retry.ts";
import { liveNightTools, livePullTools } from "./live-pull-tools.ts";
import type { BotOperation } from "./operation-layer.ts";
import { readSetting } from "./maintenance-post.ts";
import { SYSTEM_SKILL_FILES } from "./system-skills-data.ts";
import { reportUrl, wclConfig, type GuildReport, type ReportFight, type ReportMeta, type WclEnv } from "./warcraftlogs-client.ts";
import { MAX_PAGES, WINDOW_BEFORE_MS, readLink, readLinkByCode } from "./warcraftlogs-link.ts";
import { fightLine, isBoss, isRefusal, loadRaidReport, plain, refreshReport, dieOnLease, wclRuntime, type WclRuntime } from "./warcraftlogs-reads.ts";

const decodeDiscordMessages = Schema.decodeUnknownSync(Schema.Array(discordMessageSchema));

export const LIVE_PULL_SETTING = "live_pull_analysis";

const LIVE_PULL_JOB_KIND = "live_pull_analysis";

const LIVE_FRESH_MS = LIVE_WATCH_FRESH_MS;

const MEMBER_GROUP_CONCURRENCY = 8;

const CLOCK_SKEW_MS = 60_000;

const SETTLE_MS = 60_000;

const MAX_AGE_MS = 45 * 60_000;

const MAX_NEW_PER_TICK = 6;

const MIN_PULL_MS = 30_000;

const RESEND_MS = 10 * 60_000;

const STALL_MS = 30 * 60_000;

const SUMMARY_AFTER_MS = 30 * 60_000;

const SUMMARY_MAX_AGE_MS = 12 * 60 * 60_000;

const SUMMARY_POSTS = 12;

const SUMMARY_POST_CHARS = 1_900;

const MEMBER_CHECKS = 50;

export const LIVE_PULL_TIMEOUT_MS = 300_000;

const ACTOR = { member_id: "live-pulls" } as const;

export type LiveGroupEvent = Pick<GuildEvent, "kind" | "unofficial" | "status" | "title">;

export interface LivePullEnv extends WclEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_LIVE_PULLS_FORUM_ID?: string;
  readonly PI_AGENT?: PiBotService | undefined;
  readonly JOBS?: { send(message: { readonly id: string }): Promise<void> } | undefined;
  readonly EVENT_OBJECT?: { getByName(id: string): { read(): Promise<LiveGroupEvent | null> } } | undefined;
}

export function livePullsEnabled(): Effect.Effect<boolean, D1Failed, SettingsStore> {
  return Effect.map(readSetting(LIVE_PULL_SETTING), value => value !== "off");
}

export function setLivePulls(enabled: boolean, actor: string, now: string): Effect.Effect<boolean, D1Failed, SettingsStore> {
  return Effect.flatMap(SettingsStore, store => store.upsertByActor(LIVE_PULL_SETTING, enabled ? "on" : "off", now, actor, "on"));
}

const SCOPES = ["raid", "member"] as const satisfies readonly PullScope[];

const refOf = (scope: PullScope, id: number | string): PullRef => scope === "raid" ? { scope, id: Number(id) } : { scope, id: String(id) };

const keyOf = (ref: PullRef): string => `${ref.scope}:${ref.id}`;

const raidIdOf = (group: PullRef): number => group.scope === "raid" ? group.id : 0;

function groupOf(ref: PullRef): Effect.Effect<PullGroup | null, D1Failed, PullStore> {
  return Effect.flatMap(PullStore, store => store.readGroup(ref));
}

function groupsInTime(now: string, only: PullRef | null = null): Effect.Effect<readonly PullCandidate[], D1Failed, PullStore> {
  return Effect.flatMap(PullStore, store => store.listGroupsInTime(now, only));
}

const readPullRow = (scope: PullScope, code: string, fight: number) =>
  Effect.flatMap(PullStore, store => store.readPull(scope, code, fight));

const jobIdOf = (code: string, fight: number) => `live-pull:${code}:${fight}`;

const payloadSchema = Schema.Union([
  Schema.Struct({ report: Schema.String, fight: positiveInt, scope: Schema.Literals(SCOPES) }),
  Schema.Struct({ night: positiveInt, scope: Schema.Literal("raid") }),
  Schema.Struct({ night: Schema.String.check(Schema.isMinLength(1)), scope: Schema.Literal("member") }),
]);

const decodePayload = Schema.decodeUnknownSync(payloadSchema);

type JobPayload = typeof payloadSchema.Type;

function enqueue(env: LivePullEnv, id: string, payload: JobPayload, now: string): Effect.Effect<boolean, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const created = yield* jobs.create(ACTOR, { id, job_key: id, kind: LIVE_PULL_JOB_KIND, payload: JSON.stringify(payload), now });

    if (created.job.state !== "created" && created.job.state !== "enqueued") return false;
    const queue = env.JOBS;

    if (queue !== undefined) yield* tryD1("live-pulls.enqueueSend", () => queue.send({ id }));
    yield* jobs.markEnqueued(ACTOR, { id, now });

    return created.job.state === "created";
  });
}

function enqueuePull(env: LivePullEnv, scope: PullScope, code: string, fight: number, now: string): Effect.Effect<void, D1Failed, PullStore | JobsStore> {
  return Effect.gen(function* () {
    if (yield* enqueue(env, jobIdOf(code, fight), { report: code, fight, scope }, now)) {
      yield* Effect.flatMap(PullStore, store => store.touchQueuedPull(scope, code, fight, now));
    }
  });
}

function supersede(now: string, only?: LiveWatchRow): Effect.Effect<void, D1Failed, PullStore> {
  return Effect.flatMap(PullStore, store => store.supersedeQueuedPulls(now, only));
}

function dispatch(env: LivePullEnv, now: string, only?: LiveWatchRow): Effect.Effect<void, D1Failed, PullStore | JobsStore> {
  return Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const jobs = yield* JobsStore;
    const pulls = yield* PullStore;

    for (const scope of only ? [only.scope] : SCOPES) {
      const heads = yield* pulls.listDispatchHeads(scope, only?.report_code ?? null);

      for (const head of heads) {
        const job = yield* jobs.get(ACTOR, { id: jobIdOf(head.report_code, head.fight) });

        if (job?.state === "enqueued" && Date.parse(head.updated_at) > nowMs - RESEND_MS) continue;
        yield* enqueuePull(env, scope, head.report_code, head.fight, now);
      }
    }
  });
}

function failStalled(env: LivePullEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, PullStore | PostOnceStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    const cutoff = new Date(Date.parse(now) - STALL_MS).toISOString();
    const pulls = yield* PullStore;

    for (const scope of SCOPES) {
      const stalled = yield* pulls.listStalledPulls(scope, cutoff);

      for (const row of stalled) yield* failPull(env, transport, scope, row, "stalled", now);
    }
  });
}

interface Activity {
  readonly startTime: number;
  readonly endTime: number;
  readonly fights?: readonly ReportFight[] | null | undefined;
}

const lastEventOf = (report: Activity): number => Math.max(report.endTime, ...(report.fights ?? []).map(fight => report.startTime + fight.endTime));

function isLiveLog(report: Activity, group: Pick<PullGroupTimes, "starts_at">, nowMs: number): boolean {
  const last = lastEventOf(report);
  const start = Date.parse(group.starts_at);

  return report.startTime >= start - WINDOW_BEFORE_MS && last >= start && last <= nowMs + CLOCK_SKEW_MS && nowMs - last <= LIVE_FRESH_MS;
}

function crewOfTag(name: string | null | undefined): CrewSlug | null {
  const wanted = name?.trim().toLowerCase();

  return CREWS.find(crew => CREW_NAMES[crew].toLowerCase() === wanted) ?? null;
}

function nearestGroups<T extends PullGroupTimes>(groups: readonly T[], at: number): readonly T[] {
  const gap = (item: T): number => Math.abs(Date.parse(item.starts_at) - at);
  const least = Math.min(...groups.map(gap));

  return groups.filter(item => gap(item) === least);
}

function refreshMemberGroups(env: LivePullEnv, now: string): Effect.Effect<void, D1Failed, PullStore> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.void;

  return Effect.gen(function* () {
    const pulls = yield* PullStore;
    const events = yield* pulls.listActiveMemberEventIds(now, MEMBER_CHECKS);

    yield* Effect.forEach(events, id =>
      Effect.gen(function* () {
        const stub = objects.getByName(id);
        const event = yield* tryD1("live-pulls.readMemberEvent", () => stub.read());

        if (event !== null && event.kind === "raid" && event.unofficial && event.status === "published") {
          yield* pulls.upsertMemberGroup(id, plain(event.title, 60), now);
        } else {
          yield* pulls.deactivateMemberGroup(id);
        }
      }).pipe(Effect.catch(() => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "member_check_failed" }));
      }))), { concurrency: MEMBER_GROUP_CONCURRENCY, discard: true });
  });
}

function pullOwnerOf(code: string): Effect.Effect<string | null, D1Failed, PullStore> {
  return Effect.map(Effect.flatMap(PullStore, store => store.findPullOwner(code)), owner => owner === null ? null : keyOf(owner));
}

function ownerOf(code: string): Effect.Effect<string | null, D1Failed, PullStore> {
  return Effect.flatMap(
    Effect.flatMap(PullStore, store => store.findWatchOwner(code)),
    watched => watched === null ? pullOwnerOf(code) : Effect.succeed(keyOf(refOf(watched.scope, watched.group_id))),
  );
}

const dropWatch = (scope: PullScope, groupId: string) =>
  Effect.flatMap(PullStore, store => store.dropWatch(scope, groupId));

function saveWatch(group: PullRef, code: string, lastEvent: number): Effect.Effect<void, D1Failed, PullStore> {
  return Effect.gen(function* () {
    const owner = yield* ownerOf(code);

    if (owner !== null && owner !== keyOf(group)) {
      console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "report_owned" }));

      return;
    }

    yield* Effect.flatMap(PullStore, store => store.upsertWatch(group.scope, String(group.id), code, new Date(lastEvent).toISOString()));
  });
}

interface Watch {
  readonly rt: WclRuntime<BotOperation>;
  readonly guildId: number;
}

function findLiveReports(watch: Watch, now: string): Effect.Effect<void, D1Failed, PullStore | LogReportStore | RaidSnapshotStore | BotOperation> {
  return dieOnLease(Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const pulls = yield* PullStore;
    const groups = (yield* groupsInTime(now)).filter(group => Number.isFinite(Date.parse(group.starts_at)) && Number.isFinite(Date.parse(group.ends_at)));
    const inTime = new Set(groups.map(keyOf));

    for (const row of yield* pulls.listWatchEvidence()) {
      if (!inTime.has(keyOf(refOf(row.scope, row.group_id))) || nowMs - Date.parse(row.evidence_at) > LIVE_FRESH_MS) yield* dropWatch(row.scope, row.group_id);
    }

    if (groups.length === 0 || watch.rt.client === null) return;
    const from = Math.min(...groups.map(group => Date.parse(group.starts_at))) - WINDOW_BEFORE_MS;
    const to = Math.max(...groups.map(group => Date.parse(group.ends_at)));
    const reports: GuildReport[] = [];

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const search = yield* watch.rt.client.guildReports(from, to, page, "essential");

      if (!search.ok || search.partial) {
        console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "search_failed", reason: search.ok ? "partial" : search.reason }));

        return;
      }

      reports.push(...search.value.reports.filter(report => report.guild?.id === watch.guildId));

      if (!search.value.hasMore) break;

      if (page === MAX_PAGES) return;
    }

    const claims = new Map<string, { readonly group: PullCandidate; readonly found: Map<string, number> }>();

    const claim = (group: PullCandidate, report: Activity & { readonly code: string }): void => {
      const held = claims.get(keyOf(group)) ?? { group, found: new Map<string, number>() };

      held.found.set(report.code, lastEventOf(report));
      claims.set(keyOf(group), held);
    };

    const decided = new Set<string>();
    const open: PullCandidate[] = [];

    for (const group of groups) {
      const link = group.scope === "raid" ? yield* readLink(group.id) : null;
      const report = link === null ? undefined : reports.find(item => item.code === link.code);

      if (link === null) open.push(group);
      else decided.add(keyOf(group));

      if (report !== undefined && isLiveLog(report, group, nowMs)) claim(group, report);
    }

    const crews = new Map<string, CrewSlug | null>();

    const crewOf = (group: PullCandidate): Effect.Effect<CrewSlug | null, D1Failed, RaidSnapshotStore> => Effect.gen(function* () {
      if (!crews.has(keyOf(group))) crews.set(keyOf(group), group.scope === "raid" ? yield* raidCrewOf(group.id, group.crew_title) : null);

      return crews.get(keyOf(group)) ?? null;
    });

    let tied = 0;
    let mismatched = 0;
    const untagged: typeof reports = [];

    for (const report of reports) {
      if ((yield* readLinkByCode(report.code)) !== null) continue;
      const tag = crewOfTag(report.guildTag?.name);

      if (tag === null) {
        untagged.push(report);

        continue;
      }

      const mine: PullCandidate[] = [];

      for (const group of open) if (isLiveLog(report, group, nowMs) && (yield* crewOf(group)) === tag) mine.push(group);
      const [only] = mine;

      if (only !== undefined && mine.length === 1) {
        claim(only, report);
        decided.add(keyOf(only));
      } else mismatched += 1;
    }

    const alone = (group: PullCandidate): boolean => group.peers === (group.scope === "raid" ? 0 : groups.filter(other => decided.has(keyOf(other)) && keyOf(other) !== keyOf(group) && Date.parse(other.starts_at) === Date.parse(group.starts_at)).length);
    const free = open.filter(group => !decided.has(keyOf(group)));

    for (const report of untagged) {
      const nearest = nearestGroups(free.filter(group => isLiveLog(report, group, nowMs)), report.startTime);
      const [owner] = nearest;

      if (owner === undefined) continue;

      if (nearest.length === 1 && alone(owner)) claim(owner, report);
      else tied += 1;
    }

    if (tied > 0) console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "unlinked_same_start", reports: tied }));

    if (mismatched > 0) console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "tag_without_one_group", reports: mismatched }));

    const wanted = new Map<string, { readonly group: PullCandidate; readonly code: string; readonly last: number }>();

    for (const { group, found } of claims.values()) {
      const [only] = found;

      if (found.size === 1 && only !== undefined) wanted.set(keyOf(group), { group, code: only[0], last: only[1] });
      else console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "several_live_reports", reports: found.size }));
    }

    for (const row of yield* pulls.listWatches()) {
      if (wanted.get(keyOf(refOf(row.scope, row.group_id)))?.code !== row.report_code) yield* dropWatch(row.scope, row.group_id);
    }

    for (const { group, code, last } of wanted.values()) yield* saveWatch(group, code, last);
  }));
}

function freshWatches(nowMs: number): Effect.Effect<readonly LiveWatchRow[], D1Failed, PullStore> {
  return Effect.flatMap(PullStore, store => store.listFreshWatches(new Date(nowMs - LIVE_FRESH_MS).toISOString()));
}

function pullNumber(meta: ReportMeta, fight: ReportFight): number {
  const name = plain(fight.name, 60);

  return (meta.fights ?? []).filter(item => isBoss(item) && plain(item.name, 60) === name).findIndex(item => item.id === fight.id) + 1;
}

function endedBossFights(meta: ReportMeta, nowMs: number): readonly ReportFight[] {
  return (meta.fights ?? []).filter(fight => isBoss(fight) && fight.inProgress !== true && fight.endTime > fight.startTime && nowMs - (meta.startTime + fight.endTime) >= SETTLE_MS).sort((a, b) => a.id - b.id);
}

function liveForum(env: Pick<LivePullEnv, "DISCORD_LIVE_PULLS_FORUM_ID">): string | null {
  const value = env.DISCORD_LIVE_PULLS_FORUM_ID?.trim();

  return value !== undefined && /^\d{17,20}$/u.test(value) ? value : null;
}

function watchOf(env: LivePullEnv, transport: typeof fetch, now: string): Effect.Effect<Watch | null> {
  const config = wclConfig(env);

  if (env.PI_AGENT === undefined || liveForum(env) === null || config === null) return Effect.succeed(null);

  return Effect.map(wclRuntime(env, transport, now), rt => ({ rt, guildId: config.guildId }));
}

export function runLivePullWatcher(env: LivePullEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    if (!(yield* livePullsEnabled())) {
      yield* Effect.flatMap(PullStore, store => store.skipAllQueuedPullsOff(now));

      return;
    }

    const watch = yield* watchOf(env, transport, now);

    if (watch !== null) {
      yield* refreshMemberGroups(env, now);
      yield* findLiveReports(watch, now);
      yield* watchLiveReports(watch, now, yield* freshWatches(Date.parse(now)));
    }

    yield* supersede(now);
    yield* dispatch(env, now);
    yield* failStalled(env, transport, now);
    yield* queueSummaries(env, transport, now);
  });
}

export function runLivePullMinute(env: LivePullEnv, now: string, transport: typeof fetch = fetch): Effect.Effect<void, D1Failed, BotOperation> {
  if (env.PI_AGENT === undefined || liveForum(env) === null || wclConfig(env) === null) return Effect.void;

  return Effect.gen(function* () {
    const watch = yield* watchOf(env, transport, now);

    if (watch === null) return;
    const fresh = yield* freshWatches(Date.parse(now));

    if (fresh.length === 0 || !(yield* livePullsEnabled())) return;

    for (const row of yield* watchLiveReports(watch, now, fresh)) {
      yield* supersede(now, row);
      yield* dispatch(env, now, row);
    }
  });
}

const nightJobId = (ref: PullRef): string => ref.scope === "raid" ? `live-night:${ref.id}` : `live-night:member:${ref.id}`;

function saveFightState(ref: PullGroup, meta: ReportMeta, now: string): Effect.Effect<void, D1Failed, PullStore> {
  const fights = meta.fights ?? [];

  if (fights.length === 0) return Effect.void;
  const lastEnd = meta.startTime + Math.max(...fights.map(fight => fight.endTime));

  return Effect.flatMap(PullStore, store => store.saveFightState({
    ref,
    threadName: threadNameOf(ref),
    now,
    fightsEndAt: new Date(lastEnd).toISOString(),
    fightLive: fights.some(fight => fight.inProgress === true),
  }));
}

function queueSummaries(env: LivePullEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, PullStore | JobsStore | PostOnceStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const stallCutoff = new Date(nowMs - STALL_MS).toISOString();
    const pulls = yield* PullStore;

    const dueInput = {
      now,
      minEndAt: new Date(nowMs - SUMMARY_MAX_AGE_MS).toISOString(),
      maxFightsEndAt: new Date(nowMs - SUMMARY_AFTER_MS).toISOString(),
      freshWatchCutoff: new Date(nowMs - LIVE_FRESH_MS).toISOString(),
    };

    for (const scope of SCOPES) {
      const stalled = yield* pulls.listStalledNightIds(scope, stallCutoff);

      for (const id of stalled) yield* failNight(env, transport, refOf(scope, id), "stalled", now);

      const due = yield* pulls.listDueNights(scope, dueInput);

      for (const night of due) {
        if (night.summary_state === "queued" && night.summary_at !== null && Date.parse(night.summary_at) > nowMs - RESEND_MS) continue;
        const ref = refOf(scope, night.id);
        yield* pulls.queueNightSummary(ref, now);

        yield* enqueue(env, nightJobId(ref), ref.scope === "raid" ? { night: ref.id, scope: ref.scope } : { night: ref.id, scope: ref.scope }, now);
      }
    }
  });
}

function watchStands(row: LiveWatchRow): Effect.Effect<boolean, D1Failed, PullStore | LogReportStore> {
  return Effect.gen(function* () {
    const link = row.scope === "raid" ? yield* readLink(Number(row.group_id)) : null;
    const holder = yield* readLinkByCode(row.report_code);

    if (link === null ? holder !== null : link.code !== row.report_code) return false;
    const owner = yield* pullOwnerOf(row.report_code);

    return owner === null || owner === keyOf(refOf(row.scope, row.group_id));
  });
}

function watchLiveReports(watch: Watch, now: string, rows: readonly LiveWatchRow[]): Effect.Effect<LiveWatchRow[], D1Failed, PullStore | LogReportStore | BotOperation> {
  return dieOnLease(Effect.gen(function* () {
    const changed: LiveWatchRow[] = [];
    const nowMs = Date.parse(now);
    const pulls = yield* PullStore;

    for (const row of rows) {
      const ref = refOf(row.scope, row.group_id);
      const [group] = yield* groupsInTime(now, ref);

      if (group === undefined) continue;

      if (!(yield* watchStands(row))) {
        yield* dropWatch(row.scope, row.group_id);
        console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "watch_dropped" }));
        continue;
      }

      const read = yield* refreshReport(watch.rt, row.report_code, "essential");

      if (!read.ok || read.partial) {
        console.warn(JSON.stringify({ event: "live_pull_watch", outcome: "read_failed", reason: read.ok ? "partial" : read.reason }));
        continue;
      }

      if (read.value.guild?.id !== watch.guildId) continue;
      const meta = read.value;

      if (!isLiveLog(meta, group, nowMs)) continue;
      yield* pulls.updateWatchEvidence(row.scope, row.group_id, new Date(lastEventOf(meta)).toISOString());
      yield* saveFightState(group, meta, now);

      if (yield* queuePulls(group, row.report_code, meta, nowMs, now)) changed.push(row);
    }

    return changed;
  }));
}

function queuePulls(group: PullGroup, code: string, meta: ReportMeta, nowMs: number, now: string): Effect.Effect<boolean, D1Failed, PullStore> {
  return Effect.gen(function* () {
    const pulls = yield* PullStore;
    const known = new Set(yield* pulls.listKnownFights(group.scope, code));
    let queued = 0;

    for (const fight of endedBossFights(meta, nowMs).filter(item => !known.has(item.id))) {
      const skipReason = () => {
        if (meta.startTime + fight.startTime < Date.parse(group.starts_at)) return "before_start";

        if (nowMs - (meta.startTime + fight.endTime) > MAX_AGE_MS) return "old";

        return fight.endTime - fight.startTime < MIN_PULL_MS ? "short" : null;
      };

      const skip = skipReason();

      if (skip === null && queued >= MAX_NEW_PER_TICK) break;

      const inserted = yield* pulls.insertPull({
        ref: group,
        reportCode: code,
        fight: fight.id,
        boss: plain(fight.name, 60),
        pullNumber: pullNumber(meta, fight),
        state: skip === null ? "queued" : "skipped",
        reason: skip,
        now,
      });

      if (skip === null && inserted) queued += 1;
    }

    return queued > 0;
  });
}

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeActiveThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, parent_id: Schema.optional(Schema.NullOr(Schema.String)), owner_id: Schema.optional(Schema.NullOr(Schema.String)) })) }));

const forumSchema = Schema.Struct({ id: Snowflake, guild_id: Snowflake, type: Schema.Finite, available_tags: Schema.Array(Schema.Struct({ id: Snowflake, name: Schema.String, moderated: Schema.optional(Schema.Boolean) })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))) });

const decodeForum = Schema.decodeUnknownSync(forumSchema);

const decodePost = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake, guild_id: Snowflake, type: Schema.Finite, parent_id: Schema.optional(Schema.NullOr(Schema.String)) }));

const decodeNonEmptyText = Schema.decodeUnknownOption(Schema.Trim.check(Schema.isMinLength(1)));

const FORUM_TYPE = 15;

const THREAD_TYPE = 11;

interface ForumPostStart {
  readonly name: string;
  readonly auto_archive_duration: 1_440;
  readonly message: DiscordMessagePayload;
  readonly applied_tags?: readonly string[];
}

function discordCall(env: LivePullEnv, transport: DiscordFetch, path: string, body?: DiscordMessagePayload | ForumPostStart): Effect.Effect<Response, Error> {
  return sendDiscordRequest(env, transport, body === undefined ? "GET" : "POST", path, body).pipe(
    Effect.flatMap(response => response.ok ? Effect.succeed(response) : Effect.flatMap(Effect.promise(() => discordHttpError(response)), Effect.fail)),
  );
}

const discordBody = <A>(env: LivePullEnv, transport: DiscordFetch, path: string, decode: (body: Schema.Json) => A, body?: DiscordMessagePayload | ForumPostStart): Effect.Effect<A, Error> =>
  Effect.flatMap(discordCall(env, transport, path, body), response => Effect.tryPromise({ try: async () => decode(await response.json()), catch: toError }));

const discordJson = <A>(operation: string, env: LivePullEnv, transport: DiscordFetch, path: string, decode: ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<A, never>>>, body?: DiscordMessagePayload | ForumPostStart): Effect.Effect<A, D1Failed> =>
  Effect.mapError(discordBody(env, transport, path, decode, body), cause => new D1Failed({ operation, cause }));

const guildDay = (iso: string): string => new Intl.DateTimeFormat("en-CA", { timeZone: GUILD_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

const identityOf = (group: Pick<PullGroup, "id" | "scope">): string => ` · #${group.scope === "member" ? `m-${group.id}` : group.id}`;

export function threadNameOf(group: Pick<PullGroup, "id" | "scope" | "instance" | "starts_at">, team: string | null = null): string {
  const instance = plain(group.instance, 50);
  const head = [team !== null && !instance.toLowerCase().includes(team.toLowerCase()) ? team : null, instance, guildDay(group.starts_at)].filter(part => part !== null && part !== "").join(" · ");
  const identity = identityOf(group);

  return `${head.slice(0, 100 - identity.length)}${identity}`;
}

function teamOf(group: PullGroup): Effect.Effect<string | null, D1Failed, PullStore | RaidSnapshotStore> {
  if (group.scope !== "raid") return Effect.succeed(null);

  return Effect.gen(function* () {
    const title = yield* Effect.flatMap(PullStore, store => store.readRaidCrewTitle(group.id));
    const crew = yield* raidCrewOf(group.id, title ?? group.instance);

    return crew === null ? null : CREW_NAMES[crew];
  });
}

function tagsOf(tags: readonly (typeof forumSchema.Type)["available_tags"][number][], team: string | null, instance: string): string[] {
  const pick = (name: string | null): string[] => {
    const same = name === null ? [] : tags.filter(tag => tag.name.trim().toLowerCase() === name.trim().toLowerCase());
    const [only] = same;

    return same.length === 1 && only !== undefined && only.moderated !== true ? [only.id] : [];
  };

  const crewNames = CREWS.map(crew => CREW_NAMES[crew].toLowerCase());

  return [...pick(team), ...crewNames.includes(instance.trim().toLowerCase()) ? [] : pick(instance)];
}

function readForum(env: LivePullEnv, transport: DiscordFetch, forum: string): Effect.Effect<typeof forumSchema.Type, D1Failed> {
  return Effect.gen(function* () {
    const channel = yield* discordJson("live-pulls.readForum", env, transport, `/channels/${encodeURIComponent(forum)}`, decodeForum);

    if (channel.id !== forum || channel.guild_id !== env.DISCORD_GUILD_ID || channel.type !== FORUM_TYPE) {
      return yield* Effect.fail(new D1Failed({ operation: "live-pulls.readForum", cause: new Error("The live pull forum is not a forum of the guild.") }));
    }

    return channel;
  });
}

function isForumPost(env: LivePullEnv, transport: DiscordFetch, forum: string, thread: string): Effect.Effect<boolean, D1Failed> {
  return discordJson("live-pulls.isForumPost", env, transport, `/channels/${encodeURIComponent(thread)}`, decodePost).pipe(
    Effect.map(post => post.id === thread && post.type === THREAD_TYPE && post.guild_id === env.DISCORD_GUILD_ID && post.parent_id === forum),
    Effect.catch(error => error.cause instanceof DiscordHttpError && error.cause.status === 404 ? Effect.succeed(false) : Effect.fail(error)),
  );
}

function ensureThread(env: LivePullEnv, transport: DiscordFetch, raid: PullGroup, forum: string, now: string): Effect.Effect<string, D1Failed, PullStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    const pulls = yield* PullStore;
    const saved = yield* pulls.readNightThreadId(raid);

    if (saved !== null && (yield* isForumPost(env, transport, forum, saved))) return saved;
    const channel = yield* readForum(env, transport, forum);
    const team = yield* teamOf(raid);
    const name = threadNameOf(raid, team);
    const bot = (yield* discordJson("live-pulls.readBot", env, transport, "/users/@me", decodeId)).id;

    const found = (yield* discordJson("live-pulls.activeThreads", env, transport, `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/threads/active`, decodeActiveThreads))
      .threads.find(thread => thread.parent_id === forum && thread.owner_id === bot && thread.name.endsWith(identityOf(raid)));

    let title = found?.name ?? name;
    let id = found?.id;

    if (id === undefined) {
      const code = yield* pulls.readFirstPullReportCode(raid);
      const applied = tagsOf(channel.available_tags, team, raid.instance).slice(0, 5);

      const starter: DiscordMessagePayload = messageOf(`Live pull notes for **${name.slice(0, name.length - identityOf(raid).length)}**.\nEach boss pull gets a breakdown here when it ends. The night summary comes after the raid.${code === null ? "" : `\n[Warcraft Logs report](<${reportUrl(code)}>)`}`);

      const start: ForumPostStart = applied.length > 0 ? { name, auto_archive_duration: 1_440, message: starter, applied_tags: applied } : { name, auto_archive_duration: 1_440, message: starter };

      if (!(yield* pulls.claimNightForumThread(raid, name, now, saved))) {
        return yield* Effect.fail(new D1Failed({ operation: "live-pulls.claimNightForumThread", cause: new Error("Raid forum post creation is in progress.") }));
      }

      id = (yield* discordJson("live-pulls.createThread", env, transport, `/channels/${encodeURIComponent(forum)}/threads`, decodeId, start)).id;
      title = name;
    }

    yield* pulls.saveNightForumThread(raid, id, title, now);

    return id;
  });
}

interface Slot {
  readonly id: string;
  readonly load: () => Effect.Effect<string | null, D1Failed, PullStore>;
  readonly save: (refs: string) => Effect.Effect<void, D1Failed, PullStore>;
}

const pullSlot = (scope: PullScope, row: Pick<PullRow, "report_code" | "fight">): Slot => ({
  id: jobIdOf(row.report_code, row.fight),
  load: () => Effect.map(readPullRow(scope, row.report_code, row.fight), found => found?.message_ref ?? null),
  save: refs => Effect.flatMap(PullStore, store => store.savePullMessageRef(scope, row.report_code, row.fight, refs)),
});

const nightSlot = (ref: PullRef): Slot => ({
  id: nightJobId(ref),
  load: () => Effect.flatMap(PullStore, store => store.readNightSummaryRef(ref)),
  save: refs => Effect.flatMap(PullStore, store => store.saveNightSummaryRef(ref, refs)),
});

const refsOf = (saved: string | null): string[] => (saved ?? "").split(" ").filter(ref => ref !== "");

const messageOf = (content: string): DiscordMessagePayload => ({ content, allowed_mentions: { parse: [] }, flags: 4_096 });

function postInThread(env: LivePullEnv, transport: DiscordFetch, raid: PullGroup, slot: Slot, parts: readonly string[], now: string): Effect.Effect<void, D1Failed, PullStore | PostOnceStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    const forum = liveForum(env);

    if (forum === null) return yield* Effect.fail(new D1Failed({ operation: "live-pulls.postInThread", cause: new Error("The live pull forum is not set.") }));
    const thread = yield* ensureThread(env, transport, raid, forum, now);
    const legacySlotKey = `${slot.id}#*`;
    const legacySlot = yield* hasPostOnceAttempt(legacySlotKey, "*");

    for (const [index, content] of parts.entries()) {
      const id = index === 0 ? slot.id : `${slot.id}#${index + 1}`;

      const ledger = postOnceLedger({
        now: () => now,
        legacy: legacySlot,
        readResultRef: () => Effect.map(slot.load(), saved => refsOf(saved)[index] ?? null),
        setResultRef: (_id, ref) => Effect.flatMap(slot.load(), saved => {
          const refs = refsOf(saved);
          refs[index] = ref;

          return slot.save(refs.join(" "));
        }),
      });

      yield* Effect.mapError(postOnce({ jobId: id, jobKey: id, channelId: thread, message: messageOf(content) }, {
        ledger,
        transport: {
          listMessages: (channelId: string, limit: number, options) => discordBody(env, transport, discordMessagesPath(channelId, limit, options), decodeDiscordMessages),
          createMessage: (channelId: string, payload: DiscordMessagePayload) => discordBody(env, transport, `/channels/${encodeURIComponent(channelId)}/messages`, decodeId, payload),
          verifyHistoryReadable: createHistoryReadabilityVerifier({
            guildId: env.DISCORD_GUILD_ID,
            botUserId: env.DISCORD_APPLICATION_ID,
            getResponse: path => discordCall(env, transport, path),
          }),
        },
        botUserId: env.DISCORD_APPLICATION_ID,
      }), cause => new D1Failed({ operation: "live-pulls.postOnce", cause }));
    }

    if (legacySlot) {
      yield* Effect.flatMap(PostOnceStore, store => store.clearWildcardAttempt(legacySlotKey));
    }
  });
}

const seconds = (value: number): string => `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;

export function headerOf(input: { readonly pull: number; readonly boss: string; readonly result: string; readonly percent: number | null; readonly durationSeconds: number }): string {
  const result = Match.value(input.result).pipe(
    Match.when("kill", () => "Kill"),
    Match.when("wipe", () => `Wipe${input.percent === null ? "" : ` ${Math.round(input.percent)}%`}`),
    Match.orElse(() => "Pull"),
  );

  return `**Pull ${input.pull} · ${plain(input.boss, 60)} · ${result} · ${seconds(input.durationSeconds)}**`;
}

export function cleanAnalysis(text: string): string {
  const lines = text.replaceAll("\r", "").split("\n").filter(line => !/^\s*\|.*\|\s*$/u.test(line) && !/^\s*[-:| ]{3,}\s*$/u.test(line));

  return lines.join("\n").replace(/@(everyone|here)/giu, "$1").replace(/<@[!&]?\d+>/gu, "").replace(/\n{3,}/gu, "\n\n").trim();
}

export function postText(header: string, analysis: string, code: string, fight: number): string {
  return `${header}\n${cleanAnalysis(analysis)}\n[Fight on Warcraft Logs](<${reportUrl(code)}#fight=${fight}>)`;
}

const REASONS = {
  no_data: "Warcraft Logs gave no data for it.",
  model: "the analysis did not finish.",
  limit: "the analysis ran out of time.",
  stalled: "the analysis did not finish in time.",
} as const satisfies Record<string, string>;

type Reason = keyof typeof REASONS;

const skill = (file: "live-pull-analysis.md" | "live-night-summary.md") => parseSkill(file, SYSTEM_SKILL_FILES[file]);

export const livePullSystem = (): string => skill("live-pull-analysis.md").body;

export const liveNightSystem = (): string => skill("live-night-summary.md").body;

function contextOf(raid: Pick<PullGroup, "instance">, meta: ReportMeta, fight: ReportFight, row: PullRow): string {
  const line = fightLine(meta, fight);

  return JSON.stringify({ raid: raid.instance, report: row.report_code, boss: line.boss, pull: row.pull_number, fight: fight.id, result: line.result, left: line.wipePercent, seconds: line.durationSeconds });
}

type Analysis = { readonly ok: true; readonly text: string; readonly header: string } | { readonly ok: false; readonly reason: Reason };

type ModelOutcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: Reason };

function runModel(env: LivePullEnv, requestId: string, system: string, message: string, tools: ReadOnlyTextTool<Error | D1Failed, BotOperation>[], thinking: "medium" | "high"): Effect.Effect<ModelOutcome, never, AgentUsageStore | BotHistoryStore | BotOperation> {
  const piAgent = env.PI_AGENT;

  if (piAgent === undefined) return Effect.succeed({ ok: false, reason: "model" });

  return runTrackedAgent({ PI_AGENT: piAgent }, { id: requestId, actor: "live-pulls", kind: thinking === "medium" ? "live pull" : "raid summary" },
    { messages: [{ role: "system", content: system }, { role: "user", content: message }] },
    { tools, timeoutMs: LIVE_PULL_TIMEOUT_MS, budget: BOT_RUN_BACKSTOP, model: BOT_RUN_MODEL, thinking, agent: { thinking } }).pipe(
    Effect.map((output): ModelOutcome => {
      const text = decodeNonEmptyText(output.response);

      if (Option.isSome(text)) return { ok: true, text: text.value };

      return { ok: false, reason: output.limit === undefined ? "model" : "limit" };
    }),
    Effect.catch((error): Effect.Effect<ModelOutcome> => {
      const cause = error.cause;
      const outcome = cause instanceof PiRefusedError && cause.status === "invalid-request" ? "invalid_request" : "error";
      console.warn(JSON.stringify({ event: "live_pull_model", outcome, error: failureCode(cause) }));

      return Effect.succeed({ ok: false, reason: "model" });
    }),
  );
}

function analyze(env: LivePullEnv, transport: typeof fetch, row: PullRow, raid: PullGroup, now: string): Effect.Effect<Analysis, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const rt = yield* wclRuntime(env, transport, now, { pinned: row.report_code });
    const loaded = yield* dieOnLease(loadRaidReport(rt, raidIdOf(raid)));

    if (isRefusal(loaded)) return { ok: false, reason: "no_data" };
    const fight = loaded.meta.fights?.find(item => item.id === row.fight);

    if (fight === undefined || !isBoss(fight)) return { ok: false, reason: "no_data" };
    const line = fightLine(loaded.meta, fight);
    const header = headerOf({ pull: row.pull_number, boss: line.boss, result: line.result, percent: line.wipePercent, durationSeconds: line.durationSeconds });
    const tools = livePullTools(rt, raidIdOf(raid), row.fight);
    const result = yield* runModel(env, `live-pull-${row.report_code}-${row.fight}-${row.attempts}`, livePullSystem(), contextOf(raid, loaded.meta, fight, row), tools, "medium");

    return result.ok ? { ok: true, text: result.text, header } : result;
  });
}

function failPull(env: LivePullEnv, transport: DiscordFetch, scope: PullScope, row: PullRow, reason: Reason, now: string): Effect.Effect<void, D1Failed, PullStore | PostOnceStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    if (!(yield* Effect.flatMap(PullStore, store => store.failPull(scope, row.report_code, row.fight, reason, now)))) return;
    const raid = yield* groupOf(refOf(scope, row.group_id));

    if (raid === null) return;

    yield* postInThread(env, transport, raid, pullSlot(scope, row), [`Could not read ${row.boss} pull ${row.pull_number}: ${REASONS[reason]}`], now).pipe(
      Effect.catch(error => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "live_pull_post", outcome: "failure_line_failed", error: failureCode(error.cause) }));
      })),
    );
  });
}

const decodeReactionList = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, reactions: Schema.optional(Schema.Array(Schema.Struct({ count: Schema.Finite, emoji: Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) }) }))) })));

function storeReactions(env: LivePullEnv, transport: DiscordFetch, night: PullRef): Effect.Effect<void, never, PullStore> {
  return Effect.gen(function* () {
    const pulls = yield* PullStore;

    const posts = (yield* pulls.listPostedPullRefs(night))
      .flatMap(post => {
        const [channel, message] = (refsOf(post.message_ref)[0] ?? "").split(":");

        return channel === undefined || message === undefined ? [] : [{ ...post, channel, message }];
      });

    const thread = yield* pulls.readNightThreadId(night);

    if (thread === null || !posts.some(post => post.channel === thread)) return;
    const messages = yield* discordJson("live-pulls.readReactions", env, transport, `/channels/${encodeURIComponent(thread)}/messages?limit=100`, decodeReactionList);

    for (const post of posts.filter(item => item.channel === thread)) {
      const found = messages.find(message => message.id === post.message);

      if (found === undefined) continue;
      const count = (name: string) => found.reactions?.find(reaction => reaction.emoji.name === name)?.count ?? 0;
      yield* pulls.savePullReactions(night.scope, post.report_code, post.fight, count("👍"), count("👎"));
    }
  }).pipe(Effect.catch(error => Effect.sync(() => {
    console.warn(JSON.stringify({ event: "live_pull_reactions", outcome: "failed", error: failureCode(error.cause) }));
  })));
}

const bodyOf = (analysis: string): string => analysis.split("\n").slice(1, -1).join("\n").slice(0, SUMMARY_POST_CHARS);

function summarize(env: LivePullEnv, transport: typeof fetch, raid: PullGroup, now: string): Effect.Effect<{ readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: Reason }, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const posts = yield* Effect.flatMap(PullStore, store => store.listPostedPullAnalyses(raid));
    const last = posts.at(-1);

    if (last === undefined) return { ok: false, reason: "no_data" };
    const rt = yield* wclRuntime(env, transport, now, { pinned: last.report_code });
    const tools = liveNightTools(rt, raidIdOf(raid), last.fight, raid.starts_at);
    const message = JSON.stringify({ raid: raid.instance, report: last.report_code, pulls: posts.length, omittedPosts: Math.max(0, posts.length - SUMMARY_POSTS), posts: posts.slice(-SUMMARY_POSTS).map(post => ({ boss: plain(post.boss, 60), pull: post.pull_number, text: bodyOf(post.analysis) })) });
    const result = yield* runModel(env, `live-night-${raid.scope === "raid" ? "" : "member-"}${raid.id}`, liveNightSystem(), message, tools, "high");

    return result.ok ? { ok: true, content: `**Night summary · ${plain(raid.instance, 50)} · ${guildDay(raid.starts_at)}**\n${cleanAnalysis(result.text)}\n[Report on Warcraft Logs](<${reportUrl(last.report_code)}>)` } : result;
  });
}

function failNight(env: LivePullEnv, transport: DiscordFetch, night: PullRef, reason: Reason, now: string): Effect.Effect<void, D1Failed, PullStore | PostOnceStore | RaidSnapshotStore> {
  return Effect.gen(function* () {
    if (!(yield* Effect.flatMap(PullStore, store => store.failNight(night, now)))) return;
    const raid = yield* groupOf(night);

    if (raid === null) return;

    yield* postInThread(env, transport, raid, nightSlot(night), [`Could not write the night summary: ${REASONS[reason]}`], now).pipe(
      Effect.catch(error => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "live_pull_post", outcome: "failure_line_failed", error: failureCode(error.cause) }));
      })),
    );
  });
}

function runNight(env: LivePullEnv, transport: DiscordFetch, ref: PullRef, now: string): Effect.Effect<void, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const pulls = yield* PullStore;
    const night = yield* pulls.readNight(ref);

    if (night === null || (night.summary_state !== "queued" && night.summary_state !== "running")) return;
    const raid = yield* groupOf(ref);

    if (raid === null || !(yield* livePullsEnabled())) {
      yield* pulls.skipNight(ref, now);

      return;
    }

    yield* pulls.startNight(ref, now);
    let content = night.summary;

    if (content === null) {
      yield* storeReactions(env, transport, ref);
      const result = yield* summarize(env, transport, raid, now);

      if (!result.ok) {
        yield* failNight(env, transport, ref, result.reason, now);

        return;
      }

      content = result.content;
      yield* pulls.saveNightSummary(ref, content);
    }

    yield* postInThread(env, transport, raid, nightSlot(ref), splitPost(content), now);
    yield* pulls.markNightPosted(ref, now);
  });
}

export function processLivePullJob(job: JobRecord, env: LivePullEnv, transport: DiscordFetch, now = new Date().toISOString(), onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, BotOperation> {
  if (job.kind !== LIVE_PULL_JOB_KIND) return Effect.succeed(false);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const pulls = yield* PullStore;
    const working = yield* claimOrRetry(ACTOR, { id: job.id, now, stale_after_ms: 15 * 60_000 }, onClaim);

    if (working === null) return true;

    const body = Effect.gen(function* () {
      const payload = yield* trySync("live-pulls.decodePayload", () => decodePayload(JSON.parse(working.payload)));

      if ("night" in payload) {
        yield* runNight(env, transport, refOf(payload.scope, payload.night), now);

        return;
      }

      const { scope } = payload;
      const row = yield* readPullRow(scope, payload.report, payload.fight);

      if (row === null || (row.state !== "queued" && row.state !== "running")) return;

      if (!(yield* livePullsEnabled())) {
        yield* pulls.skipPull(scope, row.report_code, row.fight, "off", now, working);

        return;
      }

      const raid = yield* groupOf(refOf(scope, row.group_id));

      if (raid === null) {
        yield* pulls.skipPull(scope, row.report_code, row.fight, "no_raid", now, working);

        return;
      }

      if (!(yield* pulls.startPull(scope, row.report_code, row.fight, now))) return;

      const current = (yield* readPullRow(scope, row.report_code, row.fight)) ?? row;
      let content = current.analysis;

      if (content === null) {
        const result = yield* analyze(env, transport, current, raid, now);

        if (!result.ok) {
          yield* failPull(env, transport, scope, current, result.reason, now);

          return;
        }

        content = postText(result.header, result.text, row.report_code, row.fight);
        yield* pulls.savePullAnalysis(scope, row.report_code, row.fight, content);
      }

      yield* postInThread(env, transport, raid, pullSlot(scope, row), splitPost(content), now);
      yield* pulls.markPullPosted(scope, row.report_code, row.fight, now);
    });

    return yield* body.pipe(
      Effect.flatMap(() => jobs.complete(ACTOR, { id: working.id, attempt: working.lease, now })),
      Effect.as(true),
      Effect.catch(error => recoverEffectVoid("live_pulls_recovery", "retry_job", jobs.retry(ACTOR, { id: working.id, attempt: working.lease, now })).pipe(
        Effect.andThen(Effect.fail(error)),
      )),
    );
  });
}
