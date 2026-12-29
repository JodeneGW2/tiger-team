import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import {
  assertPrepDraftApprovalActive,
  isPrepApprovalAbortError,
  isPrepDraftApprovalActive,
  recoverPrepDraftApprovals,
  type ApprovedPrepContent,
  type PrepDraftApprovalRef,
} from "./prep-draft-approval.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { recoverEffectVoid } from "./background-failures.ts";
import { looseStruct, nonNegativeInt, positiveInt, strictFields } from "@tiger/core/schema";
import { resolveCommandRaidContext, resolveCommandRaids } from "./domain/raid-commands.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { ApprovalStore } from "./stores/approval-store.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { JobsStore, jobPostOnceFence, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import {
  PREPARATION_POST_JOB_KIND,
  withPrep,
  type BossAssignmentLineRow,
  type KnowledgeDocument,
  type PreparationStore,
  type RaidLifecycleState,
  type StoredBossRow,
  type StoredBriefRow,
  type StoredPostJobRow,
} from "./stores/preparation-store.ts";
import { PrepDraftStore } from "./stores/prep-draft-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { logBotEvent } from "./bot-log.ts";
import { postName } from "@tiger/core/game-name";
import { JobRetryError, logJobError } from "./job-retry.ts";
import { failureCode } from "./background-failures.ts";
import { noopTelemetry, type TelemetryService } from "@tiger/core/telemetry";
import {
  DISCORD_POST_MARKER_PREFIX,
  DiscordHttpError,
  isDefiniteRefusalStatus,
  PostOnceError,
  postOnce,
  recoverPostOnce,
  withHiddenMarker,
  type DiscordFetch,
  type DiscordMessage,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
  type PostOnceLedger,
} from "@tiger/core/discord";
import type { PostOnceFailureReason } from "@tiger/core/lifecycle/post-once";
import { commandReply, stringOption, type CommandContext, type CommandInput } from "./command-context.ts";
import { discordMessages, discordMessageSchema, discordRequest, hasPostOnceAttempt, jobLedger, postOnceLedger } from "./discord-rest.ts";
import { isLiveWorkflowStatus, readWorkflowStatus, terminateWorkflowInstance, type WorkflowInstanceHandle } from "./workflow-status.ts";
import { discordFailed } from "./discord-calls.ts";

const SYSTEM_ACTOR = { member_id: "preparation-automation" } as const;

const STALE_DRAFT_MS = 30 * 60_000;

const STANDARD_PREPARATION_JOB_KINDS = ["preparation_assignment", "preparation_ask", "preparation_draft_start"] as const;

const PREPARATION_JOB_KINDS = [...STANDARD_PREPARATION_JOB_KINDS, PREPARATION_POST_JOB_KIND] as const;

const PREPARATION_JOB_KIND_NAMES: ReadonlySet<string> = new Set(PREPARATION_JOB_KINDS);

const POST_LEASE_MS = 2 * 60_000;

const POST_LEASE_SECONDS = POST_LEASE_MS / 1_000;

const SCAN_CONTINUE_DELAY_SECONDS = 30;

const MAX_ASSIGNMENT_LENGTH = 500;

const ASSIGNMENT_REFRESH_BATCH_LIMIT = 10;

const ASSIGNMENT_REFRESH_MAX_ATTEMPTS = 5;

const ASSIGNMENT_REFRESH_BASE_DELAY_MS = 30_000;

const ASSIGNMENT_REFRESH_LEASE_MS = 2 * 60_000;

class PreparationRetryError extends JobRetryError {
  public constructor(failure?: D1Failed) {
    super(30, "Preparation job will retry");
    this.name = "PreparationRetryError";

    if (failure?.cause !== undefined) this.cause = failure.cause;
  }
}

export class PreparationPayloadError extends Error {
  public constructor(cause: unknown) {
    super("Preparation job payload is not valid", { cause });
    this.name = "PreparationPayloadError";
  }
}

export type PreparationJobFailure =
  | { readonly kind: "temporary" }
  | { readonly kind: "permanent"; readonly reason: string; readonly status: number | null; readonly code: number | null };

export function preparationJobFailure(failure: D1Failed): PreparationJobFailure {
  const cause = failure.cause;

  if (cause instanceof PreparationPayloadError) return { kind: "permanent", reason: cause.message, status: null, code: null };

  if (cause instanceof DiscordHttpError && isDefiniteRefusalStatus(cause.status)) {
    return { kind: "permanent", reason: cause.message, status: cause.status, code: cause.code };
  }

  return { kind: "temporary" };
}

type PreparationPostTarget = "brief" | "boss";

class PreparationPostPendingError extends Error {
  public readonly target: PreparationPostTarget;
  public readonly retryAfterSeconds: number;

  public constructor(target: PreparationPostTarget, message: string, retryAfterSeconds = POST_LEASE_SECONDS) {
    super(message);
    this.name = "PreparationPostPendingError";
    this.target = target;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

class PreparationPostUnconfirmedError extends Error {
  public readonly target: PreparationPostTarget;

  public constructor(target: PreparationPostTarget, message: string) {
    super(message);
    this.name = "PreparationPostUnconfirmedError";
    this.target = target;
  }
}

interface R2ObjectLike {
  text(): Promise<string>;
}

interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
}

class SourceReadError extends PreparationRetryError {
  public constructor() {
    super();
    this.name = "SourceReadError";
  }
}

type WorkersAiBinding = import("@tiger/core/text-model").TextModelAi;

export interface PreparationEnv {
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
  readonly FILES: R2BucketLike;
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_PREP_CHANNEL_ID?: string;
  readonly FORM_SECRET: string;
  readonly AI: WorkersAiBinding;
  readonly AI_GATEWAY_NAME: string;
  readonly PUBLIC_SITE_ORIGIN?: string;
  readonly E2E_FAST_WORKFLOW?: string;
  readonly PREP_DRAFT?: {
    createBatch(options: { readonly id: string; readonly params: { readonly id: string; readonly raidId: number; readonly actorId: string; readonly now: string } }[]): Promise<readonly { readonly id: string }[]>;
    get?(id: string): Promise<WorkflowInstanceHandle>;
  };
}

export type PreparationStores = ApprovalStore | BotLogStore | JobsStore | PostOnceStore | PreparationStore | PrepDraftStore | RaidStore;

type PreparationCommandStores = PreparationStores | RaidStore;

type PreparationCommandContext = Pick<CommandContext, "now" | "transport"> & {
  readonly context?: CommandContext["context"];
  readonly env: PreparationEnv;
};

const failPrep = (operation: string, cause: Error): Effect.Effect<never, D1Failed> =>
  Effect.fail(new D1Failed({ operation, cause }));

const withJobs = <A>(
  run: (store: typeof JobsStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, JobsStore> =>
  Effect.flatMap(JobsStore, run);

const ignoreFailure = <A, R>(effect: Effect.Effect<A, D1Failed, R>): Effect.Effect<void, never, R> =>
  recoverEffectVoid("preparation_commands_recovery", "background_write", effect);

type AssignmentJobPayload = typeof assignmentJobPayloadSchema.Type;

const assignmentJobPayloadSchema = Schema.Struct({ raid_id: positiveInt, boss: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)), member_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)) });

const decodeAssignmentJobPayload = Schema.decodeUnknownSync(assignmentJobPayloadSchema, strictFields);

const decodeDraftStartPayload = Schema.decodeUnknownSync(Schema.Struct({ draft_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)) }), strictFields);

function nowIso(): string {
  return new Date().toISOString();
}

const discordThreadSchema = looseStruct({ id: Schema.String.check(Schema.isMinLength(1)) });

const postApprovalSchema = Schema.Struct({
  draft_id: Schema.String.check(Schema.isMinLength(1)),
  revision: positiveInt,
  attempt: nonNegativeInt,
  approved_by: Schema.String.check(Schema.isMinLength(1)),
});

type PostApprovalOwner = typeof postApprovalSchema.Type;

type PostOwner =
  | { readonly kind: "approval"; readonly approval: PostApprovalOwner }
  | { readonly kind: "standalone"; readonly actorId: string }
  | { readonly kind: "unknown" };

const postPayloadBaseFields = {
  raid_id: positiveInt,
  channel_id: Schema.String.check(Schema.isMinLength(1)),
  approval: Schema.optional(postApprovalSchema),
  actor_id: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
};

const preparationPostPayloadSchema = Schema.Union([
  Schema.Struct({
    ...postPayloadBaseFields,
    target: Schema.Literal("brief"),
    doc_links: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    ...postPayloadBaseFields,
    target: Schema.Literal("boss"),
    boss: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    thread_name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  }),
]).pipe(Schema.check(Schema.makeFilter(value => !(value.approval !== undefined && value.actor_id !== undefined))));

const decodePreparationPostPayload = Schema.decodeUnknownOption(preparationPostPayloadSchema, strictFields);

type PreparationPostPayload = typeof preparationPostPayloadSchema.Type;

interface PostClaim {
  readonly id: string;
  readonly attempt: number;
}

type PreparationMessageOutcome =
  | { readonly kind: "ready"; readonly message: DiscordMessage; readonly created: boolean; readonly claim: PostClaim }
  | { readonly kind: "existing" }
  | { readonly kind: "stopped" };

const THREAD_EXISTS_CODE = 160_004;

function postJobKey(raidId: number, boss?: string): string {
  return boss === undefined ? `preparation:post:brief:${raidId}` : `preparation:post:boss:${raidId}:${boss}`;
}

function raidPostJobKeys(raidId: number) {
  return { briefKey: postJobKey(raidId), bossPrefix: postJobKey(raidId, "") } as const;
}

function postOwner(stored: PreparationPostPayload): PostOwner {
  if (stored.approval !== undefined) return { kind: "approval", approval: stored.approval };

  if (stored.actor_id !== undefined) return { kind: "standalone", actorId: stored.actor_id };

  return { kind: "unknown" };
}

function basePostPayload(
  payload: PreparationPostPayload,
  owner: PostOwner = postOwner(payload),
): PreparationPostPayload {
  const base: PreparationPostPayload = payload.target === "brief"
    ? {
        target: "brief",
        raid_id: payload.raid_id,
        channel_id: payload.channel_id,
        doc_links: payload.doc_links,
      }
    : {
        target: "boss",
        raid_id: payload.raid_id,
        boss: payload.boss,
        channel_id: payload.channel_id,
        thread_name: payload.thread_name,
      };

  if (owner.kind === "approval") return { ...base, approval: owner.approval };

  if (owner.kind === "standalone") return { ...base, actor_id: owner.actorId };

  return base;
}

const POST_ONCE_FAILURE_REASONS: Readonly<Record<PostOnceFailureReason, string>> = {
  duplicate: "Duplicate preparation messages found; operator review required",
  stalled: "Channel history pagination did not advance; operator review required",
  unconfirmed: "Preparation post could not be confirmed in channel history; operator review required",
  legacy_unconfirmed: "Preparation post could not be confirmed in channel history; operator review required",
  unreadable: "Could not verify READ_MESSAGE_HISTORY permission on the prep channel; operator review required",
  incomplete: "Preparation post scan reached the attempt limit; operator review required",
};

const DESTINATION_MISMATCH_REASON = "Existing preparation posts belong to a different prep channel; operator review required";

const INVALID_POST_PAYLOAD_REASON = "Preparation post claim payload is invalid; operator review required";

const CANCELLED_RAID_REASON = "Raid is cancelled; preparation post recovery stopped";

const APPROVAL_INACTIVE_REASON = "Prep draft approval is no longer active; preparation post recovery stopped";

const OFFICER_INACTIVE_REASON = "Officer authority is no longer active; preparation post stopped";

const UNKNOWN_OWNER_REASON = "Preparation post owner is unknown; reauthorization is required";

const CHANNEL_CHANGED_UNCONFIRMED_REASON = "Prep channel changed while an earlier post was unconfirmed; operator review required";

function toPostApprovalOwner(ref: PrepDraftApprovalRef): PostApprovalOwner {
  return { draft_id: ref.draftId, revision: ref.revision, attempt: ref.attempt, approved_by: ref.approvedBy };
}

function postApprovalRef(stored: PreparationPostPayload): PrepDraftApprovalRef | null {
  if (stored.approval === undefined) return null;

  return {
    draftId: stored.approval.draft_id,
    raidId: stored.raid_id,
    revision: stored.approval.revision,
    attempt: stored.approval.attempt,
    approvedBy: stored.approval.approved_by,
  };
}

function ownersEqual(left: PostOwner, right: PostOwner): boolean {
  if (left.kind !== right.kind) return false;

  if (left.kind === "approval" && right.kind === "approval") {
    return left.approval.draft_id === right.approval.draft_id
      && left.approval.revision === right.approval.revision
      && left.approval.attempt === right.approval.attempt
      && left.approval.approved_by === right.approval.approved_by;
  }

  if (left.kind === "standalone" && right.kind === "standalone") {
    return left.actorId === right.actorId;
  }

  return true;
}

function isPostStarted(jobKey: string, channelId: string, resultRef: string | null): Effect.Effect<boolean, D1Failed, PostOnceStore> {
  return resultRef !== null ? Effect.succeed(true) : hasPostOnceAttempt(jobKey, channelId);
}

function approvalPostOwner(job: JobRecord): { readonly channelId: string; readonly ref: PrepDraftApprovalRef } | null {
  if (job.state === "done" || job.state === "failed") return null;
  const stored = parsePostPayload(job.payload);
  const ref = stored === null ? null : postApprovalRef(stored);

  return stored === null || ref === null ? null : { channelId: stored.channel_id, ref };
}

function isOwnedApprovalValid(env: PreparationEnv, owned: { readonly channelId: string; readonly ref: PrepDraftApprovalRef }): Effect.Effect<boolean, D1Failed, ApprovalStore | PrepDraftStore | RaidStore> {
  if (owned.channelId !== env.DISCORD_PREP_CHANNEL_ID) return Effect.succeed(false);

  return isPrepDraftApprovalActive(owned.ref, { allowNewerAttempt: true });
}

function isCallerAuthorized(
  raidId: number,
  callerRef: PrepDraftApprovalRef | null,
  actorId: string,
): Effect.Effect<boolean, D1Failed, ApprovalStore | PreparationStore | PrepDraftStore | RaidStore> {
  if (callerRef !== null) {
    return assertPrepDraftApprovalActive(callerRef, undefined).pipe(Effect.as(true));
  }

  return Effect.gen(function* () {
    return (yield* readRaidLifecycle(raidId)) === "active" && (yield* isOfficer(actorId));
  });
}

function stopClaimedPost(
  claim: PostClaim,
  payload: PreparationPostPayload,
  reason: string,
  now: string,
  started: boolean,
): Effect.Effect<void, never, BotLogStore | JobsStore | PreparationStore> {
  if (!started && payload.approval !== undefined) {
    return ignoreFailure(withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt })));
  }

  return ignoreFailure(failStoppedPost(claim, payload, reason, now));
}

function stopStartedPostByRaid(
  claim: PostClaim,
  payload: PreparationPostPayload,
  fallbackReason: string,
  now: string,
): Effect.Effect<string | null, D1Failed, BotLogStore | JobsStore | PreparationStore> {
  return Effect.gen(function* () {
    const raidState = yield* readRaidLifecycle(payload.raid_id);

    if (raidState === "missing") {
      yield* ignoreFailure(withJobs(store => store.complete(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt, now })));

      return null;
    }

    const reason = raidState === "cancelled" ? CANCELLED_RAID_REASON : fallbackReason;
    yield* ignoreFailure(failStoppedPost(claim, payload, reason, now));

    return reason;
  });
}

function settleAbortedApprovalPost(
  claim: PostClaim,
  stored: PreparationPostPayload,
  callerRef: PrepDraftApprovalRef,
  now: string,
  started: boolean,
): Effect.Effect<void, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    if (yield* isPrepDraftApprovalActive(callerRef, { allowNewerAttempt: true })) {
      yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt, now })));

      return;
    }

    if (!started) {
      yield* ignoreFailure(withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt })));

      return;
    }

    yield* stopStartedPostByRaid(claim, stored, APPROVAL_INACTIVE_REASON, now);
  });
}

function settleClaimedApprovalPost(
  env: PreparationEnv,
  working: JobRecord,
  now: string,
): Effect.Effect<void, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    const claim: PostClaim = { id: working.id, attempt: working.lease };
    const stored = parsePostPayload(working.payload);

    if (stored === null) {
      yield* failUnconfirmedPost(claim, "brief", 0, INVALID_POST_PAYLOAD_REASON, now);

      return;
    }

    const existingRef = yield* readExistingResultRef(stored);

    if (existingRef !== null) {
      yield* withJobs(store => store.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, result_ref: existingRef, now }));

      return;
    }

    const owned = approvalPostOwner(working);

    if (owned === null || (yield* isOwnedApprovalValid(env, owned))) {
      yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now })));

      return;
    }

    if (!(yield* isPostStarted(working.job_key, stored.channel_id, working.result_ref))) {
      yield* withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: working.id, attempt: working.lease }));

      return;
    }

    const fallback = stored.channel_id === env.DISCORD_PREP_CHANNEL_ID ? APPROVAL_INACTIVE_REASON : CHANNEL_CHANGED_UNCONFIRMED_REASON;
    yield* stopStartedPostByRaid(claim, stored, fallback, now);
  });
}

function settleApprovalPost(
  env: PreparationEnv,
  job: JobRecord,
  now: string,
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, PreparationStores> {
  const owned = approvalPostOwner(job);

  if (owned === null) return Effect.succeed(false);

  return Effect.gen(function* () {
    if (yield* isOwnedApprovalValid(env, owned)) return true;

    const working = yield* withJobs(store => store.claim(SYSTEM_ACTOR, { id: job.id, now, stale_after_ms: POST_LEASE_MS }, onClaim));

    if (working !== null) yield* settleClaimedApprovalPost(env, working, now);

    return true;
  });
}

type ClaimedNonApprovalResolution =
  | { readonly kind: "settled" }
  | { readonly kind: "standalone"; readonly stored: PreparationPostPayload; readonly actorId: string };

function resolveClaimedNonApprovalPost(
  env: PreparationEnv,
  working: JobRecord,
  now: string,
): Effect.Effect<ClaimedNonApprovalResolution, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    const claim: PostClaim = { id: working.id, attempt: working.lease };
    const stored = parsePostPayload(working.payload);

    if (stored === null) {
      yield* failUnconfirmedPost(claim, "brief", 0, INVALID_POST_PAYLOAD_REASON, now);

      return { kind: "settled" as const };
    }

    const existingRef = yield* readExistingResultRef(stored);

    if (existingRef !== null) {
      yield* withJobs(store => store.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, result_ref: existingRef, now }));

      return { kind: "settled" as const };
    }

    const owner = postOwner(stored);

    if (owner.kind === "approval") {
      yield* settleClaimedApprovalPost(env, working, now);

      return { kind: "settled" as const };
    }

    const raidState = yield* readRaidLifecycle(stored.raid_id);

    if (raidState === "missing") {
      const completion = { id: working.id, attempt: working.lease, now };
      yield* withJobs(store => store.complete(SYSTEM_ACTOR, working.result_ref === null ? completion : { ...completion, result_ref: working.result_ref }));

      return { kind: "settled" as const };
    }

    if (raidState === "cancelled") {
      yield* failStoppedPost(claim, stored, CANCELLED_RAID_REASON, now);

      return { kind: "settled" as const };
    }

    const started = yield* isPostStarted(working.job_key, stored.channel_id, working.result_ref);

    if (!started) {
      yield* withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: working.id, attempt: working.lease }));

      return { kind: "settled" as const };
    }

    if (stored.channel_id !== env.DISCORD_PREP_CHANNEL_ID) {
      yield* failUnconfirmedPost(claim, stored.target, stored.raid_id, CHANNEL_CHANGED_UNCONFIRMED_REASON, now, stored.target === "boss" ? stored.boss : undefined);

      return { kind: "settled" as const };
    }

    if (owner.kind === "unknown") {
      yield* failStoppedPost(claim, stored, UNKNOWN_OWNER_REASON, now);

      return { kind: "settled" as const };
    }

    if (!(yield* isOfficer(owner.actorId))) {
      yield* failStoppedPost(claim, stored, OFFICER_INACTIVE_REASON, now);

      return { kind: "settled" as const };
    }

    return { kind: "standalone" as const, stored, actorId: owner.actorId };
  });
}

function settleBlockedNonApprovalPost(
  env: PreparationEnv,
  job: JobRecord,
  now: string,
): Effect.Effect<boolean, D1Failed, PreparationStores> {
  const stored = parsePostPayload(job.payload);

  if (stored === null) return Effect.succeed(false);
  const owner = postOwner(stored);

  if (owner.kind === "approval") return Effect.succeed(false);

  return Effect.gen(function* () {
    const blocked = (yield* readRaidLifecycle(stored.raid_id)) === "cancelled"
      || owner.kind === "unknown"
      || !(yield* isOfficer(owner.actorId));

    if (!blocked) return false;

    const working = yield* withJobs(store => store.claim(SYSTEM_ACTOR, { id: job.id, now, stale_after_ms: POST_LEASE_MS }));

    if (working === null) return true;

    const resolved = yield* resolveClaimedNonApprovalPost(env, working, now);

    if (resolved.kind === "settled") return true;

    yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now })));

    return false;
  });
}

function guardPostEffect(
  claim: PostClaim,
  payload: PreparationPostPayload,
  callerRef: PrepDraftApprovalRef | null,
  actorId: string,
  now: string,
  started: boolean,
): Effect.Effect<"ok" | "stopped", D1Failed, PreparationStores> {
  if (callerRef !== null) {
    return assertPrepDraftApprovalActive(callerRef, undefined).pipe(
      Effect.as<"ok" | "stopped">("ok"),
      Effect.catch(error => error.cause instanceof Error && isPrepApprovalAbortError(error.cause)
        ? settleAbortedApprovalPost(claim, payload, callerRef, now, started).pipe(Effect.andThen(Effect.fail(error)))
        : Effect.fail(error)),
    );
  }

  return Effect.gen(function* () {
    const raidState = yield* readRaidLifecycle(payload.raid_id);

    if (raidState === "missing") {
      yield* ignoreFailure(withJobs(store => store.complete(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt, now })));

      return "stopped" as const;
    }

    if (raidState === "cancelled") {
      yield* stopClaimedPost(claim, payload, CANCELLED_RAID_REASON, now, started);

      return "stopped" as const;
    }

    if (!(yield* isOfficer(actorId))) {
      yield* stopClaimedPost(claim, payload, OFFICER_INACTIVE_REASON, now, started);

      return "stopped" as const;
    }

    return "ok" as const;
  });
}

function reconcilePostOwner(
  working: JobRecord,
  stored: PreparationPostPayload,
  callerOwner: PostOwner,
  now: string,
): Effect.Effect<PreparationPostPayload | null, D1Failed, PreparationStore> {
  if (callerOwner.kind === "unknown" || ownersEqual(postOwner(stored), callerOwner)) {
    return Effect.succeed(stored);
  }

  const next = basePostPayload(stored, callerOwner);

  return withPrep(store => store.updatePostState(SYSTEM_ACTOR, {
    id: working.id,
    attempt: working.lease,
    fromState: "running",
    toState: "running",
    payload: JSON.stringify(next),
    now,
  })).pipe(Effect.map(updated => updated === null ? null : next));
}

function parseResultRef(ref: string): { readonly channelId: string; readonly messageId: string } | null {
  const separator = ref.indexOf(":");

  if (separator <= 0 || separator === ref.length - 1) return null;

  return { channelId: ref.slice(0, separator), messageId: ref.slice(separator + 1) };
}

function parsePostPayload(raw: string): PreparationPostPayload | null {
  try {
    const parsed = decodePreparationPostPayload(JSON.parse(raw));

    return Option.isSome(parsed) ? parsed.value : null;
  } catch {
    return null;
  }
}

function readStoredBrief(raidId: number): Effect.Effect<StoredBriefRow | null, D1Failed, PreparationStore> {
  return withPrep(store => store.readStoredBrief(raidId));
}

function readStoredBoss(raidId: number, boss: string): Effect.Effect<StoredBossRow | null, D1Failed, PreparationStore> {
  return withPrep(store => store.readStoredBoss(raidId, boss));
}

function readRaidLifecycle(raidId: number): Effect.Effect<RaidLifecycleState, D1Failed, PreparationStore> {
  return withPrep(store => store.readRaidLifecycle(raidId));
}

function rejectDestinationMismatch(
  raidId: number,
  channelId: string,
  target: PreparationPostTarget,
  now: string,
  reason = DESTINATION_MISMATCH_REASON,
): Effect.Effect<never, D1Failed, BotLogStore> {
  return logBotEvent(
    `prep-post-channel-mismatch:${raidId}:${channelId}`,
    `Preparation posts for raid #${raidId} do not match prep channel ${channelId}: ${reason}.`,
    now,
  ).pipe(Effect.andThen(failPrep("preparation.destinationMismatch", new PreparationPostUnconfirmedError(target, reason))));
}

function verifyBossMessageInChannel<R>(
  env: PreparationEnv,
  channelId: string,
  messageId: string,
  transport: DiscordFetch<R>,
): Effect.Effect<boolean, Error, R> {
  return discordRequest(
    env,
    `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
    "GET",
    discordMessageSchema,
    undefined,
    transport,
  ).pipe(
    Effect.map(message => message.id === messageId && message.channel_id === channelId),
    Effect.catch(error => error instanceof DiscordHttpError && isDefiniteRefusalStatus(error.status) ? Effect.succeed(false) : Effect.fail(error)),
  );
}

function verifyBossDestination<R>(
  env: PreparationEnv,
  raidId: number,
  channelId: string,
  messageId: string,
  bossJob: Pick<StoredPostJobRow, "payload"> | undefined,
  verifiedMessageId: string | undefined,
  now: string,
  transport: DiscordFetch<R>,
): Effect.Effect<void, D1Failed, BotLogStore | R> {
  if (bossJob !== undefined) {
    const parsed = parsePostPayload(bossJob.payload);

    if (parsed !== null && parsed.channel_id !== channelId) {
      return rejectDestinationMismatch(raidId, channelId, "boss", now);
    }

    if (verifiedMessageId === messageId) return Effect.void;
  }

  return Effect.gen(function* () {
    const verified = yield* verifyBossMessageInChannel(env, channelId, messageId, transport).pipe(discordFailed("preparation.verifyBossMessage"));

    if (!verified) return yield* rejectDestinationMismatch(raidId, channelId, "boss", now);
  });
}

function inspectStoredPostJob(
  row: Pick<StoredPostJobRow, "job_key" | "state" | "payload" | "result_ref">,
  hasAttempt: boolean,
  raidId: number,
  channelId: string,
  briefKey: string,
  bossPrefix: string,
): { readonly kind: "ok"; readonly verifiedBoss?: { readonly boss: string; readonly messageId: string } } | { readonly kind: "reject"; readonly target: PreparationPostTarget; readonly reason: string } {
  const target: PreparationPostTarget = row.job_key === briefKey ? "brief" : "boss";
  const parsed = parsePostPayload(row.payload);

  if (row.result_ref !== null) {
    const ref = parseResultRef(row.result_ref);

    if (ref === null || ref.channelId !== channelId) {
      return { kind: "reject", target, reason: DESTINATION_MISMATCH_REASON };
    }

    if (parsed !== null && parsed.channel_id !== channelId) {
      return { kind: "reject", target, reason: DESTINATION_MISMATCH_REASON };
    }

    return target === "boss"
      ? { kind: "ok", verifiedBoss: { boss: row.job_key.slice(bossPrefix.length), messageId: ref.messageId } }
      : { kind: "ok" };
  }

  if (parsed === null || parsed.raid_id !== raidId) {
    return { kind: "reject", target, reason: INVALID_POST_PAYLOAD_REASON };
  }

  if ((hasAttempt || row.state === "done") && parsed.channel_id !== channelId) {
    return { kind: "reject", target, reason: DESTINATION_MISMATCH_REASON };
  }

  return { kind: "ok" };
}

function verifyExistingDestinations<R>(
  env: PreparationEnv,
  raidId: number,
  channelId: string,
  brief: StoredBriefRow | null,
  now: string,
  transport: DiscordFetch<R>,
): Effect.Effect<void, D1Failed, BotLogStore | PreparationStore | R> {
  return Effect.gen(function* () {
    if (brief !== null && brief.channel_id !== channelId) {
      return yield* rejectDestinationMismatch(raidId, channelId, "brief", now);
    }

    const { briefKey, bossPrefix } = raidPostJobKeys(raidId);
    const postJobs = yield* withPrep(store => store.listPostJobsForRaid(briefKey, bossPrefix));

    const jobsByKey = new Map<string, StoredPostJobRow>();
    const verifiedBossMessages = new Map<string, string>();

    for (const row of postJobs) {
      jobsByKey.set(row.job_key, row);
      const check = inspectStoredPostJob(row, row.has_attempt === 1, raidId, channelId, briefKey, bossPrefix);

      if (check.kind === "reject") {
        return yield* rejectDestinationMismatch(raidId, channelId, check.target, now, check.reason);
      }

      if (check.verifiedBoss !== undefined) {
        verifiedBossMessages.set(check.verifiedBoss.boss, check.verifiedBoss.messageId);
      }
    }

    const existingBosses = yield* withPrep(store => store.listStoredBosses(raidId));

    for (const bossRow of existingBosses) {
      yield* verifyBossDestination(
        env,
        raidId,
        channelId,
        bossRow.message_id,
        jobsByKey.get(`${bossPrefix}${bossRow.boss}`),
        verifiedBossMessages.get(bossRow.boss),
        now,
        transport,
      );
    }
  });
}

function readExistingResultRef(payload: PreparationPostPayload): Effect.Effect<string | null, D1Failed, PreparationStore> {
  if (payload.target === "brief") {
    return Effect.map(readStoredBrief(payload.raid_id), brief => brief === null ? null : `${brief.channel_id}:${brief.message_id}`);
  }

  return Effect.map(readStoredBoss(payload.raid_id, payload.boss), boss => boss === null ? null : `${payload.channel_id}:${boss.message_id}`);
}

function failUnconfirmedPost(
  claim: PostClaim,
  target: PreparationPostTarget,
  raidId: number,
  reason: string,
  now: string,
  boss?: string,
  eventKey = `prep-post-unconfirmed:${claim.id}`,
): Effect.Effect<void, D1Failed, BotLogStore | JobsStore> {
  return Effect.gen(function* () {
    const failed = yield* withJobs(store => store.fail(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt, now, error: reason }));

    if (failed === null) return;

    const label = raidId > 0
      ? `Preparation ${target === "brief" ? "brief" : `boss post (${(boss ?? "unknown").slice(0, 60)})`} for raid #${raidId}`
      : "Preparation post";

    yield* logBotEvent(eventKey, `${label} needs review: ${reason}.`, now);
  });
}

function failStoppedPost(
  claim: PostClaim,
  payload: PreparationPostPayload,
  reason: string,
  now: string,
): Effect.Effect<void, D1Failed, BotLogStore | JobsStore> {
  return failUnconfirmedPost(
    claim,
    payload.target,
    payload.raid_id,
    reason,
    now,
    payload.target === "boss" ? payload.boss : undefined,
    `prep-post-stopped:${claim.id}:${claim.attempt}`,
  );
}

function enqueuePostJobBestEffort(env: PreparationEnv, jobId: string, now: string): Effect.Effect<void, never, JobsStore> {
  return ignoreFailure(
    tryD1("preparation.enqueuePostJob", () => env.JOBS.send({ id: jobId })).pipe(
      Effect.andThen(withJobs(store => store.markEnqueued(SYSTEM_ACTOR, { id: jobId, now }))),
    ),
  );
}

function preparationPostTransport<R>(
  env: PreparationEnv,
  transport: DiscordFetch<R>,
  onCreated?: () => void,
): DiscordMessageTransport<R> {
  const base = discordMessages(env, transport);

  return {
    listMessages: base.listMessages,
    createMessage: (channelId, payload) => Effect.tap(base.createMessage(channelId, payload), () => Effect.sync(() => { onCreated?.(); })),
    isRefusal: error => (error instanceof DiscordHttpError && error.status === 429) || isPrepApprovalAbortError(error),
    verifyHistoryReadable: base.verifyHistoryReadable,
  };
}

function readyPostOutcome(
  operation: string,
  claim: PostClaim,
  payload: PreparationPostPayload,
  resultRef: string,
  created: boolean,
  now: string,
): Effect.Effect<PreparationMessageOutcome, D1Failed, BotLogStore | JobsStore> {
  const parsed = parseResultRef(resultRef);

  if (parsed !== null && parsed.channelId === payload.channel_id) {
    return Effect.succeed({ kind: "ready", message: { id: parsed.messageId, channel_id: parsed.channelId }, created, claim });
  }

  const reason = "Stored preparation post reference does not match the claimed channel; operator review required";
  const boss = payload.target === "boss" ? payload.boss : undefined;

  return failUnconfirmedPost(claim, payload.target, payload.raid_id, reason, now, boss).pipe(
    Effect.andThen(failPrep(operation, new PreparationPostUnconfirmedError(payload.target, reason))),
  );
}

interface PreparationLedger {
  readonly ledger: PostOnceLedger<Error, PreparationStores>;
  readonly stoppedByGuard: () => boolean;
}

function preparationPostLedger(
  claim: PostClaim,
  payload: PreparationPostPayload,
  callerRef: PrepDraftApprovalRef | null,
  actorId: string,
  now: string,
  fenceErrorMessage: string,
): PreparationLedger {
  let guarded = false;
  let stopped = false;

  const ledger = postOnceLedger({
    now: () => now,
    readResultRef: id => Effect.map(withJobs(store => store.get(SYSTEM_ACTOR, { id })), row => row?.result_ref ?? null),
    setResultRef: (id, result_ref) => Effect.flatMap(
      withJobs(store => store.setPostingResult(SYSTEM_ACTOR, { id, attempt: claim.attempt, result_ref, now })),
      saved => {
        if (saved === null) return failPrep("preparation.setResultRef", new Error(fenceErrorMessage));
        guarded = true;

        return Effect.void;
      },
    ),
    fence: jobPostOnceFence(claim.id, claim.attempt, fenceErrorMessage),
    beforeWrite: () => {
      if (guarded) return Effect.void;

      return Effect.flatMap(guardPostEffect(claim, payload, callerRef, actorId, now, false), outcome => {
        if (outcome === "stopped") {
          stopped = true;

          return failPrep("preparation.beforeWrite", new Error("Preparation post stopped by authority guard"));
        }

        guarded = true;

        return Effect.void;
      });
    },
  });

  return {
    ledger,
    stoppedByGuard: () => stopped,
  };
}

function resolveStartedPost<R>(
  env: PreparationEnv,
  working: JobRecord,
  stored: PreparationPostPayload,
  now: string,
  transport: DiscordFetch<R>,
  enqueueOnContinue: boolean,
  callerRef: PrepDraftApprovalRef | null,
  actorId: string,
): Effect.Effect<PreparationMessageOutcome, D1Failed, PreparationStores | R> {
  return Effect.gen(function* () {
    const claim: PostClaim = { id: working.id, attempt: working.lease };
    const boss = stored.target === "boss" ? stored.boss : undefined;

    if (stored.channel_id !== env.DISCORD_PREP_CHANNEL_ID) {
      yield* failUnconfirmedPost(claim, stored.target, stored.raid_id, CHANNEL_CHANGED_UNCONFIRMED_REASON, now, boss);

      return yield* failPrep("preparation.resolveStartedPost", new PreparationPostUnconfirmedError(stored.target, CHANNEL_CHANGED_UNCONFIRMED_REASON));
    }

    if (working.result_ref !== null) {
      return yield* readyPostOutcome("preparation.resolveStartedPost", claim, stored, working.result_ref, false, now);
    }

    const posting = yield* withJobs(store => store.startPosting(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now }));

    if (posting === null) {
      return yield* failPrep("preparation.resolveStartedPost", new PreparationPostPendingError(stored.target, "Lost the preparation post claim while recovering an earlier message."));
    }

    const fenceErrorMessage = "Lost the preparation post claim while recovering an earlier message.";
    const prepLedger = preparationPostLedger(claim, stored, callerRef, actorId, now, fenceErrorMessage);

    const recovered = yield* Effect.mapError(recoverPostOnce(
      { jobId: working.id, jobKey: working.job_key, channelId: stored.channel_id },
      { ledger: prepLedger.ledger, transport: preparationPostTransport(env, transport), botUserId: env.DISCORD_APPLICATION_ID },
    ), cause => new D1Failed({ operation: "preparation.recoverPostOnce", cause })).pipe(
      Effect.map(ref => ({ kind: "ok" as const, ref })),
      Effect.catch(d1Error => Effect.gen(function* () {
        const error = d1Error.cause;

        if (prepLedger.stoppedByGuard()) {
          return { kind: "stopped" as const };
        }

        if (error instanceof PostOnceError) {
          if (error.reason === "incomplete") {
            if (working.attempts >= MAX_JOB_ATTEMPTS) {
              yield* failUnconfirmedPost(claim, stored.target, stored.raid_id, POST_ONCE_FAILURE_REASONS.incomplete, now, boss);

              return yield* failPrep("preparation.pauseScan", new PreparationPostUnconfirmedError(stored.target, POST_ONCE_FAILURE_REASONS.incomplete));
            }

            const retried = yield* withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now }));

            if (retried === null) {
              return yield* failPrep("preparation.pauseScan", new PreparationPostPendingError(stored.target, "Lost the preparation post claim while advancing channel scan."));
            }

            if (enqueueOnContinue) yield* enqueuePostJobBestEffort(env, working.id, now);

            return yield* failPrep("preparation.pauseScan", new PreparationPostPendingError(stored.target, "Recovery is still scanning the prep channel for an earlier post.", SCAN_CONTINUE_DELAY_SECONDS));
          }

          const reason = POST_ONCE_FAILURE_REASONS[error.reason];
          yield* failUnconfirmedPost(claim, stored.target, stored.raid_id, reason, now, boss);

          return yield* failPrep("preparation.resolveStartedPost", new PreparationPostUnconfirmedError(stored.target, reason));
        }

        if (error instanceof Error && error.message === fenceErrorMessage) {
          return yield* failPrep("preparation.resolveStartedPost", new PreparationPostPendingError(stored.target, fenceErrorMessage));
        }

        return yield* Effect.fail(d1Error);
      })),
    );

    if (recovered.kind === "stopped") return { kind: "stopped" as const };

    if (recovered.ref === null) {
      yield* ignoreFailure(withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: working.id, attempt: working.lease })));

      return { kind: "stopped" as const };
    }

    return yield* readyPostOutcome("preparation.resolveStartedPost", claim, stored, recovered.ref, false, now);
  });
}

function createPreparationMessage<R>(
  env: PreparationEnv,
  initialPayload: PreparationPostPayload,
  discordPayload: DiscordMessagePayload,
  actorId: string,
  now: string,
  transport: DiscordFetch<R>,
): Effect.Effect<PreparationMessageOutcome, D1Failed, PreparationStores | R> {
  return Effect.gen(function* () {
    const callerRef = postApprovalRef(initialPayload);

    if (!(yield* isCallerAuthorized(initialPayload.raid_id, callerRef, actorId))) {
      return { kind: "stopped" as const };
    }

    const key = postJobKey(initialPayload.raid_id, initialPayload.target === "boss" ? initialPayload.boss : undefined);
    const claimed = yield* withPrep(store => store.claimPost(SYSTEM_ACTOR, { key, payload: JSON.stringify(initialPayload), now, leaseMs: POST_LEASE_MS, allowFailed: true }));

    if (!claimed.claimed) {
      if (claimed.job.state === "done") return { kind: "existing" as const };

      return yield* failPrep("preparation.createMessage", new PreparationPostPendingError(initialPayload.target, "A preparation post is already in progress."));
    }

    const working = claimed.job;
    const claim: PostClaim = { id: working.id, attempt: working.lease };
    const initialBoss = initialPayload.target === "boss" ? initialPayload.boss : undefined;
    const stored = parsePostPayload(working.payload);

    if (stored === null || stored.target !== initialPayload.target || stored.raid_id !== initialPayload.raid_id) {
      yield* failUnconfirmedPost(claim, initialPayload.target, initialPayload.raid_id, INVALID_POST_PAYLOAD_REASON, now, initialBoss);

      return yield* failPrep("preparation.createMessage", new PreparationPostUnconfirmedError(initialPayload.target, INVALID_POST_PAYLOAD_REASON));
    }

    const existingRef = yield* readExistingResultRef(stored);

    if (existingRef !== null) {
      yield* withJobs(store => store.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, result_ref: existingRef, now }));

      return { kind: "existing" as const };
    }

    const started = yield* isPostStarted(working.job_key, stored.channel_id, working.result_ref);
    const storedOwner = postOwner(stored);
    const storedRef = postApprovalRef(stored);

    if (callerRef === null && storedRef !== null) {
      if (yield* isPrepDraftApprovalActive(storedRef, { allowNewerAttempt: true })) {
        yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now })));

        return yield* failPrep("preparation.createMessage", new PreparationPostPendingError(initialPayload.target, "A draft approval owns this preparation post."));
      }

      if (started) {
        const reason = yield* stopStartedPostByRaid(claim, stored, APPROVAL_INACTIVE_REASON, now);

        if (reason === null || reason === CANCELLED_RAID_REASON) return { kind: "stopped" as const };

        return yield* failPrep("preparation.createMessage", new PreparationPostUnconfirmedError(initialPayload.target, reason));
      }
    }

    if (callerRef === null && storedOwner.kind === "unknown" && started) {
      const reason = yield* stopStartedPostByRaid(claim, stored, UNKNOWN_OWNER_REASON, now);

      if (reason === null || reason === CANCELLED_RAID_REASON) return { kind: "stopped" as const };

      return yield* failPrep("preparation.createMessage", new PreparationPostUnconfirmedError(initialPayload.target, reason));
    }

    if ((yield* guardPostEffect(claim, stored, callerRef, actorId, now, started)) === "stopped") {
      return { kind: "stopped" as const };
    }

    if (started) {
      const activeStored = yield* reconcilePostOwner(working, stored, postOwner(initialPayload), now);

      if (activeStored === null) {
        return yield* failPrep("preparation.createMessage", new PreparationPostPendingError(initialPayload.target, "Lost the preparation post claim while updating approval ownership."));
      }

      return yield* resolveStartedPost(env, working, activeStored, now, transport, callerRef === null, callerRef, actorId).pipe(
        Effect.catch(d1Error => Effect.gen(function* () {
          const error = d1Error.cause;

          if (error instanceof PreparationPostPendingError || error instanceof PreparationPostUnconfirmedError) return yield* Effect.fail(d1Error);

          if (callerRef !== null && error instanceof Error && isPrepApprovalAbortError(error)) {
            yield* settleAbortedApprovalPost(claim, activeStored, callerRef, now, true);

            return yield* Effect.fail(d1Error);
          }

          if (working.attempts >= MAX_JOB_ATTEMPTS) {
            yield* ignoreFailure(failUnconfirmedPost(claim, activeStored.target, activeStored.raid_id, "Preparation post recovery failed; operator review required", now, initialBoss));
          } else {
            yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now })));
          }

          return yield* Effect.fail(d1Error);
        })),
      );
    }

    const posting = yield* withPrep(store => store.updatePostState(SYSTEM_ACTOR, {
      id: working.id,
      attempt: working.lease,
      fromState: "running",
      toState: "posting",
      payload: JSON.stringify(initialPayload),
      now,
    }));

    if (posting === null) {
      return yield* failPrep("preparation.postMessage", new PreparationPostPendingError(initialPayload.target, "Lost the preparation post claim before sending."));
    }

    const fenceErrorMessage = "Lost the preparation post claim before saving.";
    const prepLedger = preparationPostLedger(claim, initialPayload, callerRef, actorId, now, fenceErrorMessage);
    let created = false;
    const prepTransport = preparationPostTransport(env, transport, () => { created = true; });

    const posted = yield* Effect.mapError(postOnce(
      { jobId: working.id, jobKey: working.job_key, channelId: initialPayload.channel_id, message: discordPayload },
      { ledger: prepLedger.ledger, transport: prepTransport, botUserId: env.DISCORD_APPLICATION_ID },
    ), cause => new D1Failed({ operation: "preparation.postOnce", cause })).pipe(
      Effect.map(ref => ({ kind: "ok" as const, ref })),
      Effect.catch(d1Error => Effect.gen(function* () {
        const error = d1Error.cause;

        if (prepLedger.stoppedByGuard()) {
          return { kind: "stopped" as const };
        }

        if (error instanceof PostOnceError) {
          const reason = POST_ONCE_FAILURE_REASONS[error.reason];
          yield* failUnconfirmedPost(claim, initialPayload.target, initialPayload.raid_id, reason, now, initialBoss);

          return yield* failPrep("preparation.postMessage", new PreparationPostUnconfirmedError(initialPayload.target, reason));
        }

        if (error instanceof Error && error.message === fenceErrorMessage) {
          return yield* failPrep("preparation.postMessage", new PreparationPostPendingError(initialPayload.target, fenceErrorMessage));
        }

        if (callerRef !== null && error instanceof Error && isPrepApprovalAbortError(error)) {
          const stillStarted = yield* isPostStarted(working.job_key, initialPayload.channel_id, null);
          yield* settleAbortedApprovalPost(claim, initialPayload, callerRef, now, stillStarted);

          return yield* Effect.fail(d1Error);
        }

        yield* ignoreFailure(withPrep(store => store.discardPost(SYSTEM_ACTOR, { id: working.id, attempt: working.lease })));

        return yield* Effect.fail(d1Error);
      })),
    );

    if (posted.kind === "stopped") return { kind: "stopped" as const };

    return yield* readyPostOutcome("preparation.postMessage", claim, initialPayload, posted.ref, created, now);
  });
}

function createPreparationThread<R>(
  env: PreparationEnv,
  channelId: string,
  messageId: string,
  name: string,
  transport: DiscordFetch<R>,
): Effect.Effect<{ readonly id: string }, Error, R> {
  const path = `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`;

  return discordRequest(env, path, "POST", discordThreadSchema, { name: name.slice(0, 100), auto_archive_duration: 10_080 }, transport).pipe(
    Effect.catch(error => error instanceof DiscordHttpError && error.code === THREAD_EXISTS_CODE ? Effect.succeed({ id: messageId }) : Effect.fail(error)),
  );
}

function describeRaid(raid: { readonly id: number; readonly instance: string; readonly starts_at: string; readonly title?: string }): string {
  const title = raid.title === undefined || raid.title === "" || raid.title === raid.instance ? raid.instance : `${raid.title} · ${raid.instance}`;

  return `${title} · <t:${Math.floor(Date.parse(raid.starts_at) / 1_000)}:F>`;
}

function isOfficer(actorId: string): Effect.Effect<boolean, D1Failed, PreparationStore> {
  return withPrep(store => store.isOfficer(actorId));
}

async function readSource(env: PreparationEnv, doc: KnowledgeDocument): Promise<string | null> {
  try {
    const object = await env.FILES.get(doc.body_r2_key);

    if (object === null) return null;
    const body = (await object.text()).trim();

    return body.length === 0 ? null : body.slice(0, 2_400);
  } catch {
    throw new SourceReadError();
  }
}

function sourceLinks(docs: readonly KnowledgeDocument[]): readonly string[] {
  const links: string[] = [];

  for (const doc of docs) {
    if (/^https?:\/\//u.test(doc.source)) links.push(doc.source);
  }

  return links;
}

export function regenerateBrief<R = never>(
  env: PreparationEnv,
  actorId: string,
  raid: { readonly id: number; readonly instance: string; readonly title: string; readonly starts_at: string },
  now: string,
  transport: DiscordFetch<R>,
  approved?: ApprovedPrepContent,
): Effect.Effect<string | null, D1Failed, PreparationStores | R> {
  const channelId = env.DISCORD_PREP_CHANNEL_ID;

  if (channelId === undefined) return Effect.succeed(null);

  return Effect.gen(function* () {
    if (!(yield* isOfficer(actorId))) return null;
    const callerRef = approved?.approval ?? null;
    const canContinue = () => isCallerAuthorized(raid.id, callerRef, actorId);

    if (!(yield* canContinue())) return null;
    const docs = (yield* withPrep(store => store.listKnowledgeDocuments({ member_id: actorId }))).filter(doc => doc.audience !== "officers");
    const sources: { readonly doc: KnowledgeDocument; readonly body: string }[] = [];

    for (const doc of docs) {
      const body = yield* tryD1("preparation.readSource", () => readSource(env, doc));

      if (body !== null) sources.push({ doc, body });
    }

    if (sources.length === 0 && approved === undefined) return null;
    const sourceBlock = sources.map(item => `### ${item.doc.title}\n${item.body}`).join("\n\n");

    const briefPayload: DiscordMessagePayload = {
      embeds: [{ description: (approved === undefined ? `TIGER TEAM · PREP\n${describeRaid(raid)}\n\nPlan and preparation\n${sourceBlock}\n\nSources: ${sources.map(item => item.doc.title).join(", ")}` : `TIGER TEAM · PREP\n${describeRaid(raid)}\n\nDraft by assistant · approved by the Raid Lead or GM\n${approved.body}`).slice(0, 4_096) }],
      allowed_mentions: { parse: [] },
    };

    const briefMarker = `${DISCORD_POST_MARKER_PREFIX}${postJobKey(raid.id)}`;
    const docLinks = sourceLinks(sources.map(item => item.doc));

    const callerOwner: PostOwner = approved === undefined
      ? { kind: "standalone", actorId }
      : approved.approval === undefined
        ? { kind: "unknown" }
        : { kind: "approval", approval: toPostApprovalOwner(approved.approval) };

    let brief = yield* readStoredBrief(raid.id);
    let briefCreated = false;

    yield* verifyExistingDestinations(env, raid.id, channelId, brief, now, transport);

    if (brief === null) {
      const briefInitial = basePostPayload({ target: "brief", raid_id: raid.id, channel_id: channelId, doc_links: [...docLinks] }, callerOwner);

      const outcome = yield* createPreparationMessage(
        env,
        briefInitial,
        briefPayload,
        actorId,
        now,
        transport,
      );

      if (outcome.kind === "stopped") return null;

      if (outcome.kind === "ready") {
        if ((yield* guardPostEffect(outcome.claim, briefInitial, callerRef, actorId, now, true)) === "stopped") {
          return null;
        }

        const briefUrl = `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${channelId}/${outcome.message.id}`;

        const committed = yield* withPrep(store => store.commitBriefPost(SYSTEM_ACTOR, {
          jobId: outcome.claim.id,
          attempt: outcome.claim.attempt,
          raidId: raid.id,
          channelId,
          messageId: outcome.message.id,
          briefUrl,
          docLinksJson: JSON.stringify(docLinks),
          now,
        }));

        briefCreated = committed && outcome.created;
        brief = yield* readStoredBrief(raid.id);

        if (!committed && brief === null) return yield* failPrep("preparation.commitBriefPost", new PreparationPostPendingError("brief", "Lost the preparation brief claim before saving."));
      } else {
        brief = yield* readStoredBrief(raid.id);
      }

      if (brief === null) return yield* failPrep("preparation.readStoredBrief", new PreparationPostUnconfirmedError("brief", "The preparation brief record is missing after its post completed."));
    }

    if (approved !== undefined && !briefCreated) {
      if (brief.channel_id !== channelId) {
        return yield* rejectDestinationMismatch(raid.id, channelId, "brief", now);
      }

      if (!(yield* canContinue())) return null;
      const targetBrief = brief;
      yield* discordRequest(env, `/channels/${encodeURIComponent(targetBrief.channel_id)}/messages/${encodeURIComponent(targetBrief.message_id)}`, "PATCH", discordMessageSchema, withHiddenMarker(briefPayload, briefMarker), transport).pipe(discordFailed("preparation.patchBrief"));
    }

    const bosses = yield* Effect.flatMap(PrepDraftStore, store => store.listRaidBosses(raid.id));

    for (const bossName of bosses) {
      const approvedBossPlan = approved?.bossPlans[bossName];
      let saved = yield* readStoredBoss(raid.id, bossName);
      const savedBefore = saved !== null;
      let bossCreated = false;

      if (saved === null) {
        const threadName = `Prep · ${bossName} · ${raid.title || raid.instance}`.slice(0, 100);
        const bossPayload: DiscordMessagePayload = { content: approvedBossPlan ?? `PREP · ${bossName}\nAssignments\nNo assignments yet.`, allowed_mentions: { parse: [] } };
        const bossInitial = basePostPayload({ target: "boss", raid_id: raid.id, boss: bossName, channel_id: channelId, thread_name: threadName }, callerOwner);

        const outcome = yield* createPreparationMessage(
          env,
          bossInitial,
          bossPayload,
          actorId,
          now,
          transport,
        );

        if (outcome.kind === "stopped") return null;

        if (outcome.kind === "ready") {
          if ((yield* guardPostEffect(outcome.claim, bossInitial, callerRef, actorId, now, true)) === "stopped") {
            return null;
          }

          const thread = yield* createPreparationThread(env, channelId, outcome.message.id, threadName, transport).pipe(
            discordFailed("preparation.createThread"),
            Effect.catch(error => Effect.gen(function* () {
              if (callerRef !== null && error.cause instanceof Error && isPrepApprovalAbortError(error.cause)) {
                yield* settleAbortedApprovalPost(outcome.claim, bossInitial, callerRef, now, true);
              } else {
                yield* ignoreFailure(withJobs(store => store.retry(SYSTEM_ACTOR, { id: outcome.claim.id, attempt: outcome.claim.attempt, now })));
              }

              return yield* Effect.fail(error);
            })),
          );

          const committed = yield* withPrep(store => store.commitBossPost(SYSTEM_ACTOR, {
            jobId: outcome.claim.id,
            attempt: outcome.claim.attempt,
            raidId: raid.id,
            boss: bossName,
            channelId,
            threadId: thread.id,
            messageId: outcome.message.id,
            now,
          }));

          bossCreated = committed && outcome.created;
          saved = yield* readStoredBoss(raid.id, bossName);

          if (!committed && saved === null) return yield* failPrep("preparation.commitBossPost", new PreparationPostPendingError("boss", "Lost the boss post claim before saving the thread."));
        } else {
          saved = yield* readStoredBoss(raid.id, bossName);
        }

        if (saved === null) return yield* failPrep("preparation.readStoredBoss", new PreparationPostUnconfirmedError("boss", "The boss thread record is missing after its post completed."));
      }

      if (approvedBossPlan !== undefined && !bossCreated) {
        if (!savedBefore) {
          const { briefKey, bossPrefix } = raidPostJobKeys(raid.id);
          const postJobs = yield* withPrep(store => store.listPostJobsForRaid(briefKey, bossPrefix));
          const bossJob = postJobs.find(row => row.job_key === `${bossPrefix}${bossName}`);
          const check = bossJob === undefined ? undefined : inspectStoredPostJob(bossJob, false, raid.id, channelId, briefKey, bossPrefix);

          if (check?.kind === "reject") {
            return yield* rejectDestinationMismatch(raid.id, channelId, check.target, now, check.reason);
          }

          yield* verifyBossDestination(env, raid.id, channelId, saved.message_id, bossJob, check?.verifiedBoss?.messageId, now, transport);
        }

        if (!(yield* canContinue())) return null;
        const targetBoss = saved;
        yield* discordRequest(env, `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(targetBoss.message_id)}`, "PATCH", discordMessageSchema, { content: approvedBossPlan, allowed_mentions: { parse: [] } }, transport).pipe(discordFailed("preparation.patchBoss"));
      }
    }

    return brief.brief_url;
  });
}

export function showPrep(env: PreparationEnv, input: CommandInput, now: string, transport: DiscordFetch): Effect.Effect<Response, D1Failed, PreparationCommandStores> {
  return Effect.gen(function* () {
    if (!(yield* withPrep(store => store.canPrepare({ member_id: input.actorId })))) return commandReply("Prep is only for active raid members.");
    const raids = yield* resolveCommandRaids(stringOption(input, "raid"), now, GUILD_TIME_ZONE, input.actorId);

    if (raids.length === 0) return commandReply("No raid matches that.");
    const output: string[] = [];

    for (const raid of raids) {
      let brief = yield* withPrep(store => store.getBrief({ member_id: input.actorId }, raid.id));
      let notice: string | null = null;

      if (yield* isOfficer(input.actorId)) {
        const url = yield* regenerateBrief(env, input.actorId, raid, now, transport).pipe(
          Effect.catch(error => {
            if (error.cause instanceof PreparationPostPendingError) {
              notice = error.cause.target === "boss"
                ? "A boss plan post is already in progress. Check again in a minute."
                : "A plan post is already in progress for this raid. Check again in a minute.";

              return Effect.succeed(null);
            }

            if (error.cause instanceof PreparationPostUnconfirmedError) {
              notice = error.cause.target === "boss"
                ? "A boss plan post could not be confirmed in the prep channel. Check the channel before trying again."
                : "A previous plan post could not be confirmed in the prep channel. Check the channel before trying again.";

              return Effect.succeed(null);
            }

            return Effect.fail(error);
          }),
        );

        if (brief === null && url !== null) brief = yield* withPrep(store => store.getBrief({ member_id: input.actorId }, raid.id));
      }

      if (brief === null) {
        const status = notice ?? (env.DISCORD_PREP_CHANNEL_ID ? "No plan posted yet for this raid." : "The prep channel isn't set up. Ask the Guild Master to set DISCORD_PREP_CHANNEL_ID.");
        output.push(`${describeRaid(raid)}\n${status}`);
      } else {
        const sourcesLine = brief.doc_links.length === 0 ? "" : `\nSources: ${brief.doc_links.join(", ")}`;
        const noticeLine = notice === null ? "" : `\n${notice}`;
        output.push(`${describeRaid(raid)}\nBrief: ${brief.brief_url}${sourcesLine}${noticeLine}`);
      }
    }

    return commandReply(output.join("\n\n"));
  });
}

function showBoss(env: PreparationEnv, input: CommandInput, now: string): Effect.Effect<Response, D1Failed, PreparationStore> {
  return Effect.gen(function* () {
    if (!(yield* withPrep(store => store.canPrepare({ member_id: input.actorId })))) return commandReply("Prep is only for active raid members.");
    const boss = stringOption(input, "boss");

    if (boss === undefined || boss.trim() === "") return commandReply("Enter a boss name.");
    const trimmedBoss = boss.trim();
    const own = yield* withPrep(store => store.findOwnBoss({ member_id: input.actorId }, trimmedBoss, now, input.actorId));

    if (own === null) return commandReply("No plan posted yet for this boss.");
    const details = yield* withPrep(store => store.getBoss({ member_id: input.actorId }, own.raid_id, own.boss, input.actorId));

    if (details === null || details.thread_id === null) return commandReply("No plan posted yet for this boss.");
    const assignment = details.role_text === null ? "You don't have an assignment yet." : `Your assignment: ${details.role_text}`;

    return commandReply(`Boss: ${details.boss}\nThread: https://discord.com/channels/${env.DISCORD_GUILD_ID}/${details.thread_id}\n${assignment}`);
  });
}

function createAssignmentJob(env: PreparationEnv, raidId: number, boss: string, memberId: string, now: string, jobId: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const created = yield* withJobs(store => store.create(SYSTEM_ACTOR, { id: jobId, job_key: `preparation:assignment:${jobId}`, kind: "preparation_assignment", payload: JSON.stringify({ raid_id: raidId, boss, member_id: memberId } satisfies AssignmentJobPayload), now }));
    yield* enqueuePostJobBestEffort(env, created.job.id, now);
  });
}

async function digestOpaque(value: string): Promise<string> {
  return (await sha256Hex(value)).slice(0, 16);
}

export function assignCommand(env: PreparationEnv, input: CommandInput, now: string): Effect.Effect<Response, D1Failed, PreparationCommandStores> {
  const targetValue = stringOption(input, "member");
  const target = targetValue === undefined ? undefined : input.users[targetValue];
  const boss = stringOption(input, "boss")?.trim();
  const roleText = stringOption(input, "role")?.trim();

  if (target === undefined || boss === undefined || roleText === undefined || roleText.length === 0 || roleText.length > MAX_ASSIGNMENT_LENGTH) return Effect.succeed(commandReply("Give a boss, a member, and an assignment."));

  return Effect.gen(function* () {
    const raid = yield* resolveCommandRaidContext(input.channelId, now);

    if (raid === null || input.channelId === null) return commandReply("Use /officer raid assign inside the raid or boss thread.");
    const channelId = input.channelId;
    const bossThread = yield* withPrep(store => store.findBossForThread({ member_id: input.actorId }, channelId));
    const bossRow = bossThread === null || bossThread.raid_id !== raid.id || bossThread.boss !== boss ? null : yield* withPrep(store => store.getBoss({ member_id: input.actorId }, raid.id, boss, input.actorId));

    if (bossRow === null || bossRow.thread_id === null) return commandReply("No plan posted yet for this boss.");
    const jobReference = yield* tryD1("preparation.digestOpaque", () => digestOpaque(`${raid.id}:${boss}:${target.id}:${input.id}`));
    const jobId = `preparation-assignment-${jobReference}`;
    const threadId = bossRow.thread_id;
    const outcome = yield* withPrep(store => store.assign({ member_id: input.actorId }, { raidId: raid.id, boss, memberId: target.id, roleText, threadId, interactionId: input.id, jobId, now }));

    if (outcome === "not_allowed") return commandReply("Only the Raid Lead or GM can assign a boss duty.");

    if (outcome === "not_member") return commandReply("That member is not active in the guild.");

    if (outcome === "not_rostered") return commandReply("That member is not signed up for this raid.");

    if (outcome === "duplicate") return commandReply("This assignment update was already saved.");

    if (outcome !== "ok") return commandReply("The assignment could not be saved.");
    yield* createAssignmentJob(env, raid.id, boss, target.id, now, jobId);

    const known = yield* withPrep(store => store.readAssignedMemberName(raid.id, target.id));

    return commandReply(`Assignment saved for ${known === null ? target.username : postName(known.display_name, known.character_name)}. The boss thread and their notice will update shortly.`);
  });
}

function readyCommand(input: CommandInput, now: string): Effect.Effect<Response, D1Failed, PreparationStore> {
  return Effect.gen(function* () {
    if (!(yield* withPrep(store => store.canPrepare({ member_id: input.actorId })))) return commandReply("Only active raid members can mark a plan as read.");
    const bossOption = stringOption(input, "boss");
    let raidId: number | null = null;
    let boss = bossOption?.trim() ?? "";

    if (input.channelId !== null) {
      const channelId = input.channelId;
      const context = yield* withPrep(store => store.findBossForThread({ member_id: input.actorId }, channelId));

      if (context !== null && (boss.length === 0 || context.boss.toLowerCase() === boss.toLowerCase())) {
        raidId = context.raid_id;
        boss = context.boss;
      }
    }

    if (boss.length > 0 && raidId === null) {
      const currentBoss = boss;
      const own = yield* withPrep(store => store.findOwnBoss({ member_id: input.actorId }, currentBoss, now, input.actorId));
      raidId = own?.raid_id ?? null;
    }

    if (raidId === null || boss.length === 0) return commandReply("Pick a boss.");
    const targetRaidId = raidId;
    const targetBoss = boss;
    const outcome = yield* withPrep(store => store.markReady({ member_id: input.actorId }, targetRaidId, targetBoss, now, input.actorId));

    if (outcome === "ok") return commandReply(`Marked ${boss} ready.`);

    if (outcome === "duplicate") return commandReply("That plan was marked read already. Nothing was changed.");

    if (outcome === "no_plan") return commandReply("No plan posted yet for this boss.");

    if (outcome === "not_member") return commandReply("Only active raid members can mark a plan as read.");

    return commandReply("Can't find that boss.");
  });
}

export function handlePreparationCommand(input: CommandInput, context: PreparationCommandContext): Effect.Effect<Response | null, D1Failed, PreparationCommandStores> {
  if (!["prep", "assign", "ready"].includes(input.name)) return Effect.succeed(null);
  const env = context.env;
  const now = context.now;

  try {
    if (input.name === "prep" && input.path[1] === "show") return showPrep(env, input, now, context.transport);

    if (input.name === "prep" && input.path[1] === "boss") return showBoss(env, input, now);

    if (input.name === "assign") return assignCommand(env, input, now);

    if (input.name === "ready") return readyCommand(input, now);
  } catch {
    return Effect.succeed(commandReply("Prep is down for a moment. Try again in a minute."));
  }

  return Effect.succeed(null);
}

function formatBossAssignmentContent(boss: string, assignments: readonly BossAssignmentLineRow[]): string {
  let content = `PREP · ${boss}\nAssignments`;

  if (assignments.length === 0) return `${content}\nNo current assignments.`;

  const lines = assignments.map(entry => `\n• ${postName(entry.display_name, entry.character_name)}: ${entry.role_text}`);
  const more = "\nMore assignments. Use /raid plan to see your duty.";
  const limit = content.length + lines.join("").length <= 2_000 ? 2_000 : 2_000 - more.length;

  for (const line of lines) {
    if (content.length + line.length > limit) {
      content += more;
      break;
    }

    content += line;
  }

  return content;
}

function patchBossAssignmentMessage(
  env: PreparationEnv,
  raidId: number,
  boss: string,
  transport: DiscordFetch,
): Effect.Effect<"patched" | "missing", D1Failed, PreparationStore> {
  return Effect.gen(function* () {
    const destination = yield* withPrep(store => store.readBossMessageDestination(raidId, boss));

    if (destination === null) return "missing";
    const channelId = destination.channel_id;

    if (channelId === null) return yield* failPrep("preparation.patchAssignment", new PreparationRetryError());
    const assignments = yield* withPrep(store => store.listBossAssignmentMessages(raidId, boss));
    const content = formatBossAssignmentContent(boss, assignments);

    yield* discordRequest(
      env,
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(destination.message_id)}`,
      "PATCH",
      discordMessageSchema,
      { content, allowed_mentions: { parse: [] } },
      transport,
    ).pipe(discordFailed("preparation.patchAssignment"));

    return "patched";
  });
}

function processAssignmentJob(env: PreparationEnv, job: JobRecord, payload: AssignmentJobPayload, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, JobsStore | PostOnceStore | PreparationStore> {
  return Effect.gen(function* () {
    const leaseToken = crypto.randomUUID();
    const nowMs = Date.parse(now);
    const leaseUntil = Number.isFinite(nowMs) ? new Date(nowMs + ASSIGNMENT_REFRESH_LEASE_MS).toISOString() : now;

    const claim = yield* withPrep(store => store.claimOrQueueAssignmentRefresh({
      raidId: payload.raid_id,
      boss: payload.boss,
      leaseToken,
      leaseUntil,
      now,
    }));

    let patched: "patched" | "missing" = "patched";

    if (claim.claimed) {
      patched = yield* patchBossAssignmentMessage(env, payload.raid_id, payload.boss, transport).pipe(
        Effect.tap(() => withPrep(store => store.completeAssignmentRefresh(payload.raid_id, payload.boss, claim.revision, leaseToken, now))),
        Effect.catch(error => {
          const failure = preparationJobFailure(error);
          const nextAttemptAt = Number.isFinite(nowMs) ? new Date(nowMs + ASSIGNMENT_REFRESH_BASE_DELAY_MS).toISOString() : now;
          const detail = failure.kind === "permanent" ? failure.reason : failureCode(error.cause);

          return ignoreFailure(withPrep(store => store.recordAssignmentRefreshFailure({
            raidId: payload.raid_id,
            boss: payload.boss,
            expectedRevision: claim.revision,
            leaseToken,
            nextAttemptAt,
            error: detail,
            now,
          }))).pipe(
            Effect.andThen(error.cause instanceof PreparationRetryError || error.cause instanceof DiscordHttpError
              ? Effect.fail(error)
              : failPrep("preparation.assignment", new PreparationRetryError(error))),
          );
        }),
      );
    }

    if (patched === "missing") return;

    const row = yield* withPrep(store => store.readAssignmentMessage(payload.raid_id, payload.boss, payload.member_id));

    if (row === null || row.role_text === null) return;
    const roleText = row.role_text;

    yield* Effect.gen(function* () {
      const dm = yield* discordRequest(env, "/users/@me/channels", "POST", discordThreadSchema, { recipient_id: row.member_id }, transport).pipe(discordFailed("preparation.openDm"));
      const posting = yield* withJobs(store => store.startPosting(SYSTEM_ACTOR, { id: job.id, attempt: job.lease, now }));

      if (posting === null) return yield* failPrep("preparation.startPosting", new PreparationRetryError());
      const ledger = jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, () => now);

      yield* Effect.mapError(postOnce({ jobId: posting.id, jobKey: posting.job_key, channelId: dm.id, message: { content: `Raid assignment · ${payload.boss}\n${roleText}`, allowed_mentions: { parse: ["users"] } } }, {
        ledger,
        transport: discordMessages(env, transport),
        botUserId: env.DISCORD_APPLICATION_ID,
      }), cause => new D1Failed({ operation: "preparation.postOnce", cause }));
    }).pipe(
      Effect.catch(error => error.cause instanceof PreparationRetryError || error.cause instanceof DiscordHttpError
        ? Effect.fail(error)
        : failPrep("preparation.assignment", new PreparationRetryError(error))),
    );
  });
}

function recoverPreparationPost(
  env: PreparationEnv,
  working: JobRecord,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    const resolved = yield* resolveClaimedNonApprovalPost(env, working, now);

    if (resolved.kind === "settled") return;

    const { stored, actorId } = resolved;
    const claim: PostClaim = { id: working.id, attempt: working.lease };
    const outcome = yield* resolveStartedPost(env, working, stored, now, transport, false, null, actorId);

    if (outcome.kind !== "ready") return;
    yield* finalizeRecoveredPost(env, stored, claim, outcome.message, actorId, transport);
  });
}

function finalizeRecoveredPost(
  env: PreparationEnv,
  stored: PreparationPostPayload,
  claim: PostClaim,
  message: DiscordMessage,
  actorId: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    const finishNow = nowIso();
    const raidState = yield* readRaidLifecycle(stored.raid_id);

    if (raidState === "missing") {
      yield* withJobs(store => store.complete(SYSTEM_ACTOR, { id: claim.id, attempt: claim.attempt, result_ref: `${stored.channel_id}:${message.id}`, now: finishNow }));

      return;
    }

    if (raidState === "cancelled") {
      yield* failStoppedPost(claim, stored, CANCELLED_RAID_REASON, finishNow);

      return;
    }

    if (!(yield* isOfficer(actorId))) {
      yield* failStoppedPost(claim, stored, OFFICER_INACTIVE_REASON, finishNow);

      return;
    }

    if (stored.target === "brief") {
      const briefUrl = `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${stored.channel_id}/${message.id}`;

      const committed = yield* withPrep(store => store.commitBriefPost(SYSTEM_ACTOR, {
        jobId: claim.id,
        attempt: claim.attempt,
        raidId: stored.raid_id,
        channelId: stored.channel_id,
        messageId: message.id,
        briefUrl,
        docLinksJson: JSON.stringify(stored.doc_links),
        now: finishNow,
      }));

      if (!committed) return yield* failPrep("preparation.commitBriefPost", new PreparationPostPendingError("brief", "Lost the preparation brief claim before saving."));

      return;
    }

    const thread = yield* createPreparationThread(env, stored.channel_id, message.id, stored.thread_name, transport).pipe(discordFailed("preparation.createThread"));

    const committed = yield* withPrep(store => store.commitBossPost(SYSTEM_ACTOR, {
      jobId: claim.id,
      attempt: claim.attempt,
      raidId: stored.raid_id,
      boss: stored.boss,
      channelId: stored.channel_id,
      threadId: thread.id,
      messageId: message.id,
      now: finishNow,
    }));

    if (!committed) return yield* failPrep("preparation.commitBossPost", new PreparationPostPendingError("boss", "Lost the boss post claim before saving the thread."));
  });
}

export function startPrepDraft(
  queue: PreparationEnv["JOBS"] | undefined,
  draft: { readonly id: string; readonly raidId: number; readonly actorId: string; readonly now: string },
): Effect.Effect<boolean, D1Failed, JobsStore | PrepDraftStore> {
  return Effect.gen(function* () {
    const { id, raidId, actorId, now } = draft;
    const actor = { member_id: actorId };

    yield* Effect.flatMap(PrepDraftStore, store => store.createPending({ id, raidId, actorId, now }));
    const jobs = yield* JobsStore;
    const { job } = yield* jobs.create(actor, { id: `prep-draft:${id}`, job_key: `prep-draft:${id}`, kind: "preparation_draft_start", payload: JSON.stringify({ draft_id: id }), now });

    if (queue === undefined) return false;

    return yield* tryD1("preparation.startDraft", () => queue.send({ id: job.id })).pipe(
      Effect.andThen(jobs.markEnqueued(actor, { id: job.id, now })),
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
  });
}

export function processPreparationJob(job: JobRecord, env: PreparationEnv, transport: DiscordFetch, deadLetter = false, onClaim?: JobClaimListener, report: TelemetryService = noopTelemetry): Effect.Effect<boolean, D1Failed, PreparationStores> {
  if (!PREPARATION_JOB_KIND_NAMES.has(job.kind)) return Effect.succeed(false);

  return Effect.gen(function* () {
    const claimNow = nowIso();

    if (job.kind === PREPARATION_POST_JOB_KIND) {
      const current = yield* withJobs(store => store.get(SYSTEM_ACTOR, { id: job.id }));

      if (current !== null && (yield* settleApprovalPost(env, current, claimNow, onClaim))) {
        return true;
      }

      const working = yield* withJobs(store => store.claim(SYSTEM_ACTOR, { id: job.id, now: claimNow, stale_after_ms: POST_LEASE_MS }, onClaim));

      if (working === null) return true;

      const fail = (reason: string, post = parsePostPayload(working.payload)) =>
        failUnconfirmedPost({ id: working.id, attempt: working.lease }, post?.target ?? "brief", post?.raid_id ?? 0, reason, claimNow, post?.target === "boss" ? post.boss : undefined);

      if (deadLetter || working.attempts > MAX_JOB_ATTEMPTS) {
        const post = parsePostPayload(working.payload);

        if (post !== null && (yield* readRaidLifecycle(post.raid_id)) === "cancelled") {
          yield* failStoppedPost({ id: working.id, attempt: working.lease }, post, CANCELLED_RAID_REASON, claimNow);

          return true;
        }

        yield* fail("Preparation post unconfirmed after the delivery limit", post);

        return true;
      }

      return yield* recoverPreparationPost(env, working, claimNow, transport).pipe(
        Effect.as(true),
        Effect.catch(error => Effect.gen(function* () {
          if (error.cause instanceof PreparationPostUnconfirmedError) return true;

          if (error.cause instanceof PreparationPostPendingError) {
            return yield* failPrep("preparation.postJob", new JobRetryError(error.cause.retryAfterSeconds, error.cause.message));
          }

          if (error.cause instanceof JobRetryError) return yield* Effect.fail(error);

          if (working.attempts >= MAX_JOB_ATTEMPTS || (error.cause instanceof DiscordHttpError && isDefiniteRefusalStatus(error.cause.status))) {
            yield* fail("Preparation post unconfirmed after recovery failed");

            return true;
          }

          yield* withJobs(store => store.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now: nowIso() }));

          return yield* failPrep("preparation.postJob", new PreparationRetryError());
        })),
      );
    }

    const working = yield* withJobs(store => store.claim(SYSTEM_ACTOR, { id: job.id, now: claimNow }, onClaim));

    if (working === null) return true;

    return yield* Effect.gen(function* () {
      if (working.kind === "preparation_ask") {
      } else if (working.kind === "preparation_draft_start") {
        const payload = yield* Effect.try({
          try: () => decodeDraftStartPayload(JSON.parse(working.payload)),
          catch: cause => new D1Failed({ operation: "preparation.decodeDraftStart", cause: new PreparationPayloadError(cause) }),
        });

        const draft = yield* Effect.flatMap(PrepDraftStore, store => store.readForStart(payload.draft_id));

        if (draft?.status === "pending") {
          const prepDraft = env.PREP_DRAFT;

          if (prepDraft === undefined) return yield* failPrep("preparation.draftStart", new PreparationRetryError());
          yield* tryD1("preparation.createDraftBatch", () => prepDraft.createBatch([{ id: `prep-${draft.id}`, params: { id: draft.id, raidId: draft.raid_id, actorId: draft.actor_id, now: draft.created_at } }]));
          yield* Effect.flatMap(PrepDraftStore, store => store.recordWorkflowId(draft.id, `prep-${draft.id}`));
        }
      } else {
        const payload = yield* Effect.try({
          try: () => decodeAssignmentJobPayload(JSON.parse(working.payload)),
          catch: cause => new D1Failed({ operation: "preparation.decodeAssignment", cause: new PreparationPayloadError(cause) }),
        });

        yield* processAssignmentJob(env, working, payload, transport, claimNow);
      }

      const completed = yield* withJobs(store => store.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now: nowIso() }));

      if (completed === null) return yield* failPrep("preparation.completeJob", new PreparationRetryError());

      return true;
    }).pipe(
      Effect.catch(error => Effect.gen(function* () {
        const failure = preparationJobFailure(error);

        if (failure.kind === "permanent") {
          const failed = yield* withJobs(store => store.fail(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now: nowIso(), error: failure.reason }));

          if (failed !== null) {
            const code = failureCode(error.cause);

            logJobError(working.kind, failure, true, "PreparationPermanentFailure");
            report.event("job_failed", { kind: working.kind, code, final: true });
            report.failure("queue", working.kind, code, error.cause instanceof Error ? error.cause : undefined);
          }

          return true;
        }

        yield* withJobs(store => store.requeue({ id: working.id, attempt: working.lease, now: nowIso() }));

        if (error.cause instanceof PreparationRetryError) return yield* Effect.fail(error);

        return yield* failPrep("preparation.job", new PreparationRetryError(error));
      })),
    );
  });
}

export function runPreparationMaintenance(env: PreparationEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    yield* withPrep(store => store.purgeExpired(now));

    const stale = yield* Effect.try({
      try: () => new Date(Date.parse(now) - STALE_DRAFT_MS).toISOString(),
      catch: cause => new D1Failed({ operation: "preparation.maintenance", cause }),
    });

    yield* Effect.flatMap(PrepDraftStore, store => store.failStalePending(now, stale));

    yield* ignoreFailure(restartStalledPrepDrafts(env, now));

    const recoverable = yield* withJobs(store => store.listRecoverable(SYSTEM_ACTOR, { now, kinds: [...STANDARD_PREPARATION_JOB_KINDS] }));

    for (const job of recoverable) {
      yield* enqueuePostJobBestEffort(env, job.id, now);
    }

    const recoverablePosts = yield* withJobs(store => store.listRecoverable(SYSTEM_ACTOR, { now, kinds: [PREPARATION_POST_JOB_KIND], stale_after_ms: POST_LEASE_MS }));

    for (const job of recoverablePosts) {
      if (approvalPostOwner(job) !== null) continue;

      if (yield* settleBlockedNonApprovalPost(env, job, now)) continue;

      const reserved = yield* withJobs(store => store.reserveDispatch(SYSTEM_ACTOR, { id: job.id, now, stale_after_ms: POST_LEASE_MS }));

      if (reserved === null) continue;

      yield* tryD1("preparation.sendPostJob", () => env.JOBS.send({ id: reserved.id })).pipe(
        Effect.catch(() => ignoreFailure(withJobs(store => store.releaseDispatch(SYSTEM_ACTOR, { id: reserved.id, attempt: reserved.lease, reserved_at: reserved.updated_at, updated_at: job.updated_at })))),
      );
    }

    yield* recoverPrepDraftApprovals(env, now, regenerateBrief, transport);

    const remainingPosts = yield* withJobs(store => store.listRecoverable(SYSTEM_ACTOR, { now, kinds: [PREPARATION_POST_JOB_KIND], stale_after_ms: POST_LEASE_MS }));

    for (const job of remainingPosts) {
      yield* settleApprovalPost(env, job, now);
    }

    yield* drainAssignmentRefreshes(env, now, transport);
  });
}

function drainAssignmentRefreshes(
  env: PreparationEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PreparationStore> {
  return Effect.gen(function* () {
    const due = yield* withPrep(store => store.listDueAssignmentRefreshes(now, ASSIGNMENT_REFRESH_BATCH_LIMIT, ASSIGNMENT_REFRESH_MAX_ATTEMPTS));
    const baseNowMs = Date.parse(now);
    const batchStartWallMs = Date.now();

    for (const item of due) {
      const elapsedMs = Math.max(0, Date.now() - batchStartWallMs);
      const itemNowMs = Number.isFinite(baseNowMs) ? baseNowMs + elapsedMs : Date.now();
      const itemNow = Number.isFinite(baseNowMs) ? new Date(itemNowMs).toISOString() : now;
      const leaseUntil = Number.isFinite(baseNowMs) ? new Date(itemNowMs + ASSIGNMENT_REFRESH_LEASE_MS).toISOString() : now;
      const leaseToken = crypto.randomUUID();

      const claimed = yield* withPrep(store => store.claimAssignmentRefresh({
        raidId: item.raid_id,
        boss: item.boss,
        expectedRevision: item.revision,
        leaseToken,
        leaseUntil,
        now: itemNow,
        maxAttempts: ASSIGNMENT_REFRESH_MAX_ATTEMPTS,
      }));

      if (!claimed) continue;

      yield* patchBossAssignmentMessage(env, item.raid_id, item.boss, transport).pipe(
        Effect.andThen(withPrep(store => store.completeAssignmentRefresh(item.raid_id, item.boss, item.revision, leaseToken, itemNow))),
        Effect.asVoid,
        Effect.catch(error => {
          const failure = preparationJobFailure(error);
          const delayMs = ASSIGNMENT_REFRESH_BASE_DELAY_MS * Math.min(2 ** item.attempts, 16);
          const nextAttemptAt = Number.isFinite(baseNowMs) ? new Date(itemNowMs + delayMs).toISOString() : now;
          const detail = failure.kind === "permanent" ? failure.reason : failureCode(error.cause);

          const failureInput = failure.kind === "permanent"
            ? {
                raidId: item.raid_id,
                boss: item.boss,
                expectedRevision: item.revision,
                leaseToken,
                nextAttemptAt,
                error: detail,
                now: itemNow,
                exhaustAttempts: ASSIGNMENT_REFRESH_MAX_ATTEMPTS,
              }
            : {
                raidId: item.raid_id,
                boss: item.boss,
                expectedRevision: item.revision,
                leaseToken,
                nextAttemptAt,
                error: detail,
                now: itemNow,
              };

          return ignoreFailure(withPrep(store => store.recordAssignmentRefreshFailure(failureInput)));
        }),
      );
    }
  });
}

const PREP_DRAFT_RESTART_LIMIT = 2;

function restartStalledPrepDrafts(env: PreparationEnv, now: string): Effect.Effect<void, D1Failed, PrepDraftStore> {
  const prepDraft = env.PREP_DRAFT;

  if (prepDraft === undefined) return Effect.void;

  return Effect.gen(function* () {
    const nowMs = Date.parse(now);
    const fast = env.E2E_FAST_WORKFLOW === "true" && env.PUBLIC_SITE_ORIGIN !== "https://tigerteam.gg";
    const stalledAfterMs = fast ? 45_000 : 7 * 60_000;

    const { stalledBefore, closeCutoff } = yield* Effect.try({
      try: () => ({
        stalledBefore: new Date(nowMs - stalledAfterMs).toISOString(),
        closeCutoff: new Date(nowMs - STALE_DRAFT_MS + 5 * 60_000).toISOString(),
      }),
      catch: cause => new D1Failed({ operation: "preparation.restartStalledPrepDrafts", cause }),
    });

    const stalled = yield* Effect.flatMap(PrepDraftStore, store => store.listStalledPending(stalledBefore, closeCutoff, PREP_DRAFT_RESTART_LIMIT));

    for (const draft of stalled) {
      const currentWorkflowId = draft.workflow_id ?? `prep-${draft.id}`;

      const status = yield* tryD1("preparation.readWorkflowStatus", () => readWorkflowStatus(prepDraft, currentWorkflowId));

      if (status !== null && isLiveWorkflowStatus(status)) continue;

      if (status === "queued") yield* tryD1("preparation.terminateWorkflow", () => terminateWorkflowInstance(prepDraft, currentWorkflowId));

      const workflowId = `prep-${draft.id}-${nowMs}`;

      const claimed = yield* Effect.flatMap(PrepDraftStore, store => store.claimStalledRestart({
        id: draft.id,
        workflowId,
        expectedUpdatedAt: draft.updated_at,
        now,
      }));

      if (!claimed) continue;

      yield* ignoreFailure(tryD1("preparation.createDraftBatch", () => prepDraft.createBatch([{ id: workflowId, params: { id: draft.id, raidId: draft.raid_id, actorId: draft.actor_id, now: draft.created_at } }])));
    }
  });
}
