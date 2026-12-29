import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { isTerminalDiscordStatus, MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { D1Failed, tryD1Sync as trySync, failD1, tryD1 } from "./stores/d1.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidJobStore, type RaidJobRaidRow as RaidRow } from "./stores/raid-job-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import {
  aroundDiscordFetch,
  DiscordHttpError,
  DiscordRateLimitError,
  isDefiniteRefusalStatus,
  officersChannel,
  postOnce,
  postOnceMarker,
  recoverPostOnce,
  withHiddenMarker,
  type DiscordFetch,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
} from "@tiger/core/discord";
import { signupStateLabel } from "./labels.ts";
import type { WclEnv } from "./warcraftlogs-client.ts";
import { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";
import { askOfficersToPick } from "./warcraftlogs-officer.ts";
import { bullets, fitRows, section } from "./discord-format.ts";
import { postName } from "@tiger/core/game-name";
import { discordMessages, discordRequest, hasPostOnceAttempt, jobLedger, recoveryMessageSchema } from "./discord-rest.ts";
import type { TelemetryService } from "@tiger/core/telemetry";
import {
  claimOrRetry,
  failExpiredLimitJobEffect,
  isLastPullJobKind,
  jobLeaseMs,
  JobRetryError,
  LAST_PULL_RETRY_DELAY_SECONDS,
  reportJobAttemptLimit,
} from "./job-retry.ts";
import { discordFailed } from "./discord-calls.ts";
import { LeaseLost } from "./capabilities/lease.ts";

const SYSTEM_ACTOR = { member_id: "raid-automation" } as const;

const RAID_JOB_KINDS = ["raid_reminder", "raid_card", "raid_last_pull", "raid_last_pull_officers", "raid_thread", "raid_log_link", "raid_log_link_late"] as const;

export type RaidJobKind = typeof RAID_JOB_KINDS[number];

export type RaidJobEligibility =
  | "due"
  | "early"
  | "expired"
  | "held"
  | "cancelled"
  | "missing"
  | "ineligible";

export interface RaidJobEligibilityOptions {
  readonly officersChannelConfigured: boolean;
}

const MINUTE_MS = 60_000;

const DAY_MS = 24 * 60 * MINUTE_MS;

const POST_RAID_JOB_KINDS: ReadonlySet<RaidJobKind> = new Set(["raid_thread", "raid_log_link", "raid_log_link_late"]);

const POST_MESSAGE_JOB_KINDS: ReadonlySet<RaidJobKind> = new Set(["raid_reminder", "raid_card", "raid_last_pull", "raid_last_pull_officers"]);

const raidJobKindSchema = Schema.Literals(RAID_JOB_KINDS);

const decodeRaidJobKindOption = Schema.decodeUnknownOption(raidJobKindSchema);

type WorkersAiBinding = import("@tiger/core/text-model").TextModelAi;

export interface RaidJobEnv extends WclEnv {
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly E2E_FAST_WORKFLOW?: string;
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_RAID_CHANNEL_ID: string;
  readonly DISCORD_REVIEW_CHANNEL_ID?: string;
  readonly FORM_SECRET: string;
  readonly AI: WorkersAiBinding;
  readonly AI_GATEWAY_NAME: string;
  readonly AI_REVIEW_MODEL: string;
}

const raidPayloadSchema = Schema.Struct({
  raid_id: positiveInt,
  retry_after: Schema.optional(Schema.String),
});

const decodeRaidPayload = Schema.decodeUnknownSync(raidPayloadSchema);

const decodeRaidPayloadOption = Schema.decodeUnknownOption(raidPayloadSchema);

const discordMessageSchema = Schema.Struct({ ...recoveryMessageSchema.fields, channel_id: Schema.optional(recoveryMessageSchema.fields.id) });

const threadSchema = Schema.Struct({ id: Snowflake, name: Schema.String, parent_id: Schema.optional(Schema.NullOr(Schema.String)) });

const activeThreadsSchema = Schema.Struct({ threads: Schema.Array(threadSchema) });

class RaidJobNotDueError extends Error {
  readonly eligibility: Exclude<RaidJobEligibility, "due">;

  constructor(eligibility: Exclude<RaidJobEligibility, "due">) {
    super(`Raid job is ${eligibility}`);
    this.name = "RaidJobNotDueError";
    this.eligibility = eligibility;
  }
}

class RaidScheduleChangedError extends Error {
  constructor() {
    super("Raid schedule changed before retry");
    this.name = "RaidScheduleChangedError";
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function retryAfterDelayMs(payloadJson: string, nowMs: number): number {
  try {
    const parsed = decodeRaidPayloadOption(JSON.parse(payloadJson));

    if (Option.isNone(parsed) || parsed.value.retry_after === undefined) return 0;
    const retryAtMs = Date.parse(parsed.value.retry_after);

    return Number.isFinite(retryAtMs) && retryAtMs > nowMs ? retryAtMs - nowMs : 0;
  } catch {
    return 0;
  }
}

function raidJobWindow(kind: RaidJobKind, startsMs: number, endsMs: number): readonly [opensMs: number, closesMs: number] {
  return Match.value(kind).pipe(
    Match.when("raid_reminder", () => [startsMs - 30 * MINUTE_MS, startsMs] as const),
    Match.when("raid_card", () => [startsMs - 15 * MINUTE_MS, startsMs + 15 * MINUTE_MS] as const),
    Match.when("raid_last_pull", () => [endsMs - 10 * MINUTE_MS, endsMs] as const),
    Match.when("raid_last_pull_officers", () => [endsMs - 10 * MINUTE_MS, endsMs] as const),
    Match.when("raid_thread", () => [endsMs, endsMs + DAY_MS] as const),
    Match.when("raid_log_link", () => [endsMs + 20 * MINUTE_MS, endsMs + DAY_MS] as const),
    Match.when("raid_log_link_late", () => [endsMs + 140 * MINUTE_MS, endsMs + DAY_MS] as const),
    Match.exhaustive,
  );
}

function isRaidJobKindEligible(kind: RaidJobKind, raid: RaidRow, options: RaidJobEligibilityOptions): boolean {
  return Match.value(kind).pipe(
    Match.when("raid_reminder", () => raid.event_id === null),
    Match.when("raid_card", () => raid.event_id === null),
    Match.when("raid_last_pull", () => raid.is_optional === 0),
    Match.when("raid_last_pull_officers", () => raid.is_optional === 0 && options.officersChannelConfigured),
    Match.when("raid_thread", () => true),
    Match.when("raid_log_link", () => true),
    Match.when("raid_log_link_late", () => true),
    Match.exhaustive,
  );
}

export function evaluateRaidJobEligibility(
  kind: RaidJobKind,
  raid: RaidRow | null,
  nowMs: number,
  options: RaidJobEligibilityOptions,
): RaidJobEligibility {
  if (raid === null) return "missing";

  if (raid.status === "cancelled") return "cancelled";

  if (raid.held_until !== null) return "held";

  if (raid.status !== "planned" && raid.status !== "live" && raid.status !== "done") return "ineligible";
  const startsMs = Date.parse(raid.starts_at);
  const endsMs = Date.parse(raid.ends_at);

  if (!Number.isFinite(nowMs) || !Number.isFinite(startsMs) || !Number.isFinite(endsMs) || endsMs <= startsMs) return "ineligible";

  if (!isRaidJobKindEligible(kind, raid, options)) return "ineligible";
  const [opensMs, closesMs] = raidJobWindow(kind, startsMs, endsMs);

  if (nowMs >= closesMs) return "expired";

  if (raid.status === "done" && !POST_RAID_JOB_KINDS.has(kind)) return "ineligible";

  if (nowMs < opensMs) return "early";

  return "due";
}

function enqueueRaidJob(env: RaidJobEnv, raidId: number, kind: RaidJobKind, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const id = `${kind}:${raidId}`;

    const created = yield* jobs.create(SYSTEM_ACTOR, {
      id,
      job_key: id,
      kind,
      payload: JSON.stringify({ raid_id: raidId }),
      now,
    });

    if (created.job.state !== "created") return;

    if (retryAfterDelayMs(created.job.payload, Date.parse(now)) > 0) return;

    const queue = env.JOBS;
    yield* tryD1("raid-jobs.enqueueSend", () => queue.send({ id: created.job.id }));
    yield* jobs.markEnqueued(SYSTEM_ACTOR, { id: created.job.id, now });
  });
}

export function runRaidMaintenance(env: RaidJobEnv, now: string, report: TelemetryService): Effect.Effect<void, D1Failed, JobsStore | RaidJobStore> {
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) {
    return Effect.fail(new D1Failed({ operation: "raid-jobs.runRaidMaintenance", cause: new RangeError("Raid maintenance time must be ISO 8601") }));
  }

  return Effect.gen(function* () {
    const raidJobs = yield* RaidJobStore;
    const rows = yield* raidJobs.listMaintenanceRaids(now);
    const options: RaidJobEligibilityOptions = { officersChannelConfigured: officersChannel(env) !== null };

    for (const raid of rows) {
      for (const kind of RAID_JOB_KINDS) {
        if (evaluateRaidJobEligibility(kind, raid, nowMs, options) === "due") {
          yield* enqueueRaidJob(env, raid.id, kind, now);
        }
      }

      if (raid.status === "done" || raid.held_until !== null) continue;
      const startsMs = Date.parse(raid.starts_at);
      const endsMs = Date.parse(raid.ends_at);

      if (!Number.isFinite(startsMs) || !Number.isFinite(endsMs) || endsMs <= startsMs) continue;

      if (raid.status === "planned" && nowMs >= startsMs && nowMs < endsMs) {
        yield* raidJobs.markRaidLive(raid.id, now);
      } else if (nowMs >= endsMs) {
        yield* raidJobs.markRaidDone(raid.id, now);
      }
    }

    yield* recoverRaidJobs(env, now, report);
  });
}

function recoverRaidJobs(env: RaidJobEnv, now: string, report: TelemetryService): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const queue = env.JOBS;
    const leaseGroups = new Map<number, RaidJobKind[]>();

    for (const kind of RAID_JOB_KINDS) {
      const leaseMs = jobLeaseMs(kind);
      const bucket = leaseGroups.get(leaseMs);

      if (bucket === undefined) leaseGroups.set(leaseMs, [kind]);
      else bucket.push(kind);
    }

    for (const [staleAfterMs, kinds] of leaseGroups) {
      const recoverable = yield* jobs.listRecoverable(SYSTEM_ACTOR, { now, kinds, stale_after_ms: staleAfterMs });

      for (const job of recoverable) {
        if (job.state !== "running" && job.state !== "posting") continue;

        if (job.attempts >= MAX_JOB_ATTEMPTS) {
          yield* recoverEffectVoid(
            "raid_jobs_recovery",
            "fail_expired_limit_job",
            failExpiredLimitJobEffect(SYSTEM_ACTOR, job, now).pipe(
              Effect.tap(failed => failed === null ? Effect.void : Effect.sync(() => { reportJobAttemptLimit(job.kind, "queue", report); })),
            ),
          );

          continue;
        }

        yield* recoverEffectVoid("raid_jobs_recovery", "recover_send", tryD1("raid-jobs.recoverSend", () => queue.send({ id: job.id })));
      }
    }
  });
}

function raidCard(raid: RaidRow): Effect.Effect<DiscordMessagePayload, D1Failed, RaidJobStore> {
  return Effect.gen(function* () {
    const raidJobs = yield* RaidJobStore;
    const signups = yield* raidJobs.listRaidCardSignups(raid.id);
    const bosses = yield* raidJobs.listRaidBossNames(raid.id);

    const start = `Start <t:${Math.floor(Date.parse(raid.starts_at) / 1_000)}:F>`;
    const order = section("Boss order", bosses.length === 0 ? ["To be decided"] : bosses.map((entry, index) => `${index + 1}. ${entry.boss}`));
    const rows = signups.map((entry) => `${postName(entry.display_name, entry.character_name)} · ${signupStateLabel(entry.state)}`);
    const roster = section("Roster", [rows.length === 0 ? "No sign-ups yet." : fitRows(bullets(rows), 4_000 - start.length - order.length - 20)]);

    return {
      embeds: [{ title: `${raid.instance} · raid #${raid.id}`, description: [start, roster, order].join("\n\n") }],
      allowed_mentions: { parse: [] },
    };
  });
}

const discordTime = (ms: number) => `<t:${Math.floor(ms / 1_000)}:t>`;

function messageForJob(job: JobRecord, raid: RaidRow): Effect.Effect<DiscordMessagePayload, D1Failed, RaidJobStore> {
  if (job.kind === "raid_reminder") {
    return Effect.succeed({ content: `Raid in 30 minutes. Be at the instance, repaired and ready, by ${discordTime(Date.parse(raid.starts_at) - 5 * MINUTE_MS)}.`, allowed_mentions: { parse: [] } });
  }

  if (job.kind === "raid_card") return raidCard(raid);

  const lastPull = `Last pull window. No new boss after ${discordTime(Date.parse(raid.ends_at) - 10 * MINUTE_MS)}.`;

  if (job.kind === "raid_last_pull") return Effect.succeed({ content: lastPull, allowed_mentions: { parse: [] } });

  if (job.kind === "raid_last_pull_officers") {
    return Effect.map(Effect.flatMap(RaidJobStore, store => store.listRaidLeadOfficerIds()), ids => ({
      content: [...ids.map((id) => `<@${id}>`), lastPull].join(" "),
      allowed_mentions: { parse: [], users: [...ids] },
    }));
  }

  return failD1("raid-jobs.messageForJob", new Error("This raid job does not post to the raid channel"));
}

function postChannelFor(kind: RaidJobKind, env: RaidJobEnv): string | null {
  return kind === "raid_last_pull_officers" ? officersChannel(env) : env.DISCORD_RAID_CHANNEL_ID;
}

function readEligibility(
  kind: RaidJobKind,
  raidId: number,
  env: RaidJobEnv,
): Effect.Effect<{ readonly raid: RaidRow | null; readonly eligibility: RaidJobEligibility }, D1Failed, RaidJobStore> {
  return Effect.map(
    Effect.flatMap(RaidJobStore, store => store.readRaid(raidId)),
    raid => ({
      raid,
      eligibility: evaluateRaidJobEligibility(kind, raid, Date.now(), { officersChannelConfigured: officersChannel(env) !== null }),
    }),
  );
}

function eligibilityGuardedFetch(
  transport: DiscordFetch,
  kind: RaidJobKind,
  raidId: number,
  env: RaidJobEnv,
  expectedSchedule?: { readonly startsAt: string; readonly endsAt: string },
): DiscordFetch<RaidJobStore> {
  return aroundDiscordFetch(transport, (call, send) => {
    if (call.method !== "POST") return send(call);

    return Effect.flatMap(
      Effect.mapError(
        readEligibility(kind, raidId, env),
        d1Error => d1Error.cause instanceof Error ? d1Error.cause : new Error("Failed to recheck raid eligibility"),
      ),
      current => {
        if (current.eligibility !== "due" || current.raid === null) {
          return Effect.fail(new RaidJobNotDueError(current.eligibility === "due" ? "missing" : current.eligibility));
        }

        if (
          expectedSchedule !== undefined
          && (current.raid.starts_at !== expectedSchedule.startsAt || current.raid.ends_at !== expectedSchedule.endsAt)
        ) {
          return Effect.fail(new RaidScheduleChangedError());
        }

        return send(call);
      },
    );
  });
}

function postRaidMessage(
  env: RaidJobEnv,
  kind: RaidJobKind,
  posting: JobRecord,
  raid: RaidRow,
  transport: DiscordFetch,
): Effect.Effect<string, D1Failed, JobsStore | PostOnceStore | RaidJobStore> {
  return Effect.gen(function* () {
    const channelId = postChannelFor(kind, env);

    if (channelId === null || channelId.length === 0) {
      return yield* failD1("raid-jobs.postChannel", new RaidJobNotDueError("ineligible"));
    }

    const ledger = jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, nowIso);
    const baseTransport = discordMessages(env, transport, discordMessageSchema);

    const guardedTransport: DiscordMessageTransport<RaidJobStore> = {
      ...baseTransport,
      isRefusal: error =>
        error instanceof RaidJobNotDueError
        || error instanceof RaidScheduleChangedError
        || error instanceof DiscordRateLimitError
        || (error instanceof DiscordHttpError && (isDefiniteRefusalStatus(error.status) || error.status === 429)),
      createMessage: (targetChannelId, _payload) => {
        const sendFresh = (rebuildsRemaining: number): Effect.Effect<{ readonly id: string; readonly channel_id?: string | undefined }, Error, RaidJobStore> =>
          Effect.gen(function* () {
            const current = yield* Effect.mapError(
              readEligibility(kind, raid.id, env),
              d1Error => d1Error.cause instanceof Error ? d1Error.cause : new Error("Failed to recheck raid eligibility"),
            );

            if (current.eligibility !== "due" || current.raid === null) {
              return yield* Effect.fail(new RaidJobNotDueError(current.eligibility === "due" ? "missing" : current.eligibility));
            }

            const freshMessage = yield* Effect.mapError(
              messageForJob(posting, current.raid),
              d1Error => d1Error.cause instanceof Error ? d1Error.cause : new Error("Failed to build raid message"),
            );

            const marked = withHiddenMarker(freshMessage, postOnceMarker(posting.job_key));

            const guardedMessages = discordMessages(
              env,
              eligibilityGuardedFetch(transport, kind, raid.id, env, {
                startsAt: current.raid.starts_at,
                endsAt: current.raid.ends_at,
              }),
              discordMessageSchema,
            );

            return yield* guardedMessages.createMessage(targetChannelId, marked).pipe(
              Effect.catch(error =>
                error instanceof RaidScheduleChangedError && rebuildsRemaining > 0
                  ? sendFresh(rebuildsRemaining - 1)
                  : Effect.fail(error),
              ),
            );
          });

        return sendFresh(2);
      },
    };

    return yield* Effect.mapError(postOnce({
      jobId: posting.id,
      jobKey: posting.job_key,
      channelId,
      message: { content: "" },
    }, {
      ledger,
      transport: guardedTransport,
      botUserId: env.DISCORD_APPLICATION_ID,
    }), cause => new D1Failed({ operation: "raid-jobs.postOnce", cause }));
  });
}

function findOrCreateRaidThread(env: RaidJobEnv, raid: RaidRow, transport: DiscordFetch): Effect.Effect<string, D1Failed, RaidJobStore> {
  if (raid.discord_thread !== null) return Effect.succeed(raid.discord_thread);

  return Effect.gen(function* () {
    const marker = `raid-${raid.id}`;

    const active = yield* discordRequest(
      env,
      `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/threads/active`,
      "GET",
      activeThreadsSchema,
      undefined,
      transport,
    ).pipe(discordFailed("raid-jobs.activeThreads"));

    const parents = [env.DISCORD_REVIEW_CHANNEL_ID?.trim(), env.DISCORD_OFFICERS_CHANNEL_ID?.trim()];
    const marked = active.threads.filter((thread) => thread.name.endsWith(` · ${marker}`));
    const recovered = parents.flatMap(parent => parent ? marked.filter(thread => thread.parent_id === parent) : [])[0];

    let threadId = recovered?.id;

    if (threadId === undefined) {
      const current = yield* readEligibility("raid_thread", raid.id, env);

      if (current.raid?.discord_thread !== null && current.raid?.discord_thread !== undefined) {
        return current.raid.discord_thread;
      }

      if (current.eligibility !== "due" || current.raid === null) {
        return yield* failD1("raid-jobs.createRaidThread", new RaidJobNotDueError(current.eligibility === "due" ? "missing" : current.eligibility));
      }

      const guardedTransport = eligibilityGuardedFetch(transport, "raid_thread", raid.id, env);

      threadId = yield* createRaidThread(env, current.raid, marker, guardedTransport).pipe(discordFailed("raid-jobs.createRaidThread"));
    }

    const stored = yield* Effect.flatMap(RaidJobStore, store => store.setRaidDiscordThreadIfMissing(raid.id, threadId));

    if (stored !== null) return stored;
    const after = yield* readEligibility("raid_thread", raid.id, env);

    if (after.eligibility !== "due") {
      return yield* failD1("raid-jobs.setRaidDiscordThread", new RaidJobNotDueError(after.eligibility));
    }

    return threadId;
  });
}

function createRaidThread<R>(env: RaidJobEnv, raid: RaidRow, marker: string, transport: DiscordFetch<R>): Effect.Effect<string, Error, R> {
  const suffix = ` · ${marker}`;

  const open = (channel: string) => discordRequest(env, `/channels/${encodeURIComponent(channel)}/threads`, "POST", threadSchema, {
    name: `${`${raid.instance} loot`.slice(0, 100 - suffix.length)}${suffix}`,
    type: 11,
    auto_archive_duration: 1440,
  }, transport).pipe(Effect.map(thread => thread.id));

  const configured = env.DISCORD_REVIEW_CHANNEL_ID?.trim();
  const officers = env.DISCORD_OFFICERS_CHANNEL_ID?.trim();

  const fallback = Effect.suspend(() => {
    if (!officers) return Effect.fail(new Error("The raid thread and officers channels are missing"));
    console.warn(JSON.stringify({ event: "raid_thread_channel_fallback", raid_id: raid.id, configured_channel_id: configured || null, officers_channel_id: officers }));

    return open(officers);
  });

  if (!configured) return fallback;

  return open(configured).pipe(
    Effect.catch(error => error instanceof DiscordHttpError && error.status === 404 && officers && officers !== configured ? fallback : Effect.fail(error)),
  );
}

function linkLogReport(
  env: RaidJobEnv,
  kind: "raid_log_link" | "raid_log_link_late",
  raid: RaidRow,
  transport: typeof fetch,
): Effect.Effect<string, D1Failed, JobsStore | RaidJobStore | WarcraftLogs> {
  return Effect.gen(function* () {
    const now = nowIso();
    const found = yield* Effect.flatMap(WarcraftLogs, service => service.discoverRaidReport(env, transport, raid, now));

    if (found.status === "linked" || found.status === "already_linked") return `wcl:${found.status}`;

    const current = yield* readEligibility(kind, raid.id, env);

    if (current.eligibility !== "due" || current.raid === null) {
      return yield* failD1("raid-jobs.linkLogReport", new RaidJobNotDueError(current.eligibility === "due" ? "missing" : current.eligibility));
    }

    if (kind === "raid_log_link_late" && found.status === "unfinished") {
      return yield* failD1("raid-jobs.linkLogReport", new Error(`Warcraft Logs did not answer: ${found.reason}`));
    }

    if (found.status === "ambiguous") yield* askOfficersToPick(env, current.raid, found.codes, now);

    return `wcl:${found.status}`;
  }).pipe(Effect.catch(error => error instanceof LeaseLost ? Effect.die(error) : Effect.fail(error)));
}

function completePreservingReceipt(claimed: JobRecord): Effect.Effect<boolean, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const completed = yield* jobs.complete(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.lease, now: nowIso() });

    if (completed === null) return yield* failD1("raid-jobs.complete", new Error("Raid job completion was not stored"));

    return true;
  });
}

function settleNonDue(
  claimed: JobRecord,
  eligibility: Exclude<RaidJobEligibility, "due">,
): Effect.Effect<boolean, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const latest = yield* jobs.get(SYSTEM_ACTOR, { id: claimed.id });

    if (latest?.result_ref !== null && latest?.result_ref !== undefined) {
      return yield* completePreservingReceipt(claimed);
    }

    if (eligibility === "early" || eligibility === "held") {
      yield* jobs.deferToCreated({ id: claimed.id, attempt: claimed.lease, now: nowIso() });

      return true;
    }

    yield* jobs.complete(SYSTEM_ACTOR, {
      id: claimed.id,
      attempt: claimed.lease,
      result_ref: `skipped:${eligibility}`,
      now: nowIso(),
    });

    return true;
  });
}

function handleLastPullFailure(
  env: RaidJobEnv,
  kind: RaidJobKind,
  claimed: JobRecord,
  raidId: number,
  error: D1Failed,
): Effect.Effect<boolean, D1Failed, JobsStore | PostOnceStore | RaidJobStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const cause = error.cause;

    if (cause instanceof DiscordHttpError && isTerminalDiscordStatus(cause.status, cause.code)) {
      return yield* Effect.fail(error);
    }

    if (claimed.attempts >= MAX_JOB_ATTEMPTS) {
      return yield* Effect.fail(error);
    }

    const delaySeconds = cause instanceof DiscordRateLimitError
      ? Math.max(LAST_PULL_RETRY_DELAY_SECONDS, Math.ceil(cause.retryAfterMs / 1_000))
      : LAST_PULL_RETRY_DELAY_SECONDS;

    const nowMs = Date.now();
    const retryAfter = new Date(nowMs + delaySeconds * 1_000).toISOString();
    const hasUncertainAttempt = yield* hasPostOnceAttempt(claimed.job_key);

    if (!hasUncertainAttempt) {
      const current = yield* readEligibility(kind, raidId, env);

      if (current.eligibility !== "due" || current.raid === null) {
        return yield* settleNonDue(claimed, current.eligibility === "due" ? "missing" : current.eligibility);
      }

      if (nowMs + delaySeconds * 1_000 >= Date.parse(current.raid.ends_at)) {
        return yield* settleNonDue(claimed, "expired");
      }
    }

    yield* recoverEffectVoid("raid_jobs_recovery", "retry_claimed_job", jobs.retry(SYSTEM_ACTOR, {
      id: claimed.id,
      attempt: claimed.lease,
      now: new Date(nowMs).toISOString(),
      retry_after: retryAfter,
    }));

    return yield* Effect.fail(error);
  });
}

export function processRaidJob(job: JobRecord, env: RaidJobEnv, transport: DiscordFetch, onClaim?: JobClaimListener): Effect.Effect<boolean, D1Failed, JobsStore | PostOnceStore | RaidJobStore | WarcraftLogs> {
  const kindOption = decodeRaidJobKindOption(job.kind);

  if (Option.isNone(kindOption)) return Effect.succeed(false);

  if (job.state === "done" || job.state === "failed") return Effect.succeed(true);
  const kind = kindOption.value;

  return Effect.gen(function* () {
    const pendingDelayMs = retryAfterDelayMs(job.payload, Date.now());

    if (pendingDelayMs > 0) {
      const delaySeconds = Math.max(1, Math.ceil(pendingDelayMs / 1_000));

      return yield* failD1("raid-jobs.retryAfter", new JobRetryError(delaySeconds, "Raid job waiting for retry delay"));
    }

    const jobs = yield* JobsStore;
    const leaseMs = jobLeaseMs(kind);

    const claimed = isLastPullJobKind(kind)
      ? yield* claimOrRetry(SYSTEM_ACTOR, { id: job.id, now: nowIso(), stale_after_ms: leaseMs }, onClaim)
      : yield* jobs.claim(SYSTEM_ACTOR, { id: job.id, now: nowIso(), stale_after_ms: leaseMs }, onClaim);

    if (claimed === null) return true;

    if (claimed.result_ref !== null) {
      return yield* completePreservingReceipt(claimed);
    }

    const claimedDelayMs = retryAfterDelayMs(claimed.payload, Date.now());

    if (claimedDelayMs > 0) {
      yield* jobs.deferToCreated({ id: claimed.id, attempt: claimed.lease, now: nowIso() });
      const delaySeconds = Math.max(1, Math.ceil(claimedDelayMs / 1_000));

      return yield* failD1("raid-jobs.retryAfter", new JobRetryError(delaySeconds, "Raid job waiting for retry delay"));
    }

    const payload = yield* trySync("raid-jobs.decodePayload", () => decodeRaidPayload(JSON.parse(claimed.payload)));

    const runBody = Effect.gen(function* () {
      let posting: JobRecord | null = null;

      if (POST_MESSAGE_JOB_KINDS.has(kind) && (yield* hasPostOnceAttempt(claimed.job_key))) {
        const channelId = postChannelFor(kind, env);

        if (channelId === null || channelId.length === 0) {
          return yield* failD1("raid-jobs.recoverChannel", new Error("Cannot recover uncertain raid post without a channel"));
        }

        posting = yield* jobs.startPosting(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.lease, now: nowIso() });

        if (posting === null) return yield* failD1("raid-jobs.startPosting", new Error("Raid job posting claim was lost"));

        const recovered = yield* Effect.mapError(
          recoverPostOnce({ jobId: posting.id, jobKey: posting.job_key, channelId }, {
            ledger: jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, nowIso),
            transport: discordMessages(env, transport, discordMessageSchema),
            botUserId: env.DISCORD_APPLICATION_ID,
          }),
          cause => new D1Failed({ operation: "raid-jobs.recoverPostOnce", cause }),
        );

        if (recovered !== null) {
          const completed = yield* jobs.complete(SYSTEM_ACTOR, {
            id: posting.id,
            attempt: posting.lease,
            result_ref: recovered,
            now: nowIso(),
          });

          if (completed === null) return yield* failD1("raid-jobs.complete", new Error("Raid job completion was not stored"));

          return true;
        }
      }

      const initial = yield* readEligibility(kind, payload.raid_id, env);

      if (initial.eligibility !== "due" || initial.raid === null) {
        return yield* settleNonDue(claimed, initial.eligibility === "due" ? "missing" : initial.eligibility);
      }

      let resultRef: string;

      if (kind === "raid_thread") {
        resultRef = yield* findOrCreateRaidThread(env, initial.raid, transport);
      } else if (kind === "raid_log_link" || kind === "raid_log_link_late") {
        resultRef = yield* linkLogReport(env, kind, initial.raid, transport);
      } else {
        if (posting === null) {
          posting = yield* jobs.startPosting(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.lease, now: nowIso() });

          if (posting === null) return yield* failD1("raid-jobs.startPosting", new Error("Raid job posting claim was lost"));
        }

        resultRef = yield* postRaidMessage(env, kind, posting, initial.raid, transport);
      }

      const completed = yield* jobs.complete(SYSTEM_ACTOR, {
        id: claimed.id,
        attempt: claimed.lease,
        result_ref: resultRef,
        now: nowIso(),
      });

      if (completed === null) return yield* failD1("raid-jobs.complete", new Error("Raid job completion was not stored"));

      return true;
    });

    return yield* runBody.pipe(
      Effect.catch(error => {
        if (error.cause instanceof RaidJobNotDueError) {
          return settleNonDue(claimed, error.cause.eligibility);
        }

        if (isLastPullJobKind(kind)) {
          return handleLastPullFailure(env, kind, claimed, payload.raid_id, error);
        }

        return Effect.fail(error);
      }),
    );
  });
}
