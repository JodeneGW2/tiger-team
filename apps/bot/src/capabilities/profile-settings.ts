import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProfileSettingsInput as OwnerProfileSettingsInput, ProfileSettingsResult } from "../stores/member-command-store.ts";
import { isValidTimezone } from "../stores/member-policy.ts";
import { type Capability, defineContract, strictFields } from "./contract.ts";
import { PlainJsonInput, trimmedCodePoints } from "./effect-parameters.ts";

const PROFILE_SETTINGS_DESCRIPTION = "Validate and save the caller's time zone, survey, and signup reminder preferences together through one durable owner.";

export const PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE = "That is not a time zone name. Use a name like America/Chicago. Nothing was changed.";

export const PROFILE_SETTINGS_NOT_MEMBER_MESSAGE = "Only active members have settings. Nothing was changed.";

export const PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE = "Settings access could not be checked. Nothing was changed. Try again.";

export const PROFILE_SETTINGS_UNAVAILABLE_MESSAGE = "Settings could not be saved. Nothing was changed. Try again.";

export const PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE = "Your settings update could not be confirmed. Check your profile before trying again.";

export const PROFILE_SETTINGS_SOURCES = ["chat", "discord"] as const;

export const ProfileSettingsSource = Schema.Literals(PROFILE_SETTINGS_SOURCES);

export type ProfileSettingsSource = typeof ProfileSettingsSource.Type;

export const TOGGLE_PREFERENCES = ["on", "off"] as const;

export const TogglePreference = Schema.Literals(TOGGLE_PREFERENCES);

export type TogglePreference = typeof TogglePreference.Type;

const ProfileSettingsFields = Schema.Struct({
  timezone: Schema.optional(trimmedCodePoints(0, 64)),
  surveys: Schema.optional(TogglePreference),
  signupReminders: Schema.optional(TogglePreference),
}).check(Schema.makeFilter(
  value => value.timezone !== undefined || value.surveys !== undefined || value.signupReminders !== undefined,
));

export const ProfileSettingsInput = PlainJsonInput.pipe(
  Schema.decodeTo(ProfileSettingsFields),
);

export type ProfileSettingsInput = typeof ProfileSettingsInput.Type;

export type ProfileSettingsPatch =
  | { readonly timezone: string; readonly surveys?: TogglePreference | undefined; readonly signupReminders?: TogglePreference | undefined }
  | { readonly timezone?: undefined; readonly surveys: TogglePreference; readonly signupReminders?: TogglePreference | undefined }
  | { readonly timezone?: undefined; readonly surveys?: undefined; readonly signupReminders: TogglePreference };

const UpdatedFields = Schema.Struct({
  timezone: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  surveys: Schema.optionalKey(TogglePreference),
  signupReminders: Schema.optionalKey(TogglePreference),
});

export const ProfileSettingsOutput = Schema.Struct({
  outcome: Schema.Literal("saved"),
  source: ProfileSettingsSource,
  updated: UpdatedFields,
  timezone: Schema.NullOr(Schema.String),
  surveys: TogglePreference,
  signupReminders: TogglePreference,
});

export type ProfileSettingsOutput = typeof ProfileSettingsOutput.Type;

export const ProfileSettingsRefusalStatus = Schema.Literals([400, 403]);

export type ProfileSettingsRefusalStatus = typeof ProfileSettingsRefusalStatus.Type;

export const ProfileSettingsRefusalReason = Schema.Literals(["invalid_timezone", "not_member"]);

export type ProfileSettingsRefusalReason = typeof ProfileSettingsRefusalReason.Type;

export const ProfileSettingsUnavailableReason = Schema.Literals(["access", "prepare"]);

export type ProfileSettingsUnavailableReason = typeof ProfileSettingsUnavailableReason.Type;

export const RefusedProfileSettings = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: ProfileSettingsSource,
  reason: ProfileSettingsRefusalReason,
  status: ProfileSettingsRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceProfileSettings = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: ProfileSettingsSource,
  reason: ProfileSettingsUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitProfileSettings = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  source: ProfileSettingsSource,
  message: Schema.String,
});

export const ProfileSettingsFailure = Schema.Union([
  RefusedProfileSettings,
  UnavailableEvidenceProfileSettings,
  UnknownCommitProfileSettings,
]);

export type ProfileSettingsFailure = typeof ProfileSettingsFailure.Type;

export interface ProfileSettingsAccessRequest {
  readonly source: ProfileSettingsSource;
}

export interface AuthorizedProfileSettings {
  readonly memberId: string;
  readonly save: (
    request: OwnerProfileSettingsInput,
  ) => Effect.Effect<ProfileSettingsResult, ProfileSettingsCommitUnknown | ProfileSettingsEvidenceUnavailable>;
}

export class ProfileSettingsDenied extends Schema.TaggedError<ProfileSettingsDenied>()("ProfileSettingsDenied", {
  status: ProfileSettingsRefusalStatus,
  reason: ProfileSettingsRefusalReason,
  message: Schema.String,
}) {}

export class ProfileSettingsEvidenceUnavailable extends Schema.TaggedError<ProfileSettingsEvidenceUnavailable>()("ProfileSettingsEvidenceUnavailable", {
  reason: ProfileSettingsUnavailableReason,
  message: Schema.String,
}) {}

export class ProfileSettingsCommitUnknown extends Schema.TaggedError<ProfileSettingsCommitUnknown>()("ProfileSettingsCommitUnknown", {
  message: Schema.Literal(PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE),
}) {}

export class ProfileSettingsRequest extends Context.Service<ProfileSettingsRequest, {
  readonly source: ProfileSettingsSource;
}>()("tiger/capabilities/ProfileSettingsRequest") {}

export class ProfileSettingsAccess extends Context.Service<ProfileSettingsAccess, {
  readonly authorize: (
    request: ProfileSettingsAccessRequest,
  ) => Effect.Effect<AuthorizedProfileSettings, ProfileSettingsDenied | ProfileSettingsEvidenceUnavailable>;
}>()("tiger/capabilities/ProfileSettingsAccess") {}

export type ProfileSettingsServices = ProfileSettingsRequest | ProfileSettingsAccess;

export const profileSettingsContract = defineContract({
  name: "profile_settings",
  description: PROFILE_SETTINGS_DESCRIPTION,
  input: ProfileSettingsInput,
  decodeOptions: strictFields,
  output: ProfileSettingsOutput,
  failure: ProfileSettingsFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function toOwnerInput(input: ProfileSettingsInput): OwnerProfileSettingsInput | null {
  const signupReminders = input.signupReminders === undefined ? {} : { signupReminders: input.signupReminders === "on" };

  if (input.timezone !== undefined) {
    return input.surveys === undefined
      ? { timezone: input.timezone, ...signupReminders }
      : { timezone: input.timezone, surveyOptIn: input.surveys === "on", ...signupReminders };
  }

  if (input.surveys !== undefined) {
    return { surveyOptIn: input.surveys === "on", ...signupReminders };
  }

  if (input.signupReminders !== undefined) {
    return { signupReminders: input.signupReminders === "on" };
  }

  return null;
}

interface MutableProfileSettingsFields {
  timezone?: string;
  surveys?: TogglePreference;
  signupReminders?: TogglePreference;
}

export function profileSettingsFields(input: ProfileSettingsInput): typeof UpdatedFields.Type {
  const fields: MutableProfileSettingsFields = {};

  if (input.timezone !== undefined) fields.timezone = input.timezone;

  if (input.surveys !== undefined) fields.surveys = input.surveys;

  if (input.signupReminders !== undefined) fields.signupReminders = input.signupReminders;

  return fields;
}

function refuse(
  source: ProfileSettingsSource,
  status: ProfileSettingsRefusalStatus,
  reason: ProfileSettingsRefusalReason,
  message: string,
): Effect.Effect<never, ProfileSettingsFailure> {
  return Effect.fail<ProfileSettingsFailure>({ outcome: "refused", source, reason, status, message });
}

function failUnavailable(
  source: ProfileSettingsSource,
  reason: ProfileSettingsUnavailableReason,
  message: string,
): Effect.Effect<never, ProfileSettingsFailure> {
  return Effect.fail<ProfileSettingsFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

function failUnknownCommit(
  source: ProfileSettingsSource,
  message: string,
): Effect.Effect<never, ProfileSettingsFailure> {
  return Effect.fail<ProfileSettingsFailure>({ outcome: "unknown_commit", source, message });
}

export function profileSettingsTimezoneRefusal(input: ProfileSettingsInput, source: ProfileSettingsSource): Extract<ProfileSettingsFailure, { readonly outcome: "refused" }> | null {
  if (input.timezone !== undefined && !isValidTimezone(input.timezone)) {
    return { outcome: "refused", source, reason: "invalid_timezone", status: 400, message: PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE };
  }

  return null;
}

export const profileSettings: Capability<typeof profileSettingsContract, ProfileSettingsServices> = {
  contract: profileSettingsContract,
  handler: input => Effect.gen(function* () {
    const { source } = yield* ProfileSettingsRequest;
    const { authorize } = yield* ProfileSettingsAccess;
    const ownerInput = toOwnerInput(input);

    if (ownerInput === null) {
      return yield* Effect.die(new Error("Profile settings input must include timezone, surveys, or signupReminders."));
    }

    if (input.timezone !== undefined && !isValidTimezone(input.timezone)) {
      return yield* refuse(source, 400, "invalid_timezone", PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE);
    }

    const authorized = yield* authorize({ source }).pipe(Effect.catchTags({
      ProfileSettingsDenied: denied => refuse(source, denied.status, denied.reason, denied.message),
      ProfileSettingsEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    }));

    if (authorized.memberId.trim() === "") {
      return yield* Effect.die(new Error("Authorization returned an empty memberId."));
    }

    const saved = yield* authorized.save(ownerInput).pipe(Effect.catchTags({
      ProfileSettingsEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
      ProfileSettingsCommitUnknown: unknown => failUnknownCommit(source, unknown.message),
    }));

    return yield* Match.value(saved).pipe(
      Match.discriminatorsExhaustive("outcome")({
        saved: current => Effect.succeed({
          outcome: "saved" as const,
          source,
          updated: profileSettingsFields(input),
          timezone: current.timezone,
          surveys: current.surveyOptIn ? "on" as const : "off" as const,
          signupReminders: current.signupReminders ? "on" as const : "off" as const,
        }),
        invalid_timezone: () => refuse(source, 400, "invalid_timezone", PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE),
        not_member: () => refuse(source, 403, "not_member", PROFILE_SETTINGS_NOT_MEMBER_MESSAGE),
      }),
    );
  }),
};
