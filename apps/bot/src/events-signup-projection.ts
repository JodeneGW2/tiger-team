import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { nonNegativeInt, positiveInt, strictFields } from "@tiger/core/schema";
import { D1Failed } from "./stores/d1.ts";
import { EventProjectionStore } from "./stores/event-projection-store.ts";
import type { PendingSignupCharacter, PendingSignupWithdrawal } from "./events-signup-owner.ts";
import type { DischargedWithdrawalOutcome } from "@tiger/core/lifecycle/signup-obligation";

export interface SignupObligationStore {
  listPendingSignupObligations(limit?: number): readonly PendingSignupWithdrawal[];
  memberDecisionSeq(memberId: string): number | null;
  dischargeSignupObligation(decisionSeq: number, released: boolean): DischargedWithdrawalOutcome | null;
}

export interface SignupCharacterStore {
  listPendingSignupCharacters(limit?: number, afterSeq?: number): readonly PendingSignupCharacter[];
  memberDecisionSeq(memberId: string): number | null;
  clearSignupCharacter(decisionSeq: number): boolean;
}

export interface SignupCharacterProjection {
  readonly eventId: string;
  readonly raidId: number;
  readonly memberId: string;
  readonly characterId: number;
  readonly optionId: string;
  readonly status: "confirmed" | "waiting";
  readonly version: number;
  readonly decisionSeq: number | undefined;
  readonly now: string;
  readonly seenConfirmedProposals: readonly string[];
}

export interface ProjectedSignupCharacter {
  readonly updated: boolean;
}

export interface DrainSignupCharactersOptions {
  readonly syncedVersion?: number | undefined;
  readonly shouldAbort?: (() => boolean) | undefined;
  readonly isEventClosed?: (() => boolean) | undefined;
  readonly batchLimit?: number | undefined;
}

export interface ProjectWithdrawalOptions {
  readonly superseded: boolean;
}

export interface ProjectedWithdrawal {
  readonly released: boolean;
}

const DEFAULT_BATCH_LIMIT = 100;

const MISSING_EVIDENCE_TABLE = /no such table:\s*raid_withdrawals/iu;

const decodeRaidRow = Schema.decodeUnknownSync(Schema.Struct({
  id: positiveInt,
  is_optional: Schema.Literals([0, 1]),
  starts_at: Schema.String,
}), strictFields);

const decodeSignupRow = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.String,
  event_decision_seq: Schema.NullOr(positiveInt),
}), strictFields);

const decodeEvidenceRow = Schema.decodeUnknownSync(Schema.Struct({
  event_decision_seq: Schema.NullOr(positiveInt),
}), strictFields);

const decodeCharacterRaidRow = Schema.decodeUnknownSync(Schema.Struct({
  status: Schema.String,
  event_version: Schema.NullOr(nonNegativeInt),
}), strictFields);

function isMissingEvidenceTable(error: D1Failed): boolean {
  return error.cause instanceof Error && MISSING_EVIDENCE_TABLE.test(error.cause.message);
}

function readEvidenceSeq(raidId: number, memberId: string): Effect.Effect<number | null, D1Failed, EventProjectionStore> {
  return Effect.flatMap(EventProjectionStore, store => store.readEvidenceRow(raidId, memberId)).pipe(
    Effect.map(raw => raw === null ? null : decodeEvidenceRow(raw).event_decision_seq),
    Effect.catch(error => isMissingEvidenceTable(error) ? Effect.succeed(null) : Effect.fail(error)),
  );
}

function writeWithdrawalEvidenceOnce(raidId: number, obligation: PendingSignupWithdrawal): Effect.Effect<void, D1Failed, EventProjectionStore> {
  if (obligation.source === null) return Effect.void;
  const source = obligation.source;

  return Effect.gen(function*() {
    const existingSeq = yield* readEvidenceSeq(raidId, obligation.memberId);

    if (existingSeq !== null && existingSeq >= obligation.decisionSeq) return;
    const store = yield* EventProjectionStore;

    yield* store.upsertWithdrawalEvidence(
      source,
      obligation.decisionSeq,
      raidId,
      obligation.memberId,
      obligation.decidedAt,
    ).pipe(
      Effect.catch(error => isMissingEvidenceTable(error) ? Effect.void : Effect.fail(error)),
    );
  });
}

export function projectSignupWithdrawal(
  obligation: PendingSignupWithdrawal,
  options: ProjectWithdrawalOptions,
): Effect.Effect<ProjectedWithdrawal, D1Failed, EventProjectionStore> {
  return Effect.gen(function*() {
    const store = yield* EventProjectionStore;
    const rawRaid = yield* store.readPlannedRaid(obligation.eventId);

    if (rawRaid === null) return { released: false };
    const raid = decodeRaidRow(rawRaid);
    const rawSignup = yield* store.readSignup(raid.id, obligation.memberId);
    const current = rawSignup === null ? null : decodeSignupRow(rawSignup);

    if (options.superseded || current !== null && current.event_decision_seq !== null && current.event_decision_seq > obligation.decisionSeq) {
      const appliedToSignup = current !== null && current.event_decision_seq === obligation.decisionSeq && current.state === "out";
      const evidenceSeq = appliedToSignup ? obligation.decisionSeq : yield* readEvidenceSeq(raid.id, obligation.memberId);

      return { released: appliedToSignup || evidenceSeq === obligation.decisionSeq };
    }

    if (current !== null && current.event_decision_seq === obligation.decisionSeq) {
      const released = current.state === "out";

      if (released || obligation.hadPlace) yield* writeWithdrawalEvidenceOnce(raid.id, obligation);

      return { released };
    }

    let released = false;

    if (current !== null) {
      released = yield* store.withdrawExistingSignup(
        obligation.decidedAt,
        obligation.decisionSeq,
        raid.id,
        obligation.memberId,
        obligation.hadPlace,
        obligation.joinedAt,
      );
    } else if (obligation.hadPlace) {
      released = yield* store.insertWithdrawalWithPlace(
        obligation.decidedAt,
        obligation.decisionSeq,
        obligation.memberId,
        raid.id,
      );
    } else if (
      obligation.source !== "command"
      && (obligation.source === "reminder" || !(obligation.eventOptional ?? raid.is_optional === 1))
      && Date.parse(obligation.decidedAt) < Date.parse(raid.starts_at)
    ) {
      released = yield* store.insertOptionalWithdrawal(
        obligation.decidedAt,
        obligation.decisionSeq,
        obligation.memberId,
        raid.id,
      );
    }

    if (released || obligation.hadPlace) {
      yield* writeWithdrawalEvidenceOnce(raid.id, obligation);
      yield* store.upsertAwayResponse(raid.id, obligation.memberId, obligation.decisionSeq, obligation.source ?? "withdraw", obligation.decidedAt);
    }

    return { released };
  });
}

export function drainPendingSignupObligations(
  store: SignupObligationStore,
  onDischarged?: (decisionSeq: number, outcome: DischargedWithdrawalOutcome) => void,
  batchLimit = DEFAULT_BATCH_LIMIT,
): Effect.Effect<number, D1Failed, EventProjectionStore> {
  let first: readonly PendingSignupWithdrawal[];

  try {
    first = store.listPendingSignupObligations(batchLimit);
  } catch (cause) {
    return Effect.fail(new D1Failed({ operation: "event-projection.drainPendingSignupObligations", cause }));
  }

  if (first.length === 0) return Effect.succeed(0);

  return Effect.gen(function*() {
    let drained = 0;
    let pending = first;

    for (;;) {
      for (const obligation of pending) {
        const latestSeq = store.memberDecisionSeq(obligation.memberId);
        const superseded = latestSeq !== null && latestSeq > obligation.decisionSeq;
        const { released } = yield* projectSignupWithdrawal(obligation, { superseded });
        const outcome = store.dischargeSignupObligation(obligation.decisionSeq, released);

        if (outcome !== null) {
          drained += 1;
          onDischarged?.(obligation.decisionSeq, outcome);
        }
      }

      if (pending.length < batchLimit) return drained;
      pending = store.listPendingSignupObligations(batchLimit);

      if (pending.length === 0) return drained;
    }
  });
}

export function projectSignupCharacter(
  projection: SignupCharacterProjection,
): Effect.Effect<ProjectedSignupCharacter, D1Failed, EventProjectionStore> {
  return Effect.gen(function*() {
    const store = yield* EventProjectionStore;
    const decisionSeq = projection.decisionSeq;

    if (decisionSeq === undefined) {
      const place = `${projection.optionId}:${projection.status}`;

      const updated = yield* store.updateCharacterUnsequenced(
        projection.characterId,
        projection.raidId,
        projection.memberId,
        place,
        projection.eventId,
        projection.version,
      );

      return { updated };
    }

    const updated = yield* store.updateCharacterSequenced(
      projection.characterId,
      decisionSeq,
      projection.raidId,
      projection.memberId,
      `${projection.optionId}:confirmed`,
      `${projection.optionId}:waiting`,
      projection.eventId,
      projection.version,
      projection.now,
      JSON.stringify(projection.seenConfirmedProposals),
    );

    return { updated };
  });
}

function isRaidSyncBehind(
  raidId: number,
  eventId: string,
  eventVersion: number,
): Effect.Effect<boolean, D1Failed, EventProjectionStore> {
  return Effect.flatMap(EventProjectionStore, store => store.readCharacterRaid(raidId, eventId)).pipe(
    Effect.map(rawRaid => {
      if (rawRaid === null) return false;
      const raid = decodeCharacterRaidRow(rawRaid);

      return raid.status === "planned" && (raid.event_version === null || raid.event_version < eventVersion);
    }),
  );
}

type CharacterDrainPause =
  | { readonly done: true; readonly drained: number }
  | {
    readonly done: false;
    readonly drained: number;
    readonly afterSeq: number;
    readonly pending: readonly PendingSignupCharacter[];
    readonly index: number;
    readonly work: PendingSignupCharacter;
  };

function advanceLocalCharacters(
  store: SignupCharacterStore,
  options: DrainSignupCharactersOptions,
  batchLimit: number,
  initial: { drained: number; afterSeq: number; pending: readonly PendingSignupCharacter[] | undefined; index: number },
): CharacterDrainPause {
  let { drained, afterSeq, pending, index } = initial;

  for (;;) {
    if (pending === undefined) {
      if (options.shouldAbort?.() === true) return { done: true, drained };
      pending = store.listPendingSignupCharacters(batchLimit, afterSeq);
      index = 0;

      if (pending.length === 0) return { done: true, drained };
    }

    while (index < pending.length) {
      if (options.shouldAbort?.() === true) return { done: true, drained };
      const work = pending[index];
      index += 1;

      if (work === undefined) continue;
      afterSeq = work.decisionSeq;
      const latestSeq = store.memberDecisionSeq(work.memberId);
      const superseded = latestSeq !== null && latestSeq > work.decisionSeq;

      if (superseded || options.isEventClosed?.() === true) {
        if (store.clearSignupCharacter(work.decisionSeq)) drained += 1;
        continue;
      }

      if (options.syncedVersion !== undefined && work.eventVersion > options.syncedVersion) continue;

      return { done: false, drained, afterSeq, pending, index, work };
    }

    if (pending.length < batchLimit) return { done: true, drained };
    pending = undefined;
  }
}

export function drainPendingSignupCharacters(
  store: SignupCharacterStore,
  options: DrainSignupCharactersOptions = {},
): Effect.Effect<number, D1Failed, EventProjectionStore> {
  const batchLimit = options.batchLimit ?? DEFAULT_BATCH_LIMIT;
  let first: CharacterDrainPause;

  try {
    first = advanceLocalCharacters(store, options, batchLimit, { drained: 0, afterSeq: 0, pending: undefined, index: 0 });
  } catch (cause) {
    return Effect.fail(new D1Failed({ operation: "event-projection.drainPendingSignupCharacters", cause }));
  }

  if (first.done) return Effect.succeed(first.drained);

  return Effect.gen(function*() {
    let step: CharacterDrainPause = first;

    while (!step.done) {
      const { work } = step;
      let { drained } = step;

      const { updated } = yield* projectSignupCharacter({
        eventId: work.eventId,
        raidId: work.raidId,
        memberId: work.memberId,
        characterId: work.characterId,
        optionId: work.optionId,
        status: work.status,
        version: work.eventVersion,
        decisionSeq: work.decisionSeq,
        now: work.decidedAt,
        seenConfirmedProposals: work.seenConfirmedProposals,
      });

      if (updated || !(yield* isRaidSyncBehind(work.raidId, work.eventId, work.eventVersion))) {
        if (store.clearSignupCharacter(work.decisionSeq)) drained += 1;
      }

      step = advanceLocalCharacters(store, options, batchLimit, {
        drained,
        afterSeq: step.afterSeq,
        pending: step.pending,
        index: step.index,
      });
    }

    return step.drained;
  });
}
