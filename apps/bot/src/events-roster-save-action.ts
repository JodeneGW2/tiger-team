import type { Seat } from "./capabilities/roster-seat.ts";
import { failureCode, recoverEffectVoid } from "./background-failures.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { isServingOfficer } from "./domain/members.ts";
import { buildRosterProposal, readRaid, setRosterProposalCardIntentState } from "./domain/raid-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";
import type { MembershipStore } from "./stores/membership-store.ts";
import type { RaidCommandStore } from "./stores/raid-command-store.ts";
import type { RaidStore, RaidCommandRecord, RaidRosterProposal } from "./stores/raid-store.ts";
import type { RosterCardStore } from "./stores/roster-card-store.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  CHANNEL_UNAVAILABLE_MESSAGE,
  OFFICER_ONLY_MESSAGE,
  PROPOSAL_CHANGED_MESSAGE,
  RosterSaveAccess,
  RosterSaveCommitUnknown,
  RosterSaveDenied,
  RosterSaveEvidenceUnavailable,
  RosterSaveNotificationIncomplete,
  RosterSaveRequest,
  UPCOMING_RAID_MESSAGE,
  rosterSave,
  type AuthorizedRosterSave,
  type PreparedRosterSave,
  type RosterSaveBuildRequest,
  type RosterSaveBuildResult,
  type RosterSaveFailure,
  type RosterSaveLineup,
  type RosterSaveNotification,
  type RosterSaveOutput,
  type RosterSaveSource,
} from "./capabilities/roster-save.ts";
import type { EventActor } from "./events-access.ts";
import { ensureRosterProposalCardQueued, rosterProposalCard } from "./raid-commands.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { rosterChannel } from "./roster-reminders.ts";

const RAID_COMMAND_JOB_PREFIX = "raid-command:";

type RosterSaveQueue = Pick<RaidJobEnv["JOBS"], "send">;

export type RosterSaveEnv = Parameters<typeof rosterChannel>[0] & {
  readonly JOBS?: RosterSaveQueue | undefined;
  readonly FORM_SECRET?: string | undefined;
};

export interface VerifiedRosterSave {
  readonly actor: EventActor;
  readonly raid: RaidCommandRecord;
}

export type RosterSaveTargetResult =
  | { readonly kind: "ok"; readonly verified: VerifiedRosterSave }
  | { readonly kind: "denied"; readonly error: RosterSaveDenied }
  | { readonly kind: "unavailable"; readonly error: RosterSaveEvidenceUnavailable; readonly failure: string };

export interface RosterSaveActionRequest {
  readonly actor: EventActor;
  readonly verified?: VerifiedRosterSave;
  readonly raidId: number;
  readonly idempotencyKey: string;
  readonly revision: string;
  readonly seats: readonly Seat[];
  readonly source: RosterSaveSource;
  readonly now: string;
  readonly readLineup: (raid: RaidCommandRecord, localDate: string, now: string) => Effect.Effect<RosterSaveLineup, D1Failed>;
}

export type RosterSaveActionOutcome =
  | { readonly kind: "applied"; readonly decision: RosterSaveOutput }
  | { readonly kind: "refused"; readonly decision: Extract<RosterSaveFailure, { readonly outcome: "refused" }> }
  | { readonly kind: "unavailable_evidence"; readonly decision: Extract<RosterSaveFailure, { readonly outcome: "unavailable_evidence" }>; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: Extract<RosterSaveFailure, { readonly outcome: "unknown_commit" }>; readonly cause?: D1Failed }
  | { readonly kind: "saved_incomplete_notification"; readonly decision: Extract<RosterSaveFailure, { readonly outcome: "saved_incomplete_notification" }>; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

type LoadedRosterSaveTarget =
  | { readonly kind: "ok"; readonly verified: VerifiedRosterSave }
  | { readonly kind: "denied"; readonly error: RosterSaveDenied }
  | { readonly kind: "unavailable"; readonly error: RosterSaveEvidenceUnavailable; readonly cause: D1Failed };

export type RosterSaveTargetStores = MembershipStore | RaidStore;

export type RosterSaveStores = JobsStore | MembershipStore | RaidCommandStore | RaidStore | RosterCardStore;

const catchNonLease = <A, E, R>(
  program: Effect.Effect<A, D1Failed, R>,
  onCause: (failure: D1Failed) => E,
): Effect.Effect<A, E, R> =>
  program.pipe(Effect.catch(error => {
    const lease = findLeaseLost(error);

    return lease !== null ? Effect.die(lease) : Effect.fail(onCause(error));
  }));

function loadTarget(
  actor: EventActor,
  raidId: number | null,
  now: string,
): Effect.Effect<LoadedRosterSaveTarget, never, RosterSaveTargetStores> {
  if (actor.canManageRosters !== true) {
    return Effect.succeed({
      kind: "denied",
      error: new RosterSaveDenied({ status: 403, reason: "not_allowed", message: OFFICER_ONLY_MESSAGE }),
    });
  }

  return Effect.gen(function* () {
    const officer = yield* Effect.result(catchNonLease(isServingOfficer(actor.memberId), error => error));

    if (Result.isFailure(officer)) {
      return {
        kind: "unavailable",
        error: new RosterSaveEvidenceUnavailable({
          reason: "access",
          message: "Officer access could not be checked. Try again.",
        }),
        cause: officer.failure,
      };
    }

    if (!officer.success) {
      return {
        kind: "denied",
        error: new RosterSaveDenied({ status: 403, reason: "not_allowed", message: OFFICER_ONLY_MESSAGE }),
      };
    }

    if (raidId === null) {
      return {
        kind: "denied",
        error: new RosterSaveDenied({ status: 404, reason: "not_found", message: UPCOMING_RAID_MESSAGE }),
      };
    }

    const nowMs = Date.parse(now);

    if (!Number.isFinite(nowMs)) {
      return yield* Effect.die(new Error("Request time is not a valid timestamp."));
    }

    const loadedRaid = yield* Effect.result(catchNonLease(readRaid(raidId), error => error));

    if (Result.isFailure(loadedRaid)) {
      return {
        kind: "unavailable",
        error: new RosterSaveEvidenceUnavailable({
          reason: "read",
          message: "The raid could not be read. Try again.",
        }),
        cause: loadedRaid.failure,
      };
    }

    const raid = loadedRaid.success;
    const startsAtMs = raid === null ? Number.NaN : Date.parse(raid.starts_at);

    if (raid === null || raid.status !== "planned" || !Number.isFinite(startsAtMs) || startsAtMs <= nowMs) {
      return {
        kind: "denied",
        error: new RosterSaveDenied({ status: 404, reason: "not_found", message: UPCOMING_RAID_MESSAGE }),
      };
    }

    return { kind: "ok", verified: { actor, raid } };
  });
}

export function loadRosterSaveTarget(
  actor: EventActor,
  raidId: number | null,
  now: string,
): Effect.Effect<RosterSaveTargetResult, never, RosterSaveTargetStores> {
  if (actor.canManageRosters !== true) {
    return Effect.succeed({
      kind: "denied",
      error: new RosterSaveDenied({ status: 403, reason: "not_allowed", message: OFFICER_ONLY_MESSAGE }),
    });
  }

  return Effect.map(loadTarget(actor, raidId, now), loaded =>
    loaded.kind === "unavailable" ? { kind: "unavailable", error: loaded.error, failure: failureCode(loaded.cause.cause) } : loaded);
}

export function runRosterSave(
  env: RosterSaveEnv,
  request: RosterSaveActionRequest,
): Effect.Effect<RosterSaveActionOutcome, never, RosterSaveStores> {
  return Effect.gen(function* () {
    const storeContext = yield* Effect.context<RosterSaveStores>();
    const provide = <A, E>(program: Effect.Effect<A, E, RosterSaveStores>) => program.pipe(Effect.provideContext(storeContext));
    let failure: D1Failed | undefined;

    function notifySavedProposal(
      queue: RosterSaveQueue,
      channelId: string,
      secret: string,
      proposal: RaidRosterProposal,
      raid: RaidCommandRecord,
      actorId: string,
      now: string,
    ): Effect.Effect<RosterSaveNotification, RosterSaveNotificationIncomplete> {
      return Effect.gen(function* () {
        const card = yield* provide(catchNonLease(
          rosterProposalCard(proposal, raid, actorId, now, secret, 0),
          error => {
            failure = error;

            return new RosterSaveNotificationIncomplete({
              reason: "card_unavailable",
              status: 503,
              message: "Proposal saved, but the officer channel card could not be built. Try again.",
            });
          },
        ));

        if (card === null) {
          yield* provide(recoverEffectVoid(
            "events_roster_save_recovery",
            "mark_proposal_card_skipped",
            catchNonLease(
              setRosterProposalCardIntentState(proposal.id, "skipped", now, undefined, 0),
              () => undefined,
            ),
          ));

          return yield* Effect.fail(new RosterSaveNotificationIncomplete({
            reason: "proposal_changed",
            status: 409,
            message: PROPOSAL_CHANGED_MESSAGE,
          }));
        }

        const jobId = RAID_COMMAND_JOB_PREFIX + card.key;

        const queued = yield* provide(catchNonLease(
          ensureRosterProposalCardQueued(queue, proposal.id, jobId, channelId, card.payload, now),
          error => {
            failure = error;

            return new RosterSaveNotificationIncomplete({
              reason: "queue_unavailable",
              status: 503,
              message: "Proposal saved, but the officer channel card could not be queued. Try again.",
              jobId,
            });
          },
        ));

        if (queued === "failed") {
          return yield* Effect.fail(new RosterSaveNotificationIncomplete({
            reason: "notification_failed",
            status: 503,
            message: "Proposal saved, but the officer channel card failed to deliver.",
            jobId,
          }));
        }

        return { jobId, notification: queued };
      });
    }

    function bindAuthorized(verified: VerifiedRosterSave): AuthorizedRosterSave {
      const { actor, raid } = verified;

      return {
        actor,
        raid,
        prepare: prepareRequest => Effect.gen(function* () {
          const channelId = rosterChannel(env);
          const queue = env.JOBS;

          if (queue === undefined || channelId === null) {
            return yield* Effect.fail(new RosterSaveEvidenceUnavailable({
              reason: "channel",
              message: CHANNEL_UNAVAILABLE_MESSAGE,
            }));
          }

          const secret = env.FORM_SECRET;

          if (secret === undefined || secret === "") {
            return yield* Effect.fail(new RosterSaveEvidenceUnavailable({
              reason: "binding",
              message: "The roster save configuration is unavailable.",
            }));
          }

          const lineup = yield* catchNonLease(request.readLineup(raid, prepareRequest.localDate, prepareRequest.now), error => {
            failure = error;

            return new RosterSaveEvidenceUnavailable({
              reason: "read",
              message: "The roster could not be read. Try again.",
            });
          });

          const save = (buildRequest: RosterSaveBuildRequest): Effect.Effect<RosterSaveBuildResult, RosterSaveCommitUnknown> =>
            provide(catchNonLease(
              buildRosterProposal({ member_id: actor.memberId }, {
                raidId: raid.id,
                proposalId: buildRequest.proposalId,
                localDate: buildRequest.localDate,
                now: buildRequest.now,
                seats: buildRequest.seats,
                expectedDraft: buildRequest.expectedDraft,
                expiresAt: buildRequest.expiresAt,
                cardChannelId: channelId,
              }),
              error => {
                failure = error;

                return new RosterSaveCommitUnknown({
                  message: "The roster save could not be confirmed. Try again.",
                });
              },
            )).pipe(Effect.map((built): RosterSaveBuildResult => {
              if (built.kind !== "created" && built.kind !== "existing") {
                return built;
              }

              return {
                kind: built.kind,
                proposal: built.proposal,
                notify: () => notifySavedProposal(queue, channelId, secret, built.proposal, raid, actor.memberId, buildRequest.now),
              };
            }));

          const prepared: PreparedRosterSave = {
            ...lineup,
            channelId,
            save,
          };

          return prepared;
        }),
      };
    }

    const services = Context.make(RosterSaveRequest, { source: request.source }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(RosterSaveAccess, {
        authorize: authRequest => {
          if (request.verified !== undefined) {
            if (request.verified.actor.memberId !== request.actor.memberId || request.verified.raid.id !== authRequest.raidId) {
              return Effect.die(new Error("Verified roster save target does not match the request."));
            }

            return Effect.succeed(bindAuthorized(request.verified));
          }

          return provide(loadTarget(request.actor, authRequest.raidId, authRequest.now)).pipe(
            Effect.flatMap((loaded): Effect.Effect<AuthorizedRosterSave, RosterSaveDenied | RosterSaveEvidenceUnavailable> => {
              if (loaded.kind === "denied") return Effect.fail(loaded.error);

              if (loaded.kind === "unavailable") {
                failure = loaded.cause;

                return Effect.fail(loaded.error);
              }

              return Effect.succeed(bindAuthorized(loaded.verified));
            }),
          );
        },
      }),
    );

    const result = yield* Effect.result(runEffect(rosterSave, {
      raidId: request.raidId,
      idempotencyKey: request.idempotencyKey,
      revision: request.revision,
      seats: request.seats,
    }, services));

    if (Result.isSuccess(result)) {
      return { kind: "applied", decision: result.success };
    }

    const decision = result.failure;

    if (decision instanceof InvalidInput) {
      return { kind: "invalid", error: decision };
    }

    if (decision.outcome === "refused") {
      return { kind: "refused", decision };
    }

    const withCause = failure === undefined ? {} : { cause: failure };

    if (decision.outcome === "unavailable_evidence") return { kind: "unavailable_evidence", decision, ...withCause };

    if (decision.outcome === "unknown_commit") return { kind: "unknown_commit", decision, ...withCause };

    return { kind: "saved_incomplete_notification", decision, ...withCause };
  });
}
