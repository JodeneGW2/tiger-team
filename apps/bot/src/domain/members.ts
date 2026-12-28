import * as Effect from "effect/Effect";
import { D1Failed } from "../stores/d1.ts";
import type { Actor } from "../stores/jobs-store.ts";
import {
  MembershipStore,
  MembershipStoreError,
  precheckSetRank,
  validateGuildTimeOffQuery,
  type GuildTimeOffQuery,
  type GuildTimeOffReadResult,
  type RankTarget,
  type SetCrewOutcome,
  type SetRankInput,
  type SetRankOutcome,
} from "../stores/membership-store.ts";

const mapMembershipError = (error: D1Failed): D1Failed =>
  error.cause instanceof MembershipStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

export const readRankTarget = (memberId: string): Effect.Effect<RankTarget | null, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.readRankTarget(memberId)).pipe(Effect.mapError(mapMembershipError));

export const readMemberDisplayName = (memberId: string): Effect.Effect<string | null, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.readMemberDisplayName(memberId)).pipe(Effect.mapError(mapMembershipError));

export const readMemberFounding = (memberId: string): Effect.Effect<boolean, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.readMemberFounding(memberId)).pipe(Effect.mapError(mapMembershipError));

export const isActiveMember = (memberId: string): Effect.Effect<boolean, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.isActiveMember(memberId)).pipe(Effect.mapError(mapMembershipError));

export const isServingOfficer = (memberId: string): Effect.Effect<boolean, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.isServingOfficer(memberId)).pipe(Effect.mapError(mapMembershipError));

export const readGuildTimeOff = (
  actor: Actor,
  input: GuildTimeOffQuery,
): Effect.Effect<GuildTimeOffReadResult, D1Failed, MembershipStore> => {
  const invalid = validateGuildTimeOffQuery(actor, input);

  if (invalid !== null) {
    return Effect.fail(new D1Failed({ operation: "membership.readGuildTimeOff", cause: new Error(invalid) }));
  }

  return Effect.flatMap(MembershipStore, store => store.readGuildTimeOff(actor, input)).pipe(Effect.mapError(mapMembershipError));
};

export const setRank = (
  actor: Actor,
  input: SetRankInput,
): Effect.Effect<SetRankOutcome, D1Failed, MembershipStore> => {
  const check = precheckSetRank(actor, input);

  if (check.kind === "error") {
    return Effect.fail(new D1Failed({ operation: "membership.setRank", cause: new Error(check.message) }));
  }

  if (check.kind === "outcome") return Effect.succeed(check.outcome);

  return Effect.flatMap(MembershipStore, store => store.setRank(actor, input)).pipe(Effect.mapError(mapMembershipError));
};

export const setCrew = (
  actor: Actor,
  input: Parameters<MembershipStore["Service"]["setCrew"]>[1],
): Effect.Effect<SetCrewOutcome, D1Failed, MembershipStore> =>
  Effect.flatMap(MembershipStore, store => store.setCrew(actor, input)).pipe(Effect.mapError(mapMembershipError));
