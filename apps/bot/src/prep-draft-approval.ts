import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nonNegativeInt, positiveInt } from "@tiger/core/schema";
import { Temporal } from "@js-temporal/polyfill";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { ApprovalStore, type ApprovedPrepRaidRow, type PrepClaimIdentity, type RawPrepDraftRow } from "./stores/approval-store.ts";
import type { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import type { PreparationStore } from "./stores/preparation-store.ts";
import type { PrepDraftStore } from "./stores/prep-draft-store.ts";
import type { RaidStore } from "./stores/raid-store.ts";
import { DiscordHttpError, isDefiniteRefusalStatus, type DiscordFetch } from "@tiger/core/discord";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { logBotEvent } from "./bot-log.ts";
import { signCommandId } from "./command-context.ts";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { guardDiscordFetch } from "./discord-guard.ts";
import { assignedIds, draftHeader, eligibleMembers, isStructuredPlan, readPrepRoster, readStoredPlan, renderPrepPlan, type PrepPlan } from "./prep-plan.ts";
import { readConfirmedProposalId } from "./domain/raid-commands.ts";
import type { PreparationEnv } from "./preparation-commands.ts";

export const PREP_APPROVAL_LEASE_MS = 2 * 60_000;

const RECOVERY_BATCH_LIMIT = 50;

const decodeAssignedMembers = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

const draftRecordSchema = Schema.Struct({
  id: Schema.String,
  raid_id: Schema.Int,
  actor_id: Schema.String,
  status: Schema.Literals(["pending", "ready", "publishing", "approved", "discarded", "failed"]),
  body: Schema.NullOr(Schema.String),
  boss_plans: Schema.String,
  assigned_member_ids: Schema.String,
  message_id: Schema.NullOr(Schema.String),
  revision: positiveInt,
  approved_by: Schema.NullOr(Schema.String),
  approval_revision: Schema.NullOr(Schema.Int),
  approval_attempt: nonNegativeInt,
  approval_retries: nonNegativeInt,
  approval_claimed_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

const decodeDraftRecord = Schema.decodeUnknownOption(draftRecordSchema);

export type PrepDraftApprovalEnv = PreparationEnv & {
  readonly DISCORD_RAID_LEADERSHIP_CHANNEL_ID?: string | undefined;
};

export interface PrepDraftApprovalRef {
  readonly draftId: string;
  readonly raidId: number;
  readonly revision: number;
  readonly attempt: number;
  readonly approvedBy: string;
}

export interface ApprovedPrepContent {
  readonly body: string;
  readonly bossPlans: Readonly<Record<string, string>>;
  readonly approval?: PrepDraftApprovalRef;
}

export type PrepApprovalStores = ApprovalStore | BotLogStore | JobsStore | PostOnceStore | PreparationStore | PrepDraftStore | RaidStore;

export type PublishApprovedPrepBrief = (
  env: PreparationEnv,
  actorId: string,
  raid: ApprovedPrepRaidRow,
  now: string,
  transport: DiscordFetch<PrepApprovalStores>,
  approved: ApprovedPrepContent,
) => Effect.Effect<string | null, D1Failed, PrepApprovalStores>;

export type PrepDraftStatus = (typeof draftRecordSchema.Type)["status"];

export interface PrepDraftRecord {
  readonly id: string;
  readonly raidId: number;
  readonly actorId: string;
  readonly status: PrepDraftStatus;
  readonly body: string | null;
  readonly bossPlans: string;
  readonly assignedMemberIds: string;
  readonly messageId: string | null;
  readonly revision: number;
  readonly approvedBy: string | null;
  readonly approvalRevision: number | null;
  readonly approvalAttempt: number;
  readonly approvalRetries: number;
  readonly approvalClaimedAt: string | null;
  readonly updatedAt: string;
}

interface PrepDraftMessageUpdate {
  readonly content?: string;
  readonly components?: Awaited<ReturnType<typeof prepDraftButtons>> | readonly [];
  readonly embeds?: readonly { readonly description: string }[];
}

export type PrepDraftEditOutcome =
  | { readonly kind: "saved"; readonly revision: number }
  | { readonly kind: "not_allowed" }
  | { readonly kind: "closed" }
  | { readonly kind: "publishing" }
  | { readonly kind: "stale_revision" };

export type PrepDraftDiscardOutcome =
  | { readonly kind: "discarded" }
  | { readonly kind: "not_allowed" }
  | { readonly kind: "closed" }
  | { readonly kind: "publishing" }
  | { readonly kind: "stale_revision" };

export type PrepDraftApprovalOutcome =
  | { readonly kind: "approved"; readonly url: string; readonly approvedBy: string }
  | { readonly kind: "not_allowed" }
  | { readonly kind: "closed" }
  | { readonly kind: "already_publishing" }
  | { readonly kind: "raid_busy" }
  | { readonly kind: "stale_revision" }
  | { readonly kind: "ineligible" }
  | { readonly kind: "raid_unavailable" }
  | { readonly kind: "invalid_draft" }
  | { readonly kind: "too_long" }
  | { readonly kind: "lost_claim"; readonly status: PrepDraftStatus | null }
  | { readonly kind: "publish_unfinalized" }
  | { readonly kind: "failed" };

export interface PrepDraftApprovalRecoverySummary {
  readonly scanned: number;
  readonly approved: number;
  readonly reopened: number;
  readonly deferred: number;
  readonly skipped: number;
}

interface ClaimedApproval {
  readonly id: string;
  readonly raidId: number;
  readonly body: string;
  readonly bossPlans: string;
  readonly assignedMemberIds: string;
  readonly messageId: string | null;
  readonly revision: number;
  readonly approvedBy: string;
  readonly attempt: number;
  readonly retries: number;
}

type ExecutionOutcome =
  | { readonly kind: "approved"; readonly url: string; readonly approvedBy: string }
  | { readonly kind: "deferred" }
  | { readonly kind: "lost_claim"; readonly status: PrepDraftStatus | null }
  | { readonly kind: "publish_unfinalized" }
  | { readonly kind: "not_allowed" }
  | { readonly kind: "ineligible" }
  | { readonly kind: "raid_unavailable" }
  | { readonly kind: "invalid_draft" }
  | { readonly kind: "too_long" }
  | { readonly kind: "failed" };

type EligibilityState = "eligible" | "ineligible" | "invalid";

class ApprovalAbort extends Error {
  constructor(name: "LostApprovalClaimError" | "ApprovalAuthorityRevokedError" | "ApprovalRaidUnavailableError" | "ApprovalIneligibleError" | "ApprovalInvalidDraftError", message: string) {
    super(message);
    this.name = name;
  }
}

function toDraftRecord(raw: RawPrepDraftRow): PrepDraftRecord | null {
  const parsed = decodeDraftRecord(raw);

  if (Option.isNone(parsed)) return null;
  const row = parsed.value;

  return {
    id: row.id,
    raidId: row.raid_id,
    actorId: row.actor_id,
    status: row.status,
    body: row.body,
    bossPlans: row.boss_plans,
    assignedMemberIds: row.assigned_member_ids,
    messageId: row.message_id,
    revision: row.revision,
    approvedBy: row.approved_by,
    approvalRevision: row.approval_revision,
    approvalAttempt: row.approval_attempt,
    approvalRetries: row.approval_retries,
    approvalClaimedAt: row.approval_claimed_at,
    updatedAt: row.updated_at,
  };
}

function toClaimedApproval(record: PrepDraftRecord | null): ClaimedApproval | null {
  if (
    record === null
    || record.status !== "publishing"
    || record.body === null
    || record.approvedBy === null
    || record.approvalRevision !== record.revision
  ) {
    return null;
  }

  return {
    id: record.id,
    raidId: record.raidId,
    body: record.body,
    bossPlans: record.bossPlans,
    assignedMemberIds: record.assignedMemberIds,
    messageId: record.messageId,
    revision: record.revision,
    approvedBy: record.approvedBy,
    attempt: record.approvalAttempt,
    retries: record.approvalRetries,
  };
}

function leaseCutoff(now: string): string {
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) throw new RangeError("Prep approval timestamp must be a valid ISO string");

  return new Date(nowMs - PREP_APPROVAL_LEASE_MS).toISOString();
}

function isTimestampStale(claimedAt: string, now: string): boolean {
  const claimedMs = Date.parse(claimedAt);
  const nowMs = Date.parse(now);

  if (!Number.isFinite(claimedMs) || !Number.isFinite(nowMs)) return true;

  return claimedMs <= nowMs - PREP_APPROVAL_LEASE_MS;
}

function isUnconfirmedPostError(error: Error): boolean {
  return error.name === "PreparationPostUnconfirmedError";
}

function isUniqueConstraintError(error: Error): boolean {
  return error.message.includes("UNIQUE constraint failed");
}

function raidAbsences(raidId: number) {
  return Effect.gen(function* () {
    const approval = yield* ApprovalStore;
    const raid = yield* approval.readRaidWindow(raidId);

    if (raid === null) return null;

    const dates = yield* Effect.try({
      try: () => ({
        from: Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString(),
        to: Temporal.Instant.from(raid.ends_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString(),
      }),
      catch: cause => new D1Failed({ operation: "prep-draft-approval.raidWindowDates", cause }),
    });

    return new Set(yield* approval.listAbsentMemberIds(dates.from, dates.to));
  });
}

export function eligiblePrepMembers(raidId: number) {
  return Effect.gen(function* () {
    const away = yield* raidAbsences(raidId);

    return away === null ? [] : eligibleMembers(yield* readPrepRoster(raidId), away);
  });
}

function checkDraftEligibility(
  draft: { readonly raidId: number; readonly bossPlans: string; readonly assignedMemberIds: string },
): Effect.Effect<EligibilityState, D1Failed, ApprovalStore | PrepDraftStore | RaidStore> {
  const plan = readStoredPlan(draft.bossPlans);

  if (plan === null) return Effect.succeed("invalid");

  if (isStructuredPlan(plan)) {
    const assigned = assignedIds(plan);

    return Effect.map(eligiblePrepMembers(draft.raidId), members => {
      const current = new Set(members.map(member => member.id));

      return assigned.every(id => current.has(id)) ? "eligible" : "ineligible";
    });
  }

  const assigned = Option.getOrNull(decodeAssignedMembers(draft.assignedMemberIds));

  if (assigned === null) return Effect.succeed("invalid");

  if (assigned.length === 0) return Effect.succeed("eligible");

  return Effect.gen(function* () {
    const approval = yield* ApprovalStore;
    const away = yield* raidAbsences(draft.raidId);

    if (away === null) return "ineligible" as const;
    const confirmedId = yield* readConfirmedProposalId(draft.raidId);

    const roster = confirmedId === null
      ? yield* approval.listActiveSignupMemberIds(draft.raidId)
      : yield* approval.listConfirmedMainMemberIds(confirmedId);

    const current = new Set(roster);

    return assigned.every(id => current.has(id) && !away.has(id)) ? "eligible" as const : "ineligible" as const;
  });
}

function failApproval(operation: string, cause: unknown): Effect.Effect<never, D1Failed> {
  return Effect.fail(new D1Failed({ operation, cause }));
}

function assertClaimActive(
  claim: PrepClaimIdentity,
  options: { readonly checkEligibility?: boolean; readonly allowNewerAttempt?: boolean },
): Effect.Effect<void, D1Failed, ApprovalStore | PrepDraftStore | RaidStore> {
  const readClaim = Effect.gen(function* () {
    const row = yield* Effect.flatMap(ApprovalStore, store => store.readActiveClaim(claim, options.allowNewerAttempt === true));

    if (row === null) return yield* failApproval("prep-draft-approval.assertClaimActive", new ApprovalAbort("LostApprovalClaimError", `Lost prep draft approval claim for ${claim.id} (attempt ${claim.attempt})`));

    if (row.actor_ok !== 1) return yield* failApproval("prep-draft-approval.assertClaimActive", new ApprovalAbort("ApprovalAuthorityRevokedError", `Prep draft approval authority revoked for ${claim.id}`));

    if (row.raid_ok !== 1) return yield* failApproval("prep-draft-approval.assertClaimActive", new ApprovalAbort("ApprovalRaidUnavailableError", `Raid #${claim.raidId} is cancelled or missing`));

    return row;
  });

  return Effect.gen(function* () {
    const row = yield* readClaim;

    if (options.checkEligibility === true) {
      const eligibility = yield* checkDraftEligibility({ raidId: claim.raidId, bossPlans: row.boss_plans, assignedMemberIds: row.assigned_member_ids });

      if (eligibility === "invalid") return yield* failApproval("prep-draft-approval.assertClaimActive", new ApprovalAbort("ApprovalInvalidDraftError", `Prep draft ${claim.id} has invalid stored plan data`));

      if (eligibility === "ineligible") return yield* failApproval("prep-draft-approval.assertClaimActive", new ApprovalAbort("ApprovalIneligibleError", `Prep draft ${claim.id} is no longer eligible`));
      yield* readClaim;
    }
  });
}

function currentDraftStatus(draftId: string): Effect.Effect<PrepDraftStatus | null, D1Failed, ApprovalStore> {
  return Effect.map(readPrepDraft(draftId), draft => draft?.status ?? null);
}

function diagnoseReadyMutationFailure(
  draft: PrepDraftRecord,
  actorId: string,
): Effect.Effect<"not_allowed" | "closed" | "publishing" | "stale_revision", D1Failed, ApprovalStore> {
  return Effect.gen(function* () {
    if (!(yield* canDecidePrepDraft(actorId))) return "not_allowed" as const;
    const current = yield* readPrepDraft(draft.id);

    if (current === null || current.body === null) return "closed" as const;

    if (current.status === "publishing") return "publishing" as const;

    if (current.status !== "ready") return "closed" as const;

    return "stale_revision" as const;
  });
}

function diagnoseApprovalClaimFailure(
  draft: PrepDraftRecord,
  actorId: string,
): Effect.Effect<PrepDraftApprovalOutcome, D1Failed, ApprovalStore> {
  return Effect.gen(function* () {
    if (!(yield* canDecidePrepDraft(actorId))) return { kind: "not_allowed" as const };
    const current = yield* readPrepDraft(draft.id);

    if (current === null || current.body === null) return { kind: "closed" as const };

    if (yield* (yield* ApprovalStore).hasOtherPublishingDraft(current.raidId, current.id)) return { kind: "raid_busy" as const };

    if (current.status === "publishing") return { kind: "already_publishing" as const };

    if (current.status !== "ready") return { kind: "closed" as const };

    if (current.revision !== draft.revision) return { kind: "stale_revision" as const };

    if ((yield* (yield* ApprovalStore).readActiveRaid(current.raidId)) === null) return { kind: "raid_unavailable" as const };

    return { kind: "failed" as const };
  });
}

function claimInteractiveApproval(
  draft: PrepDraftRecord,
  actorId: string,
  now: string,
  cutoff: string,
): Effect.Effect<ClaimedApproval | null, D1Failed, ApprovalStore> {
  return Effect.flatMap(ApprovalStore, store => store.claimInteractiveApproval({
    id: draft.id,
    raidId: draft.raidId,
    revision: draft.revision,
    approvalAttempt: draft.approvalAttempt,
    actorId,
    now,
    cutoff,
  })).pipe(
    Effect.map(raw => raw === null ? null : toClaimedApproval(toDraftRecord(raw))),
    Effect.catch(error => error.cause instanceof Error && isUniqueConstraintError(error.cause)
      ? Effect.succeed(null)
      : Effect.fail(error)),
  );
}

function reclaimStaleApproval(
  candidate: PrepDraftRecord,
  now: string,
  cutoff: string,
): Effect.Effect<ClaimedApproval | null, D1Failed, ApprovalStore> {
  if (candidate.approvedBy === null) return Effect.succeed(null);
  const approvedBy = candidate.approvedBy;

  return Effect.flatMap(ApprovalStore, store => store.reclaimStaleApproval({
    id: candidate.id,
    approvalAttempt: candidate.approvalAttempt,
    approvedBy,
    now,
    cutoff,
  })).pipe(Effect.map(raw => raw === null ? null : toClaimedApproval(toDraftRecord(raw))));
}

function settleMalformedPublishingDraft(
  candidate: PrepDraftRecord,
  now: string,
  cutoff: string,
): Effect.Effect<boolean, D1Failed, ApprovalStore | BotLogStore> {
  return Effect.gen(function* () {
    const nextStatus = candidate.body === null ? "failed" : "ready";

    const settled = yield* Effect.flatMap(ApprovalStore, store => store.settleMalformedPublishingDraft({
      id: candidate.id,
      approvalAttempt: candidate.approvalAttempt,
      nextStatus,
      now,
      cutoff,
    }));

    if (!settled) return false;

    const reason = candidate.body === null
      ? "its draft body is missing"
      : candidate.approvedBy === null
        ? "no approver was recorded"
        : "its draft revision changed";

    yield* logBotEvent(
      `prep-draft-approval-malformed:${candidate.id}:${candidate.approvalAttempt}`,
      `Prep draft approval for raid #${candidate.raidId} was set to ${nextStatus} during recovery because ${reason}.`,
      now,
    );

    return true;
  });
}

function executeClaimedApproval(
  env: PrepDraftApprovalEnv,
  claim: ClaimedApproval,
  now: string,
  transport: DiscordFetch,
  publish: PublishApprovedPrepBrief,
  mode: "interactive" | "recovery",
): Effect.Effect<ExecutionOutcome, D1Failed, PrepApprovalStores> {
  const reopenOrLost = (
    kind: "not_allowed" | "ineligible" | "raid_unavailable" | "invalid_draft" | "too_long" | "failed",
    logLine: string | null,
  ): Effect.Effect<ExecutionOutcome, D1Failed, ApprovalStore | BotLogStore> =>
    Effect.gen(function* () {
      const released = yield* (yield* ApprovalStore).releaseClaimToReady(claim, now);

      if (!released) return { kind: "lost_claim" as const, status: yield* currentDraftStatus(claim.id) };

      if (logLine !== null) {
        yield* logBotEvent(`prep-draft-approval-${kind}:${claim.id}:${claim.attempt}`, logLine, now);
      }

      return { kind };
    });

  const reopenWithReason = (
    kind: "not_allowed" | "ineligible" | "raid_unavailable" | "invalid_draft" | "too_long" | "failed",
    reason: string,
  ): Effect.Effect<ExecutionOutcome, D1Failed, ApprovalStore | BotLogStore> => reopenOrLost(
    kind,
    mode === "recovery" ? `Prep draft approval for raid #${claim.raidId} returned to ready because ${reason}.` : null,
  );

  return Effect.gen(function* () {
    if (!(yield* canDecidePrepDraft(claim.approvedBy))) {
      return yield* reopenWithReason("not_allowed", "the approver no longer holds Raid Lead or GM authority");
    }

    const eligibility = yield* checkDraftEligibility(claim);

    if (eligibility === "invalid") {
      return yield* reopenWithReason("invalid_draft", "its stored assignments are invalid");
    }

    if (eligibility === "ineligible") {
      return yield* reopenWithReason("ineligible", "the roster or away notices changed");
    }

    const raid = yield* (yield* ApprovalStore).readActiveRaid(claim.raidId);

    if (raid === null) {
      return yield* reopenWithReason("raid_unavailable", "the raid is cancelled or missing");
    }

    const plan = readStoredPlan(claim.bossPlans);

    if (plan === null) {
      return yield* reopenWithReason("invalid_draft", "its stored boss plans are invalid");
    }

    if (mode === "recovery" && claim.retries > MAX_JOB_ATTEMPTS) {
      return yield* reopenOrLost(
        "failed",
        `Prep draft approval for raid #${claim.raidId} returned to ready after ${MAX_JOB_ATTEMPTS} failed recovery attempts; check the prep channel before retrying.`,
      );
    }

    const content = isStructuredPlan(plan) ? renderPrepPlan(plan) : { body: claim.body, bossPlans: plan, overflow: 0 };

    if (content.overflow > 0) {
      return yield* reopenWithReason("too_long", "it is too long to post in full");
    }

    const { body, bossPlans } = content;

    const guardedTransport = guardDiscordFetch(transport, method =>
      assertClaimActive(claim, { checkEligibility: method !== "GET" }));

    const published = yield* assertClaimActive(claim, {}).pipe(
      Effect.andThen(publish(env, claim.approvedBy, raid, now, guardedTransport, {
        body,
        bossPlans,
        approval: {
          draftId: claim.id,
          raidId: claim.raidId,
          revision: claim.revision,
          attempt: claim.attempt,
          approvedBy: claim.approvedBy,
        },
      })),
      Effect.map(url => ({ ok: true as const, url })),
      Effect.catch(d1Error => Effect.gen(function* () {
        const error = d1Error.cause;

        if (error instanceof ApprovalAbort && error.name === "LostApprovalClaimError") {
          return { ok: false as const, outcome: { kind: "lost_claim" as const, status: yield* currentDraftStatus(claim.id) } };
        }

        if (error instanceof ApprovalAbort && error.name === "ApprovalAuthorityRevokedError") {
          return { ok: false as const, outcome: yield* reopenWithReason("not_allowed", "the approver no longer holds Raid Lead or GM authority") };
        }

        if (error instanceof ApprovalAbort && error.name === "ApprovalRaidUnavailableError") {
          return { ok: false as const, outcome: yield* reopenWithReason("raid_unavailable", "the raid is cancelled or missing") };
        }

        if (error instanceof ApprovalAbort && error.name === "ApprovalIneligibleError") {
          return { ok: false as const, outcome: yield* reopenWithReason("ineligible", "the roster or away notices changed") };
        }

        if (error instanceof ApprovalAbort && error.name === "ApprovalInvalidDraftError") {
          return { ok: false as const, outcome: yield* reopenWithReason("invalid_draft", "its stored assignments or boss plans are invalid") };
        }

        if (mode === "interactive") return { ok: false as const, outcome: yield* reopenOrLost("failed", null) };

        if (error instanceof Error && isUnconfirmedPostError(error)) {
          return {
            ok: false as const,
            outcome: yield* reopenOrLost(
              "failed",
              `Prep draft approval for raid #${claim.raidId} returned to ready because an earlier prep post could not be confirmed; review the prep channel before retrying.`,
            ),
          };
        }

        if (error instanceof DiscordHttpError && isDefiniteRefusalStatus(error.status)) {
          return {
            ok: false as const,
            outcome: yield* reopenOrLost(
              "failed",
              `Prep draft approval for raid #${claim.raidId} returned to ready after Discord refused the request (${error.status}).`,
            ),
          };
        }

        if (claim.retries >= MAX_JOB_ATTEMPTS) {
          return {
            ok: false as const,
            outcome: yield* reopenOrLost(
              "failed",
              `Prep draft approval for raid #${claim.raidId} returned to ready after ${MAX_JOB_ATTEMPTS} failed recovery attempts; check the prep channel before retrying.`,
            ),
          };
        }

        return { ok: false as const, outcome: { kind: "deferred" as const } };
      })),
    );

    if (!published.ok) return published.outcome;
    const { url } = published;

    if (url === null) {
      if (!(yield* canDecidePrepDraft(claim.approvedBy))) {
        return yield* reopenWithReason("not_allowed", "the approver no longer holds Raid Lead or GM authority");
      }

      return yield* reopenWithReason("failed", "the prep channel is unavailable");
    }

    const finalizeOutcome = yield* (yield* ApprovalStore).finalizeApproved(claim, now).pipe(
      Effect.flatMap(finalized => finalized
        ? Effect.succeed<ExecutionOutcome | null>(null)
        : Effect.map(currentDraftStatus(claim.id), status => ({ kind: "lost_claim" as const, status }))),
      Effect.catch(() => mode === "recovery"
        ? logBotEvent(
            `prep-draft-approval-finalize:${claim.id}:${claim.attempt}`,
            `Prep draft approval for raid #${claim.raidId} published, but recording the approved status failed; recovery will retry.`,
            now,
          ).pipe(Effect.as<ExecutionOutcome>({ kind: "deferred" }))
        : Effect.succeed<ExecutionOutcome>({ kind: "publish_unfinalized" })),
    );

    if (finalizeOutcome !== null) return finalizeOutcome;

    yield* closeDraftMessage(env, transport, claim, `Approved by <@${claim.approvedBy}>: ${url}`);

    return { kind: "approved" as const, url, approvedBy: claim.approvedBy };
  });
}

export function isPrepApprovalAbortError(error: Error): boolean {
  return error instanceof ApprovalAbort;
}

export function assertPrepDraftApprovalActive(
  ref: PrepDraftApprovalRef,
  options: { readonly allowNewerAttempt?: boolean } = {},
): Effect.Effect<void, D1Failed, ApprovalStore | PrepDraftStore | RaidStore> {
  return assertClaimActive({
    id: ref.draftId,
    raidId: ref.raidId,
    revision: ref.revision,
    approvedBy: ref.approvedBy,
    attempt: ref.attempt,
  }, { checkEligibility: true, allowNewerAttempt: options.allowNewerAttempt === true });
}

export function isPrepDraftApprovalActive(
  ref: PrepDraftApprovalRef,
  options: { readonly allowNewerAttempt?: boolean } = {},
): Effect.Effect<boolean, D1Failed, ApprovalStore | PrepDraftStore | RaidStore> {
  return assertPrepDraftApprovalActive(ref, options).pipe(
    Effect.as(true),
    Effect.catch(error => error.cause instanceof Error && isPrepApprovalAbortError(error.cause)
      ? Effect.succeed(false)
      : Effect.fail(error)),
  );
}

export function canDecidePrepDraft(actorId: string): Effect.Effect<boolean, D1Failed, ApprovalStore> {
  return Effect.flatMap(ApprovalStore, store => store.canDecide(actorId));
}

export function readPrepDraft(id: string): Effect.Effect<PrepDraftRecord | null, D1Failed, ApprovalStore> {
  return Effect.flatMap(ApprovalStore, store => store.readDraft(id)).pipe(
    Effect.map(raw => raw === null ? null : toDraftRecord(raw)),
  );
}

function editDraftMessage<R>(
  env: Pick<PrepDraftApprovalEnv, "DISCORD_BOT_TOKEN" | "DISCORD_RAID_LEADERSHIP_CHANNEL_ID">,
  transport: DiscordFetch<R>,
  messageId: string | null,
  update: PrepDraftMessageUpdate,
): Effect.Effect<void, never, R> {
  const channelId = env.DISCORD_RAID_LEADERSHIP_CHANNEL_ID;

  if (messageId === null || channelId === undefined) return Effect.void;

  return adminDiscord(env, transport, `/channels/${channelId}/messages/${messageId}`, "PATCH", { ...update, allowed_mentions: { parse: [] } }).pipe(
    Effect.asVoid,
    Effect.catch(failure => Effect.sync(() => {
      console.error(JSON.stringify({ event: "prep_draft_message_edit", outcome: "failure", status: failure instanceof AdminHttpError ? failure.status : null }));
    })),
  );
}

function closeDraftMessage<R>(
  env: Pick<PrepDraftApprovalEnv, "DISCORD_BOT_TOKEN" | "DISCORD_RAID_LEADERSHIP_CHANNEL_ID">,
  transport: DiscordFetch<R>,
  draft: { readonly raidId: number; readonly messageId: string | null },
  outcome: string,
): Effect.Effect<void, D1Failed, ApprovalStore | R> {
  return Effect.gen(function* () {
    const raid = yield* Effect.flatMap(ApprovalStore, store => store.readRaidHeader(draft.raidId));
    const header = raid === null ? "Draft by assistant" : draftHeader(raid.title, raid.starts_at);

    yield* editDraftMessage(env, transport, draft.messageId, { content: `${header}\n${outcome}`, components: [] });
  });
}

const DRAFT_BUTTONS: readonly (readonly [number, string, string])[] = [[3, "Approve", "pub"], [2, "Edit", "edit"], [4, "Discard", "discard"]];

export async function prepDraftButtons(id: string, revision: number, secret: string) {
  const buttons = await Promise.all(DRAFT_BUTTONS.map(async ([style, label, action]) => ({
    type: 2 as const,
    style,
    label,
    custom_id: await signCommandId("prep", action, action === "pub" ? `${id}_${revision.toString(36)}` : id, secret),
  })));

  return [{ type: 1 as const, components: buttons }];
}

type PrepDraftCardEnv = Pick<PrepDraftApprovalEnv, "DISCORD_BOT_TOKEN" | "DISCORD_RAID_LEADERSHIP_CHANNEL_ID" | "FORM_SECRET">;

export function refreshPrepDraftCard(
  env: PrepDraftCardEnv,
  transport: DiscordFetch,
  card: { readonly id: string; readonly revision: number; readonly messageId: string | null; readonly body: string },
): Effect.Effect<void, D1Failed> {
  return Effect.flatMap(
    tryD1("prep-draft.cardButtons", () => prepDraftButtons(card.id, card.revision, env.FORM_SECRET)),
    components => editDraftMessage(env, transport, card.messageId, { embeds: [{ description: card.body }], components }),
  );
}

export function savePrepDraftEdit(
  env: PrepDraftCardEnv,
  input: {
    readonly draft: PrepDraftRecord;
    readonly actorId: string;
    readonly plan: PrepPlan;
    readonly now: string;
    readonly transport: DiscordFetch;
  },
): Effect.Effect<PrepDraftEditOutcome, D1Failed, ApprovalStore> {
  return Effect.gen(function* () {
    const approval = yield* ApprovalStore;

    const { body, assignedMemberIds } = renderPrepPlan(input.plan);

    const saved = yield* approval.saveDraftEdit({
      id: input.draft.id,
      revision: input.draft.revision,
      actorId: input.actorId,
      body,
      bossPlans: JSON.stringify(input.plan),
      assignedMemberIds: JSON.stringify(assignedMemberIds),
      now: input.now,
    });

    if (!saved) {
      return { kind: yield* diagnoseReadyMutationFailure(input.draft, input.actorId) };
    }

    const nextRevision = input.draft.revision + 1;
    const stillCurrent = yield* approval.isDraftReadyAtRevision(input.draft.id, nextRevision);

    if (stillCurrent) {
      yield* refreshPrepDraftCard(env, input.transport, { id: input.draft.id, revision: nextRevision, messageId: input.draft.messageId, body });
    }

    return { kind: "saved" as const, revision: nextRevision };
  });
}

export function discardPrepDraft(
  env: Pick<PrepDraftApprovalEnv, "DISCORD_BOT_TOKEN" | "DISCORD_RAID_LEADERSHIP_CHANNEL_ID">,
  input: {
    readonly draft: PrepDraftRecord;
    readonly actorId: string;
    readonly now: string;
    readonly transport: DiscordFetch;
  },
): Effect.Effect<PrepDraftDiscardOutcome, D1Failed, ApprovalStore> {
  return Effect.gen(function* () {
    const discarded = yield* Effect.flatMap(ApprovalStore, store => store.discardDraft({
      id: input.draft.id,
      revision: input.draft.revision,
      actorId: input.actorId,
      now: input.now,
    }));

    if (!discarded) {
      return { kind: yield* diagnoseReadyMutationFailure(input.draft, input.actorId) };
    }

    yield* closeDraftMessage(env, input.transport, input.draft, `Discarded by <@${input.actorId}>.`);

    return { kind: "discarded" as const };
  });
}

export function approvePrepDraft(
  env: PrepDraftApprovalEnv,
  input: {
    readonly draft: PrepDraftRecord;
    readonly actorId: string;
    readonly now: string;
    readonly transport: DiscordFetch;
  },
  publish: PublishApprovedPrepBrief,
): Effect.Effect<PrepDraftApprovalOutcome, D1Failed, PrepApprovalStores> {
  let cutoff: string;

  try {
    cutoff = leaseCutoff(input.now);
  } catch (cause) {
    return failApproval("prep-draft-approval.approve", cause);
  }

  const { draft, actorId, now, transport } = input;

  if (draft.body === null) return Effect.succeed({ kind: "closed" });

  if (draft.status === "publishing") {
    if (!isTimestampStale(draft.approvalClaimedAt ?? draft.updatedAt, now)) {
      return Effect.succeed({ kind: "already_publishing" });
    }
  } else if (draft.status !== "ready") {
    return Effect.succeed({ kind: "closed" });
  }

  return Effect.gen(function* () {
    if (draft.status === "ready") {
      const eligibility = yield* checkDraftEligibility(draft);

      if (eligibility === "invalid") return { kind: "invalid_draft" as const };

      if (eligibility === "ineligible") return { kind: "ineligible" as const };
    }

    const claim = yield* claimInteractiveApproval(draft, actorId, now, cutoff);

    if (claim === null) return yield* diagnoseApprovalClaimFailure(draft, actorId);

    const outcome = yield* executeClaimedApproval(env, claim, now, transport, publish, "interactive");

    return outcome.kind === "deferred" ? { kind: "publish_unfinalized" as const } : outcome;
  });
}

export function recoverPrepDraftApprovals(
  env: PrepDraftApprovalEnv,
  now: string,
  publish: PublishApprovedPrepBrief,
  transport: DiscordFetch,
): Effect.Effect<PrepDraftApprovalRecoverySummary, D1Failed, PrepApprovalStores> {
  let cutoff: string;

  try {
    cutoff = leaseCutoff(now);
  } catch (cause) {
    return failApproval("prep-draft-approval.recover", cause);
  }

  return Effect.gen(function* () {
    const rows = yield* Effect.flatMap(ApprovalStore, store => store.listStalePublishingDrafts(cutoff, RECOVERY_BATCH_LIMIT));

    let approved = 0;
    let reopened = 0;
    let deferred = 0;
    let skipped = 0;

    for (const raw of rows) {
      const candidate = toDraftRecord(raw);

      if (candidate === null) {
        skipped += 1;
        continue;
      }

      yield* Effect.gen(function* () {
        if (candidate.body === null || candidate.approvedBy === null || candidate.approvalRevision !== candidate.revision) {
          const settled = yield* settleMalformedPublishingDraft(candidate, now, cutoff);

          if (settled) reopened += 1;
          else skipped += 1;

          return;
        }

        const claim = yield* reclaimStaleApproval(candidate, now, cutoff);

        if (claim === null) {
          skipped += 1;

          return;
        }

        const outcome = yield* executeClaimedApproval(env, claim, now, transport, publish, "recovery");

        Match.value(outcome).pipe(
          Match.discriminator("kind")("approved", () => { approved += 1; }),
          Match.discriminator("kind")("deferred", "publish_unfinalized", () => { deferred += 1; }),
          Match.discriminator("kind")("lost_claim", () => { skipped += 1; }),
          Match.discriminator("kind")("not_allowed", "ineligible", "raid_unavailable", "invalid_draft", "too_long", "failed", () => { reopened += 1; }),
          Match.exhaustive,
        );
      }).pipe(Effect.catch(() => Effect.sync(() => {
        deferred += 1;
      })));
    }

    return { scanned: rows.length, approved, reopened, deferred, skipped };
  });
}
