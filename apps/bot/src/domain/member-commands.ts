import * as Effect from "effect/Effect";
import { CraftStoreError } from "../stores/craft-store.ts";
import { D1Failed } from "../stores/d1.ts";
import type { Actor } from "../stores/jobs-store.ts";
import {
  MemberCommandStore,
  MemberCommandStoreError,
  parseRunLease,
  type AwayCalendarClaim,
  type AwayConfirmResult,
  type AwayDraftInput,
  type AwayDraftResult,
  type AwayListResult,
  type AwayRemoveClaimedOutcome,
  type AwayRemoveOutcome,
  type CharacterAddInput,
  type CharacterAddLeasedInput,
  type CharacterAddLeasedResult,
  type CharacterAddRunLease,
  type CharacterList,
  type CharacterMutationInput,
  type CharacterMutationResult,
  type CharacterSpecInput,
  type CharacterSpecLeasedInput,
  type CharacterSpecLeasedResult,
  type CharacterSpecResult,
  type CharacterSpecRunLease,
  type MemberProfile,
  type ProfileSettingsInput,
  type ProfileSettingsResult,
  type WhoAmIResult,
  type WriteObserver,
} from "../stores/member-command-store.ts";
import { isValidTimezone } from "../stores/member-policy.ts";
import { MemberKeyStoreError } from "../stores/member-key-store.ts";
import { RosterNameStoreError } from "../stores/roster-name-store.ts";

export const mapMemberCommandError = (error: D1Failed): D1Failed => {
  const { cause } = error;

  if (
    cause instanceof MemberCommandStoreError
    || cause instanceof CraftStoreError
    || cause instanceof MemberKeyStoreError
    || cause instanceof RosterNameStoreError
  ) {
    return new D1Failed({ operation: error.operation, cause: new Error(cause.message) });
  }

  return error;
};

const emptyActorError = (operation: string): Effect.Effect<never, D1Failed> =>
  Effect.fail(new D1Failed({ operation, cause: new Error("actor.member_id must not be empty") }));

const withStore = <A>(
  operation: string,
  actor: Actor,
  run: (store: typeof MemberCommandStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, MemberCommandStore> =>
  actor.member_id.length === 0
    ? emptyActorError(operation)
    : Effect.flatMap(MemberCommandStore, run).pipe(Effect.mapError(mapMemberCommandError));

export function characterAdd(actor: Actor, input: CharacterAddLeasedInput): Effect.Effect<CharacterAddLeasedResult, D1Failed, MemberCommandStore>;
export function characterAdd(actor: Actor, input: CharacterAddInput): Effect.Effect<CharacterMutationResult, D1Failed, MemberCommandStore>;
export function characterAdd(
  actor: Actor,
  input: CharacterAddInput & { readonly runLease?: CharacterAddRunLease | undefined },
): Effect.Effect<CharacterAddLeasedResult, D1Failed, MemberCommandStore> {
  if (actor.member_id.length === 0) return emptyActorError("member-command.characterAdd");

  if (input.runLease !== undefined && parseRunLease(input.runLease.runId, input.runLease) === null) {
    return Effect.succeed({ outcome: "lease_lost" });
  }

  return Effect.flatMap(MemberCommandStore, store => store.characterAdd(actor, input)).pipe(Effect.mapError(mapMemberCommandError));
}

export function characterSpecSet(actor: Actor, input: CharacterSpecLeasedInput): Effect.Effect<CharacterSpecLeasedResult, D1Failed, MemberCommandStore>;
export function characterSpecSet(actor: Actor, input: CharacterSpecInput): Effect.Effect<CharacterSpecResult, D1Failed, MemberCommandStore>;
export function characterSpecSet(
  actor: Actor,
  input: CharacterSpecInput & { readonly runLease?: CharacterSpecRunLease | undefined },
): Effect.Effect<CharacterSpecLeasedResult, D1Failed, MemberCommandStore> {
  if (actor.member_id.length === 0) return emptyActorError("member-command.characterSpecSet");

  if (parseRunLease(input.call.requestId, input.runLease) === null) {
    return Effect.succeed({ outcome: "lease_lost" });
  }

  return Effect.flatMap(MemberCommandStore, store => store.characterSpecSet(actor, input)).pipe(Effect.mapError(mapMemberCommandError));
}

export function awayRemove(actor: Actor, input: { readonly removalToken: string; readonly calendarClaim: AwayCalendarClaim }): Effect.Effect<AwayRemoveClaimedOutcome, D1Failed, MemberCommandStore>;
export function awayRemove(actor: Actor, input: { readonly removalToken: string }): Effect.Effect<AwayRemoveOutcome, D1Failed, MemberCommandStore>;
export function awayRemove(
  actor: Actor,
  input: { readonly removalToken: string; readonly calendarClaim?: AwayCalendarClaim | undefined },
): Effect.Effect<AwayRemoveClaimedOutcome, D1Failed, MemberCommandStore> {
  return withStore("member-command.awayRemove", actor, store => store.awayRemove(actor, input));
}

export const characterRemove = (
  actor: Actor,
  input: CharacterMutationInput,
): Effect.Effect<CharacterMutationResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.characterRemove", actor, store => store.characterRemove(actor, input));

export const characterMain = (
  actor: Actor,
  input: Parameters<typeof MemberCommandStore.Service.characterMain>[1],
): Effect.Effect<CharacterMutationResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.characterMain", actor, store => store.characterMain(actor, input));

export const characterList = (actor: Actor): Effect.Effect<CharacterList | null, D1Failed, MemberCommandStore> =>
  withStore("member-command.characterList", actor, store => store.characterList(actor));

export const memberProfile = (actor: Actor): Effect.Effect<MemberProfile | null, D1Failed, MemberCommandStore> =>
  withStore("member-command.profile", actor, store => store.profile(actor));

export const setProfileSettings = (
  actor: Actor,
  input: ProfileSettingsInput,
  observer?: WriteObserver,
): Effect.Effect<ProfileSettingsResult, D1Failed, MemberCommandStore> => {
  if (actor.member_id.length === 0) return emptyActorError("member-command.setProfileSettings");

  if (input.timezone === undefined && input.surveyOptIn === undefined && input.signupReminders === undefined) {
    return Effect.fail(new D1Failed({ operation: "member-command.setProfileSettings", cause: new Error("At least one profile setting must be supplied") }));
  }

  if (input.timezone !== undefined && !isValidTimezone(input.timezone)) {
    return Effect.succeed({ outcome: "invalid_timezone" });
  }

  return Effect.flatMap(MemberCommandStore, store => store.setProfileSettings(actor, input, observer)).pipe(Effect.mapError(mapMemberCommandError));
};

export const whoami = (
  actor: Actor,
  input: Parameters<MemberCommandStore["Service"]["whoami"]>[1],
): Effect.Effect<WhoAmIResult | null, D1Failed, MemberCommandStore> =>
  withStore("member-command.whoami", actor, store => store.whoami(actor, input));

export const awayCreate = (
  actor: Actor,
  input: AwayDraftInput,
): Effect.Effect<AwayDraftResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.awayCreate", actor, store => store.awayCreate(actor, input));

export const awayGet = (
  actor: Actor,
  input: Parameters<MemberCommandStore["Service"]["awayGet"]>[1],
): Effect.Effect<AwayDraftResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.awayGet", actor, store => store.awayGet(actor, input));

export const awayEdit = (
  actor: Actor,
  input: Parameters<MemberCommandStore["Service"]["awayEdit"]>[1],
): Effect.Effect<AwayDraftResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.awayEdit", actor, store => store.awayEdit(actor, input));

export const awayConfirm = (
  actor: Actor,
  input: Parameters<MemberCommandStore["Service"]["awayConfirm"]>[1],
): Effect.Effect<AwayConfirmResult, D1Failed, MemberCommandStore> =>
  withStore("member-command.awayConfirm", actor, store => store.awayConfirm(actor, input));

export const awayList = (
  actor: Actor,
  input: Parameters<MemberCommandStore["Service"]["awayList"]>[1],
): Effect.Effect<AwayListResult | null, D1Failed, MemberCommandStore> => {
  if (actor.member_id.trim().length === 0) return emptyActorError("member-command.awayList");

  return Effect.flatMap(MemberCommandStore, store => store.awayList(actor, input)).pipe(Effect.mapError(mapMemberCommandError));
};
