import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { PlanCharacter, PlanSaveInput, PlanSaveOutcome, PlanView, ProfessionReport, ProfessionReportRead } from "../stores/profession-store.ts";
import {
  parsePlanChoices,
  PRIMARY_PROFESSIONS,
  SECONDARY_PROFESSIONS,
  UNDECIDED,
  COVERAGE_MINIMUM,
  MAX_PRIMARY,
  PLAN_STATUSES,
  type ChoiceProblem,
} from "../stores/profession-policy.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import { Refusal, RequestTime, defineContract, implement, lazyValue, strictFields } from "./contract.ts";
import { jsonInputWithMessage, orderParameters, strictParameters } from "./effect-parameters.ts";
import { parseArguments, type Call } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const Character = Schema.Struct({
  id: Schema.Int, name: Schema.String, className: Schema.String, spec: Schema.String, isMain: Schema.Boolean, hasPlan: Schema.Boolean,
});

const Plan = Schema.Struct({
  primary: Schema.Array(Schema.String), secondary: Schema.Array(Schema.String), status: Schema.Literals(["tentative", "confirmed"]),
  flexible: Schema.Boolean, revision: Schema.Int, updatedAt: Schema.String,
});

const Gap = Schema.Struct({ name: Schema.String, display_name: Schema.String, isMain: Schema.Boolean });

const Count = Schema.Struct({
  code: Schema.String, label: Schema.String, slot: Schema.Literals(["primary", "secondary"]), mains: Schema.Int, characters: Schema.Int,
});

const ProfessionReportSchema = Schema.Struct({
  plannedCharacters: Schema.Int, plannedMains: Schema.Int, undecidedCharacters: Schema.Int,
  flexibleCharacters: Schema.Int, mainsWithoutPlan: Schema.Int,
  missingMainPlans: Schema.Array(Gap), undecidedPlans: Schema.Array(Gap),
  counts: Schema.Array(Count), shortages: Schema.Array(Count),
});

export const GuildProfessionsWireOutput = Schema.Struct({
  basis: Schema.String, coverageMinimumMains: Schema.Int, plannedCharacters: Schema.Int, plannedMains: Schema.Int,
  undecidedCharacters: Schema.Int, flexibleCharacters: Schema.Int, mainsWithoutPlan: Schema.Int,
  missingMainPlans: Schema.Array(Gap), undecidedPlans: Schema.Array(Gap), counts: Schema.Array(Count), shortages: Schema.Array(Count),
});

const GUILD_PROFESSIONS_DESCRIPTION = "Read guild profession counts, coverage and named missing or undecided plans. For current guild members. Uses saved tentative and confirmed plans. Returns every profession, mains and all active characters including alts, missingMainPlans and undecidedPlans with character and guild display names, and shortages. Counts are character plans, not unique people or live game skills.";

export const GUILD_PROFESSIONS_BASIS = "Saved profession plans, including tentative and confirmed choices.";

export const GUILD_PROFESSIONS_INVALID_MESSAGE = "Guild profession totals take no arguments.";

export const GUILD_PROFESSIONS_DENIED_MESSAGE = "Only current guild members can read guild profession totals.";

export const GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE = "Guild profession plans are unavailable. Try again.";

const GuildProfessionsFields = Schema.Record(Schema.String, Schema.Never);

export const GuildProfessionsInput = jsonInputWithMessage(GuildProfessionsFields, GUILD_PROFESSIONS_INVALID_MESSAGE);

export const EmptyGuildProfessions = Schema.Struct({
  outcome: Schema.Literal("empty"),
  basis: Schema.String,
  coverageMinimumMains: Schema.Int,
  report: ProfessionReportSchema,
});

export const LoadedGuildProfessions = Schema.Struct({
  outcome: Schema.Literal("loaded"),
  basis: Schema.String,
  coverageMinimumMains: Schema.Int,
  report: ProfessionReportSchema,
});

export const GuildProfessionsOutput = Schema.Union([LoadedGuildProfessions, EmptyGuildProfessions]);

export type GuildProfessionsOutput = typeof GuildProfessionsOutput.Type;

export const RefusedGuildProfessions = Schema.Struct({
  outcome: Schema.Literal("refused"),
  reason: Schema.Literal("not_member"),
  status: Schema.Literal(403),
  message: Schema.String,
});

export const UnavailableEvidenceGuildProfessions = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  reason: Schema.Literal("read"),
  message: Schema.String,
});

export const GuildProfessionsFailure = Schema.Union([RefusedGuildProfessions, UnavailableEvidenceGuildProfessions]);

export type GuildProfessionsFailure = typeof GuildProfessionsFailure.Type;

export class GuildProfessionsEvidenceUnavailable extends Schema.TaggedError<GuildProfessionsEvidenceUnavailable>()("GuildProfessionsEvidenceUnavailable", {
  message: Schema.Literal(GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE),
}) {}

export type GuildProfessionsReader = () => Effect.Effect<ProfessionReportRead, GuildProfessionsEvidenceUnavailable>;

export class GuildProfessionsAccess extends Context.Service<GuildProfessionsAccess, {
  readonly read: GuildProfessionsReader;
}>()("tiger/capabilities/GuildProfessionsAccess") {}

export type GuildProfessionsReply = ProfessionReport & {
  readonly basis: string;
  readonly coverageMinimumMains: number;
};

export type GuildProfessionsWireReply = GuildProfessionsReply | { readonly error: string };

const MY_PROFESSIONS_DESCRIPTION = "Read your own active character's profession plan before any update. With no characterId, select the unique active main; if ambiguous, ask the member to choose from characters. Returns owned characters, plan, revision and readToken. Officers have no extra access.";

const UPDATE_MY_PROFESSIONS_DESCRIPTION = "Save only your own profession plan after my_professions in this run. Requires its characterId, revision and readToken. Supplied lists replace whole slots; omitted fields stay unchanged. New plans require primary, secondary, status and flexible: ask for missing answers. Never invent preferences. Only created or updated means a committed save. A stale result means read again and check before retrying. To reverse a save, read and save the previous choices with the new revision.";

export const PROFESSIONS_NOT_CONFIGURED_MESSAGE = "Profession tools are not configured. No changes were made.";

export const MY_PROFESSIONS_INVALID_MESSAGE = "Give an optional characterId only.";

export const MY_PROFESSIONS_CHOOSE_MESSAGE = "Choose an active character. No unique main was found.";

export const MY_PROFESSIONS_UNKNOWN_CHARACTER_MESSAGE = "This character is not on your active character list.";

export const MY_PROFESSIONS_UNAVAILABLE_MESSAGE = "Your profession plan is unavailable. Try again.";

export const UPDATE_MY_PROFESSIONS_INVALID_MESSAGE = "Invalid profession update. No changes were made.";

export const UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE = "Read this character's plan in this run before updating. No changes were made.";

export const UPDATE_MY_PROFESSIONS_UNKNOWN_CHARACTER_MESSAGE = "This character is not on your active character list. No changes were made.";

export const UPDATE_MY_PROFESSIONS_REPLAY_CONFLICT_MESSAGE = "This call ID has different arguments or a different caller. Use a new call ID.";

export const UPDATE_MY_PROFESSIONS_STALE_MESSAGE = "The plan changed. Read it again before updating. No changes were made.";

export const UPDATE_MY_PROFESSIONS_NEEDS_ANSWERS_MESSAGE = "Ask for the missing primary, secondary, plan status, or willingness to switch. No changes were made.";

export const UPDATE_MY_PROFESSIONS_INVALID_CHOICES_MESSAGE = "Invalid profession choices. No changes were made.";

export const UPDATE_MY_PROFESSIONS_NO_CHANGES_MESSAGE = "Give at least one field to change. No changes were made.";

export const UPDATE_MY_PROFESSIONS_NOT_SAVED_MESSAGE = "The plan was not saved. Read it again before updating.";

export const UPDATE_MY_PROFESSIONS_ACCESS_UNAVAILABLE_MESSAGE = "Profession plan access could not be checked. No changes were made. Try again.";

export const UPDATE_MY_PROFESSIONS_UNAVAILABLE_MESSAGE = "Profession plan could not be saved. No changes were made. Try again.";

export const UPDATE_MY_PROFESSIONS_UNKNOWN_COMMIT_MESSAGE = "Your profession plan update could not be confirmed. Check your plan before trying again.";

export const MY_PROFESSIONS_SOURCES = ["chat", "discord"] as const;

export const MyProfessionsSource = Schema.Literals(MY_PROFESSIONS_SOURCES);

export type MyProfessionsSource = typeof MyProfessionsSource.Type;

const CharacterId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999_999 }))
  .annotate({ description: "An owned active character ID from my_professions." });

const Revision = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999 }))
  .annotate({ description: "The exact revision returned by my_professions; 0 means no saved plan." });

const ReadToken = Schema.String.check(Schema.isMaxCodePoints(100))
  .annotate({ description: "The signed read receipt from my_professions in this run." });

const primaryStrings = Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PRIMARY)));

const secondaryStrings = Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(SECONDARY_PROFESSIONS.length)));

const planStatusField = Schema.optionalKey(Schema.Literals(PLAN_STATUSES)
  .annotate({ description: "Omit to keep the saved answer. Ask the member if no plan exists." }));

const flexibleField = Schema.optionalKey(Schema.Boolean
  .annotate({ description: "Would switch for guild coverage. Omit to keep the saved answer. Ask if no plan exists." }));

const MyProfessionsFields = Schema.Struct({
  characterId: Schema.optionalKey(CharacterId),
});

const planChoices = {
  primary: primaryStrings,
  secondary: secondaryStrings,
  status: planStatusField,
  flexible: flexibleField,
};

const UpdateMyProfessionsToolFields = Schema.Struct({
  characterId: CharacterId,
  revision: Revision,
  readToken: ReadToken,
  ...planChoices,
});

const ProfessionPlanUpdateFields = Schema.Struct({
  characterId: CharacterId,
  revision: Revision,
  ...planChoices,
});

export type UpdateMyProfessionsToolInput = typeof UpdateMyProfessionsToolFields.Type;

const primaryCodes = [...PRIMARY_PROFESSIONS.map(option => option.code), UNDECIDED];

const secondaryCodes = SECONDARY_PROFESSIONS.map(option => option.code);

const UpdateMyProfessionsParameters = Schema.Struct({
  characterId: CharacterId,
  revision: Revision,
  readToken: ReadToken,
  primary: Schema.optionalKey(Schema.Array(Schema.Literals(primaryCodes))
    .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PRIMARY), Schema.isUnique())
    .annotate({ description: "Replace the complete primary list. Omit to keep it. Undecided fills an unchosen slot." })),
  secondary: Schema.optionalKey(Schema.Array(Schema.Literals(secondaryCodes))
    .check(Schema.isMaxLength(SECONDARY_PROFESSIONS.length), Schema.isUnique())
    .annotate({ description: "Replace the complete secondary list. [] removes all. Omit to keep it. For no First Aid with Cooking and Fishing, send only cooking and fishing." })),
  status: planStatusField,
  flexible: flexibleField,
});

export const MyProfessionsInput = jsonInputWithMessage(MyProfessionsFields, MY_PROFESSIONS_INVALID_MESSAGE);

export const UpdateMyProfessionsInput = jsonInputWithMessage(ProfessionPlanUpdateFields, UPDATE_MY_PROFESSIONS_INVALID_MESSAGE);

const MyProfessionsWireOutput = Schema.Struct({
  character: Character,
  plan: Schema.NullOr(Plan),
  characters: Schema.Array(Character),
  revision: Schema.Int,
  readToken: Schema.String,
});

export const SavedProfessionPlanWire = Schema.Struct({
  outcome: Schema.Literals(["created", "updated"]),
  character: Character,
  plan: Plan,
});

export type SavedProfessionPlanPayload = typeof SavedProfessionPlanWire.Type;

export const LoadedMyProfessions = Schema.Struct({
  outcome: Schema.Literal("loaded"),
  source: MyProfessionsSource,
  character: Character,
  plan: Schema.NullOr(Plan),
  characters: Schema.Array(Character),
  revision: Schema.Int,
});

export const ChooseCharacterMyProfessions = Schema.Struct({
  outcome: Schema.Literal("choose_character"),
  source: MyProfessionsSource,
  characters: Schema.Array(Character),
  message: Schema.String,
});

export const MyProfessionsOutput = Schema.Union([LoadedMyProfessions, ChooseCharacterMyProfessions]);

export type MyProfessionsOutput = typeof MyProfessionsOutput.Type;

export const MyProfessionsRefusalReason = Schema.Literals(["not_configured", "unknown_character"]);

export type MyProfessionsRefusalReason = typeof MyProfessionsRefusalReason.Type;

export const MyProfessionsRefusalStatus = Schema.Literals([404, 503]);

export type MyProfessionsRefusalStatus = typeof MyProfessionsRefusalStatus.Type;

export const RefusedMyProfessions = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: MyProfessionsSource,
  reason: MyProfessionsRefusalReason,
  status: MyProfessionsRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceMyProfessions = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: MyProfessionsSource,
  reason: Schema.Literal("read"),
  message: Schema.String,
});

export const MyProfessionsFailure = Schema.Union([RefusedMyProfessions, UnavailableEvidenceMyProfessions]);

export type MyProfessionsFailure = typeof MyProfessionsFailure.Type;

export class MyProfessionsDenied extends Schema.TaggedError<MyProfessionsDenied>()("MyProfessionsDenied", {
  status: MyProfessionsRefusalStatus,
  reason: MyProfessionsRefusalReason,
  message: Schema.String,
}) {}

export class MyProfessionsEvidenceUnavailable extends Schema.TaggedError<MyProfessionsEvidenceUnavailable>()("MyProfessionsEvidenceUnavailable", {
  reason: Schema.Literal("read"),
  message: Schema.String,
}) {}

export interface MyProfessionsAccessRequest {
  readonly source: MyProfessionsSource;
}

export interface AuthorizedMyProfessions {
  readonly memberId: string;
  readonly characters: () => Effect.Effect<readonly PlanCharacter[], MyProfessionsEvidenceUnavailable>;
  readonly view: (id: number) => Effect.Effect<PlanView | null, MyProfessionsEvidenceUnavailable>;
}

export class MyProfessionsRequest extends Context.Service<MyProfessionsRequest, {
  readonly source: MyProfessionsSource;
}>()("tiger/capabilities/MyProfessionsRequest") {}

export class MyProfessionsAccess extends Context.Service<MyProfessionsAccess, {
  readonly authorize: (
    request: MyProfessionsAccessRequest,
  ) => Effect.Effect<AuthorizedMyProfessions, MyProfessionsDenied | MyProfessionsEvidenceUnavailable>;
}>()("tiger/capabilities/MyProfessionsAccess") {}

export const UpdateMyProfessionsOutput = Schema.Struct({
  outcome: Schema.Literals(["created", "updated"]),
  source: MyProfessionsSource,
  character: Character,
  plan: Plan,
  replayed: Schema.Boolean,
});

export type UpdateMyProfessionsOutput = typeof UpdateMyProfessionsOutput.Type;

export const UpdateMyProfessionsRefusalReason = Schema.Literals([
  "not_configured",
  "read_token_required",
  "unknown_character",
  "replay_conflict",
  "stale",
  "needs_answers",
  "invalid_primary",
  "invalid_secondary",
  "invalid_status",
  "invalid_flexible",
  "no_changes",
  "save_stale",
  "save_unknown_character",
  "save_invalid_choices",
]);

export type UpdateMyProfessionsRefusalReason = typeof UpdateMyProfessionsRefusalReason.Type;

export const UpdateMyProfessionsRefusalStatus = Schema.Literals([400, 403, 404, 409, 503]);

export type UpdateMyProfessionsRefusalStatus = typeof UpdateMyProfessionsRefusalStatus.Type;

export const UpdateMyProfessionsUnavailableReason = Schema.Literals(["access", "read", "replay", "prepare"]);

export type UpdateMyProfessionsUnavailableReason = typeof UpdateMyProfessionsUnavailableReason.Type;

export const RefusedUpdateMyProfessions = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: MyProfessionsSource,
  reason: UpdateMyProfessionsRefusalReason,
  status: UpdateMyProfessionsRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceUpdateMyProfessions = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: MyProfessionsSource,
  reason: UpdateMyProfessionsUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitUpdateMyProfessions = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  source: MyProfessionsSource,
  message: Schema.String,
});

export const UpdateMyProfessionsFailure = Schema.Union([
  RefusedUpdateMyProfessions,
  UnavailableEvidenceUpdateMyProfessions,
  UnknownCommitUpdateMyProfessions,
]);

export type UpdateMyProfessionsFailure = typeof UpdateMyProfessionsFailure.Type;

export type ProfessionPlanReplay =
  | { readonly status: "none" }
  | { readonly status: "conflict" }
  | { readonly status: "replayed"; readonly saved: SavedProfessionPlanPayload };

export class UpdateMyProfessionsDenied extends Schema.TaggedError<UpdateMyProfessionsDenied>()("UpdateMyProfessionsDenied", {
  status: UpdateMyProfessionsRefusalStatus,
  reason: UpdateMyProfessionsRefusalReason,
  message: Schema.String,
}) {}

export class UpdateMyProfessionsEvidenceUnavailable extends Schema.TaggedError<UpdateMyProfessionsEvidenceUnavailable>()("UpdateMyProfessionsEvidenceUnavailable", {
  reason: UpdateMyProfessionsUnavailableReason,
  message: Schema.String,
}) {}

export class UpdateMyProfessionsCommitUnknown extends Schema.TaggedError<UpdateMyProfessionsCommitUnknown>()("UpdateMyProfessionsCommitUnknown", {
  message: Schema.Literal(UPDATE_MY_PROFESSIONS_UNKNOWN_COMMIT_MESSAGE),
}) {}

export interface UpdateMyProfessionsAccessRequest {
  readonly source: MyProfessionsSource;
  readonly characterId: number;
  readonly revision: number;
}

export interface AuthorizedUpdateMyProfessions {
  readonly memberId: string;
  readonly view: () => Effect.Effect<PlanView | null, UpdateMyProfessionsEvidenceUnavailable>;
  readonly replay: () => Effect.Effect<ProfessionPlanReplay, UpdateMyProfessionsEvidenceUnavailable>;
  readonly save: (
    update: Omit<PlanSaveInput, "toolCall">,
    receiptResult: string,
  ) => Effect.Effect<PlanSaveOutcome, UpdateMyProfessionsEvidenceUnavailable | UpdateMyProfessionsCommitUnknown>;
}

export class UpdateMyProfessionsRequest extends Context.Service<UpdateMyProfessionsRequest, {
  readonly source: MyProfessionsSource;
}>()("tiger/capabilities/UpdateMyProfessionsRequest") {}

export class UpdateMyProfessionsAccess extends Context.Service<UpdateMyProfessionsAccess, {
  readonly authorize: (
    request: UpdateMyProfessionsAccessRequest,
  ) => Effect.Effect<AuthorizedUpdateMyProfessions, UpdateMyProfessionsDenied | UpdateMyProfessionsEvidenceUnavailable>;
}>()("tiger/capabilities/UpdateMyProfessionsAccess") {}

const guildProfessionsParameters = lazyValue((): JsonSchema.JsonSchema => strictParameters(GuildProfessionsFields));

export const guildProfessionsContract = defineContract({
  name: "guild_professions",
  description: GUILD_PROFESSIONS_DESCRIPTION,
  access: AGENT_TOOLS.guild_professions,
  get parameters(): JsonSchema.JsonSchema {
    return guildProfessionsParameters();
  },
  input: GuildProfessionsInput,
  decodeOptions: strictFields,
  output: GuildProfessionsOutput,
  failure: GuildProfessionsFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

export const guildProfessions = implement(guildProfessionsContract, () => Effect.gen(function*() {
  const { read } = yield* GuildProfessionsAccess;

  const result = yield* read().pipe(Effect.catchTag("GuildProfessionsEvidenceUnavailable", missing =>
    Effect.fail<GuildProfessionsFailure>({ outcome: "unavailable_evidence", reason: "read", message: missing.message }),
  ));

  if (result.status === "denied") {
    return yield* Effect.fail<GuildProfessionsFailure>({
      outcome: "refused", reason: "not_member", status: 403, message: GUILD_PROFESSIONS_DENIED_MESSAGE,
    });
  }

  return {
    outcome: result.report.plannedCharacters === 0 ? "empty" : "loaded",
    basis: GUILD_PROFESSIONS_BASIS,
    coverageMinimumMains: COVERAGE_MINIMUM,
    report: result.report,
  };
}));

export function projectGuildProfessionsOutput(output: GuildProfessionsOutput): GuildProfessionsReply {
  return {
    basis: output.basis,
    coverageMinimumMains: output.coverageMinimumMains,
    ...output.report,
  };
}

export function projectGuildProfessionsTool<R>(read: (input: Schema.Json) => Effect.Effect<GuildProfessionsWireReply, Error, R>): ReadOnlyTextTool<Error, R> {
  return wireTool(guildProfessionsContract, { output: GuildProfessionsWireOutput, failure: Refusal }, raw => read(parseArguments(raw)));
}

const myProfessionsParameters = lazyValue((): JsonSchema.JsonSchema => strictParameters(MyProfessionsFields));

const updateMyProfessionsParameters = lazyValue(buildUpdateMyProfessionsParameters);

function buildUpdateMyProfessionsParameters(): JsonSchema.JsonSchema {
  const base = orderParameters(strictParameters(UpdateMyProfessionsParameters));
  const rawProperties = base.properties;

  if (!Predicate.isObject(rawProperties) || Array.isArray(rawProperties)) return base;
  const properties: JsonSchema.JsonSchema = {};

  for (const [name, value] of Object.entries(rawProperties)) {
    if (Object.hasOwn(planChoices, name) && Predicate.isObject(value) && !Array.isArray(value) && value.description !== undefined) {
      const { description, ...rest } = value;

      properties[name] = { description, ...rest };
      continue;
    }

    properties[name] = value;
  }

  return { ...base, properties };
}

export const myProfessionsContract = defineContract({
  name: "my_professions",
  description: MY_PROFESSIONS_DESCRIPTION,
  access: AGENT_TOOLS.my_professions,
  get parameters(): JsonSchema.JsonSchema {
    return myProfessionsParameters();
  },
  input: MyProfessionsInput,
  decodeOptions: strictFields,
  output: MyProfessionsOutput,
  failure: MyProfessionsFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

export const updateMyProfessionsContract = defineContract({
  name: "update_my_professions",
  description: UPDATE_MY_PROFESSIONS_DESCRIPTION,
  access: AGENT_TOOLS.update_my_professions,
  get parameters(): JsonSchema.JsonSchema {
    return updateMyProfessionsParameters();
  },
  input: UpdateMyProfessionsInput,
  decodeOptions: strictFields,
  output: UpdateMyProfessionsOutput,
  failure: UpdateMyProfessionsFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function refuseMyProfessions(
  source: MyProfessionsSource,
  status: MyProfessionsRefusalStatus,
  reason: MyProfessionsRefusalReason,
  message: string,
): Effect.Effect<never, MyProfessionsFailure> {
  return Effect.fail<MyProfessionsFailure>({ outcome: "refused", source, reason, status, message });
}

function failMyProfessionsUnavailable(
  source: MyProfessionsSource,
  message: string,
): Effect.Effect<never, MyProfessionsFailure> {
  return Effect.fail<MyProfessionsFailure>({ outcome: "unavailable_evidence", source, reason: "read", message });
}

export const myProfessions = implement(myProfessionsContract, input => Effect.gen(function*() {
  const { source } = yield* MyProfessionsRequest;
  const { authorize } = yield* MyProfessionsAccess;

  const authorized = yield* authorize({ source }).pipe(Effect.catchTags({
    MyProfessionsDenied: denied => refuseMyProfessions(source, denied.status, denied.reason, denied.message),
    MyProfessionsEvidenceUnavailable: missing => failMyProfessionsUnavailable(source, missing.message),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const direct = source === "discord" && input.characterId !== undefined;

  const characters = direct ? [] : yield* authorized.characters().pipe(
    Effect.catchTag("MyProfessionsEvidenceUnavailable", missing => failMyProfessionsUnavailable(source, missing.message)),
  );

  let selected = input.characterId;

  if (selected === undefined) {
    if (source === "discord") {
      selected = characters.length === 1 ? characters[0]?.id : undefined;
    } else {
      const mains = characters.filter(character => character.isMain);

      selected = mains.length === 1 ? mains[0]?.id : undefined;
    }
  }

  if (selected === undefined) {
    return {
      outcome: "choose_character",
      source,
      characters,
      message: MY_PROFESSIONS_CHOOSE_MESSAGE,
    };
  }

  const view = yield* authorized.view(selected).pipe(
    Effect.catchTag("MyProfessionsEvidenceUnavailable", missing => failMyProfessionsUnavailable(source, missing.message)),
  );

  if (view === null) {
    return yield* refuseMyProfessions(source, 404, "unknown_character", MY_PROFESSIONS_UNKNOWN_CHARACTER_MESSAGE);
  }

  return {
    outcome: "loaded",
    source,
    character: view.character,
    plan: view.plan,
    characters: direct ? [view.character] : characters,
    revision: view.plan?.revision ?? 0,
  };
}));

function refuseUpdateMyProfessions(
  source: MyProfessionsSource,
  status: UpdateMyProfessionsRefusalStatus,
  reason: UpdateMyProfessionsRefusalReason,
  message: string,
): Effect.Effect<never, UpdateMyProfessionsFailure> {
  return Effect.fail<UpdateMyProfessionsFailure>({ outcome: "refused", source, reason, status, message });
}

function failUpdateMyProfessionsUnavailable(
  source: MyProfessionsSource,
  reason: UpdateMyProfessionsUnavailableReason,
  message: string,
): Effect.Effect<never, UpdateMyProfessionsFailure> {
  return Effect.fail<UpdateMyProfessionsFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

function failUpdateMyProfessionsUnknownCommit(
  source: MyProfessionsSource,
  message: string,
): Effect.Effect<never, UpdateMyProfessionsFailure> {
  return Effect.fail<UpdateMyProfessionsFailure>({ outcome: "unknown_commit", source, message });
}

export const updateMyProfessions = implement(updateMyProfessionsContract, update => Effect.gen(function*() {
  const { source } = yield* UpdateMyProfessionsRequest;
  const { authorize } = yield* UpdateMyProfessionsAccess;
  const { now } = yield* RequestTime;

  const authorized = yield* authorize({ source, characterId: update.characterId, revision: update.revision }).pipe(Effect.catchTags({
    UpdateMyProfessionsDenied: denied => refuseUpdateMyProfessions(source, denied.status, denied.reason, denied.message),
    UpdateMyProfessionsEvidenceUnavailable: missing => failUpdateMyProfessionsUnavailable(source, missing.reason, missing.message),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const view = yield* authorized.view().pipe(
    Effect.catchTag("UpdateMyProfessionsEvidenceUnavailable", missing => failUpdateMyProfessionsUnavailable(source, missing.reason, missing.message)),
  );

  if (view === null) {
    return yield* refuseUpdateMyProfessions(source, 404, "unknown_character", UPDATE_MY_PROFESSIONS_UNKNOWN_CHARACTER_MESSAGE);
  }

  const initialReplay = yield* authorized.replay().pipe(
    Effect.catchTag("UpdateMyProfessionsEvidenceUnavailable", missing => failUpdateMyProfessionsUnavailable(source, missing.reason, missing.message)),
  );

  if (initialReplay.status === "replayed") {
    return { ...initialReplay.saved, source, replayed: true };
  }

  if (initialReplay.status === "conflict") {
    return yield* refuseUpdateMyProfessions(source, 409, "replay_conflict", UPDATE_MY_PROFESSIONS_REPLAY_CONFLICT_MESSAGE);
  }

  if ((view.plan?.revision ?? 0) !== update.revision) {
    return yield* refuseUpdateMyProfessions(source, 409, "stale", UPDATE_MY_PROFESSIONS_STALE_MESSAGE);
  }

  const primary = update.primary ?? view.plan?.primary;
  const secondary = update.secondary ?? view.plan?.secondary;
  const status = update.status ?? view.plan?.status;
  const flexible = update.flexible ?? view.plan?.flexible;

  if (primary === undefined || secondary === undefined || status === undefined || flexible === undefined) {
    return yield* refuseUpdateMyProfessions(source, 400, "needs_answers", UPDATE_MY_PROFESSIONS_NEEDS_ANSWERS_MESSAGE);
  }

  const choices = parsePlanChoices({ primary, secondary, status: [status], flexible: [flexible ? "yes" : "no"] });

  if (choices.outcome !== "ok") {
    return yield* refuseUpdateMyProfessions(source, 400, choices.outcome, UPDATE_MY_PROFESSIONS_INVALID_CHOICES_MESSAGE);
  }

  if (update.primary === undefined && update.secondary === undefined && update.status === undefined && update.flexible === undefined) {
    return yield* refuseUpdateMyProfessions(source, 400, "no_changes", UPDATE_MY_PROFESSIONS_NO_CHANGES_MESSAGE);
  }

  const saved: SavedProfessionPlanPayload = {
    outcome: update.revision === 0 ? "created" : "updated",
    character: { ...view.character, hasPlan: true },
    plan: { ...choices.choices, revision: update.revision + 1, updatedAt: now },
  };

  const outcome = yield* authorized.save(
    { characterId: update.characterId, revision: update.revision, choices: choices.choices, now },
    JSON.stringify(saved),
  ).pipe(Effect.catchTags({
    UpdateMyProfessionsEvidenceUnavailable: missing => failUpdateMyProfessionsUnavailable(source, missing.reason, missing.message),
    UpdateMyProfessionsCommitUnknown: unknown => failUpdateMyProfessionsUnknownCommit(source, unknown.message),
  }));

  if (outcome !== "created" && outcome !== "updated") {
    const committed = yield* authorized.replay().pipe(
      Effect.catchTag("UpdateMyProfessionsEvidenceUnavailable", () => failUpdateMyProfessionsUnknownCommit(source, UPDATE_MY_PROFESSIONS_UNKNOWN_COMMIT_MESSAGE)),
    );

    if (committed.status === "replayed") {
      return { ...committed.saved, source, replayed: true };
    }

    if (committed.status === "conflict") {
      return yield* refuseUpdateMyProfessions(source, 409, "replay_conflict", UPDATE_MY_PROFESSIONS_REPLAY_CONFLICT_MESSAGE);
    }

    return yield* Match.value(outcome).pipe(
      Match.literalsExhaustive({
        stale: () => refuseUpdateMyProfessions(source, 409, "save_stale", UPDATE_MY_PROFESSIONS_NOT_SAVED_MESSAGE),
        unknown_character: () => refuseUpdateMyProfessions(source, 404, "save_unknown_character", UPDATE_MY_PROFESSIONS_NOT_SAVED_MESSAGE),
        invalid_choices: () => refuseUpdateMyProfessions(source, 400, "save_invalid_choices", UPDATE_MY_PROFESSIONS_NOT_SAVED_MESSAGE),
      }),
    );
  }

  return { ...saved, source, replayed: false };
}));

export type MyProfessionsLoadedReply = typeof MyProfessionsWireOutput.Type;

export type MyProfessionsChooseReply = {
  readonly outcome: "choose_character";
  readonly characters: readonly (typeof Character.Type)[];
  readonly error: string;
};

export type MyProfessionsWireReply = MyProfessionsLoadedReply | MyProfessionsChooseReply | { readonly error: string };

export function projectMyProfessionsOutput(output: typeof LoadedMyProfessions.Type, readToken: string): MyProfessionsLoadedReply {
  return {
    character: output.character,
    plan: output.plan,
    characters: output.characters,
    revision: output.revision,
    readToken,
  };
}

export function projectMyProfessionsChoose(output: typeof ChooseCharacterMyProfessions.Type): MyProfessionsChooseReply {
  return {
    outcome: "choose_character",
    characters: output.characters,
    error: output.message,
  };
}

const MyProfessionsChooseWire = Schema.Struct({
  outcome: Schema.Literal("choose_character"),
  characters: Schema.Array(Character),
  error: Schema.String,
});

const MyProfessionsWireFailure = Schema.Union([Refusal, MyProfessionsChooseWire]);

export function projectMyProfessionsTool<R>(read: (input: Schema.Json) => Effect.Effect<MyProfessionsWireReply, Error, R>): ReadOnlyTextTool<Error, R> {
  return wireTool(myProfessionsContract, { output: MyProfessionsWireOutput, failure: MyProfessionsWireFailure }, raw => read(parseArguments(raw)));
}

export type UpdateMyProfessionsRefusalWire =
  | { readonly error: string }
  | { readonly error: ChoiceProblem; readonly message: string }
  | { readonly outcome: "stale" | "needs_answers" | "unknown_character" | "invalid_choices"; readonly error: string };

export type UpdateMyProfessionsWireReply = SavedProfessionPlanPayload | UpdateMyProfessionsRefusalWire;

export function projectUpdateMyProfessionsOutput(output: UpdateMyProfessionsOutput): SavedProfessionPlanPayload {
  return {
    outcome: output.outcome,
    character: output.character,
    plan: output.plan,
  };
}

export function projectUpdateMyProfessionsRefusal(refusal: typeof RefusedUpdateMyProfessions.Type): UpdateMyProfessionsRefusalWire {
  return Match.value(refusal.reason).pipe(
    Match.withReturnType<UpdateMyProfessionsRefusalWire>(),
    Match.whenOr("stale", "save_stale", () => ({ outcome: "stale", error: refusal.message })),
    Match.when("needs_answers", () => ({ outcome: "needs_answers", error: refusal.message })),
    Match.whenOr("invalid_primary", "invalid_secondary", "invalid_status", "invalid_flexible", reason => ({ error: reason, message: refusal.message })),
    Match.when("save_unknown_character", () => ({ outcome: "unknown_character", error: refusal.message })),
    Match.when("save_invalid_choices", () => ({ outcome: "invalid_choices", error: refusal.message })),
    Match.whenOr("not_configured", "read_token_required", "unknown_character", "replay_conflict", "no_changes", () => ({ error: refusal.message })),
    Match.exhaustive,
  );
}

const SavedProfessionPlanJson = Schema.fromJsonString(SavedProfessionPlanWire);

const decodeSavedPlanJson = lazyValue(() => Schema.decodeUnknownSync(SavedProfessionPlanJson, strictFields));

export function decodeSavedProfessionPlan(raw: string): SavedProfessionPlanPayload {
  return decodeSavedPlanJson()(raw);
}

const decodeUpdateMyProfessionsTool = lazyValue(() => Schema.decodeUnknownOption(
  jsonInputWithMessage(UpdateMyProfessionsToolFields, UPDATE_MY_PROFESSIONS_INVALID_MESSAGE),
  strictFields,
));

const ChoiceProblemWire = Schema.Literals(["invalid_primary", "invalid_secondary", "invalid_status", "invalid_flexible"]);

const UpdateMyProfessionsWireFailure = Schema.Union([
  Refusal,
  Schema.Struct({ error: ChoiceProblemWire, message: Schema.String }),
  Schema.Struct({
    outcome: Schema.Literals(["stale", "needs_answers", "unknown_character", "invalid_choices"]),
    error: Schema.String,
  }),
]);

export function projectUpdateMyProfessionsTool<R>(
  update: (input: UpdateMyProfessionsToolInput, raw: string, call: Call) => Effect.Effect<UpdateMyProfessionsWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(updateMyProfessionsContract, { output: SavedProfessionPlanWire, failure: UpdateMyProfessionsWireFailure }, (raw, call) => {
    const parsed = decodeUpdateMyProfessionsTool()(parseArguments(raw));

    if (Option.isNone(parsed)) return Effect.succeed({ error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });

    return update(parsed.value, raw, call);
  });
}
