import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import { checkInput, InvalidInput, runEffect } from "./capabilities/contract.ts";
import {
  PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_NOT_MEMBER_MESSAGE,
  PROFILE_SETTINGS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
  ProfileSettingsAccess,
  ProfileSettingsCommitUnknown,
  ProfileSettingsDenied,
  ProfileSettingsEvidenceUnavailable,
  ProfileSettingsRequest,
  profileSettings,
  profileSettingsContract,
  profileSettingsFields,
  profileSettingsTimezoneRefusal,
  type AuthorizedProfileSettings,
  type ProfileSettingsFailure,
  type ProfileSettingsOutput,
  type ProfileSettingsSource,
  type TogglePreference,
} from "./capabilities/profile-settings.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import { type D1Failed } from "./stores/d1.ts";
import { failureOutcome } from "./store-effects.ts";
import type { Actor } from "./stores/jobs-store.ts";
import { MemberCommandStore, type WriteObserver } from "./stores/member-command-store.ts";

export interface ProfileSettingsActionRequest {
  readonly memberId: string;
  readonly source: ProfileSettingsSource;
  readonly timezone?: string | undefined;
  readonly surveys?: TogglePreference | undefined;
  readonly signupReminders?: TogglePreference | undefined;
}

export type ProfileSettingsActionOutcome =
  | { readonly kind: "applied"; readonly decision: ProfileSettingsOutput }
  | { readonly kind: "refused"; readonly decision: Extract<ProfileSettingsFailure, { readonly outcome: "refused" }> }
  | { readonly kind: "unavailable_evidence"; readonly decision: Extract<ProfileSettingsFailure, { readonly outcome: "unavailable_evidence" }>; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: Extract<ProfileSettingsFailure, { readonly outcome: "unknown_commit" }>; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

type ProfileQueryRunner = <A>(program: Effect.Effect<A, D1Failed, MemberCommandStore>) => Effect.Effect<A, D1Failed>;

const makeServices = (
  request: ProfileSettingsActionRequest,
  runQuery: ProfileQueryRunner,
  onFailure: (error: D1Failed) => void,
) => {
  const authorize = (): Effect.Effect<AuthorizedProfileSettings, ProfileSettingsDenied | ProfileSettingsEvidenceUnavailable> => {
    if (request.memberId.trim() === "") {
      return Effect.die(new Error("Profile settings actor memberId must not be empty."));
    }

    const actor: Actor = { member_id: request.memberId };

    return runQuery(Effect.flatMap(MemberCommandStore, store => store.profile(actor))).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);
        onFailure(error);

        return Effect.fail(new ProfileSettingsEvidenceUnavailable({
          reason: "access",
          message: PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE,
        }));
      }),
      Effect.flatMap((profile): Effect.Effect<AuthorizedProfileSettings, ProfileSettingsDenied> => {
        if (profile === null) {
          return Effect.fail(new ProfileSettingsDenied({
            status: 403,
            reason: "not_member",
            message: PROFILE_SETTINGS_NOT_MEMBER_MESSAGE,
          }));
        }

        return Effect.succeed({
          memberId: request.memberId,
          save: saveRequest => Effect.suspend(() => {
            let dispatched = false;

            const observer: WriteObserver = {
              onDispatch: () => { dispatched = true; },
            };

            return runQuery(Effect.flatMap(MemberCommandStore, store => store.setProfileSettings(actor, saveRequest, observer))).pipe(
              Effect.catch((error): Effect.Effect<never, ProfileSettingsEvidenceUnavailable | ProfileSettingsCommitUnknown> => {
                const lease = findLeaseLost(error);

                if (lease !== null) return Effect.die(lease);
                onFailure(error);

                if (!dispatched) {
                  return Effect.fail(new ProfileSettingsEvidenceUnavailable({
                    reason: "prepare",
                    message: PROFILE_SETTINGS_UNAVAILABLE_MESSAGE,
                  }));
                }

                return Effect.fail(new ProfileSettingsCommitUnknown({
                  message: PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
                }));
              }),
            );
          }),
        });
      }),
    );
  };

  return Context.make(ProfileSettingsRequest, { source: request.source }).pipe(
    Context.add(ProfileSettingsAccess, { authorize }),
  );
};

const toOutcome = (
  result: Result.Result<ProfileSettingsOutput, ProfileSettingsFailure | InvalidInput>,
  captured: D1Failed | undefined,
): ProfileSettingsActionOutcome => {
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

  const cause = captured?.cause === undefined ? undefined : captured;

  if (decision.outcome === "unavailable_evidence") {
    return failureOutcome("unavailable_evidence", decision, cause);
  }

  return failureOutcome("unknown_commit", decision, cause);
};

const decodeProfileSettings = Schema.decodeUnknownResult(profileSettingsContract.input);

export const runProfileSettings = (
  request: ProfileSettingsActionRequest,
): Effect.Effect<ProfileSettingsActionOutcome, never, MemberCommandStore> => {
  const fields = profileSettingsFields(request);
  const invalid = checkInput(profileSettingsContract, fields);

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  const checked = decodeProfileSettings(fields, profileSettingsContract.decodeOptions);

  if (Result.isSuccess(checked)) {
    const refusal = profileSettingsTimezoneRefusal(checked.success, request.source);

    if (refusal !== null) return Effect.succeed({ kind: "refused", decision: refusal });
  }

  return Effect.gen(function* () {
    const store = yield* MemberCommandStore;
    let captured: D1Failed | undefined;

    const services = makeServices(
      request,
      program => program.pipe(Effect.provideService(MemberCommandStore, store), Effect.mapError(mapMemberCommandError)),
      error => { captured = error; },
    );

    const result = yield* Effect.result(runEffect(profileSettings, fields, services));

    return toOutcome(result, captured);
  });
};
