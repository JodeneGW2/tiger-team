import { SEAT_ROLES } from "@tiger/core/seat-board";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import type { CharacterSpecInput, CharacterSpecOutcome, CharacterSpecResult } from "../stores/member-command-store.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import { Refusal, RequestTime, defineContract, implement, lazyValue, strictFields } from "./contract.ts";
import { jsonInputWithMessage, strictParameters } from "./effect-parameters.ts";
import { parseArguments, type Call } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const CHARACTER_SPEC_OUTCOMES = [
  "updated",
  "unchanged",
  "stale",
  "call_mismatch",
  "not_member",
  "unknown_character",
  "invalid_class",
  "invalid_spec",
  "needs_role",
  "invalid_role",
  "locked",
] as const satisfies readonly CharacterSpecOutcome[];

const SET_MY_CHARACTER_SPEC_DESCRIPTION = "Change the spec of your own active character after my_characters in this run. Give its id and its readToken from that read. Class, name and main status never change. The raid role follows the spec; only a feral druid needs role tank or melee, so ask the member. Only updated means a change was saved; unchanged means it was already set. A stale result means read again and check before retrying. To reverse a save, read again and set the previous spec.";

const SET_MY_CHARACTER_SPEC_FIELDS = {
  characterId: "The id of an owned active character from my_characters.",
  spec: "The new spec of the class of this character, for example fury or beast mastery.",
  role: "Only for a feral druid: tank or melee. Leave out for every other spec.",
  readToken: "The signed read receipt of this character from my_characters in this run.",
} as const;

export const SET_MY_CHARACTER_SPEC_INVALID_MESSAGE = "Invalid spec change. Give characterId, spec and readToken. Nothing was changed.";

export const SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE = "Spec changes are not configured. Nothing was changed.";

export const SET_MY_CHARACTER_SPEC_READ_TOKEN_MESSAGE = "Read this character with my_characters in this run before changing it. Nothing was changed.";

export const SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE = "The bot could not check access to this character. Nothing was changed.";

export const SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE = "The bot could not start the spec change. Nothing was changed.";

export const SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE = "Your character spec change could not be confirmed. Check your character before trying again.";

export const SET_MY_CHARACTER_SPEC_MESSAGES: Readonly<Record<CharacterSpecOutcome, string>> = {
  updated: "Saved. The spec and its raid role are now as shown.",
  unchanged: "Nothing was changed: the character already has this spec and role.",
  stale: "The character changed after your read. Nothing was changed. Read my_characters again and check the request first.",
  call_mismatch: "This call ID has different arguments or a different caller. Nothing was changed. Use a new call ID.",
  not_member: "Only active members can change a character. Nothing was changed.",
  unknown_character: "This character is not on your active character list. Nothing was changed.",
  invalid_class: "This character has no class yet. Nothing was changed. The member sets the class with /me character set.",
  invalid_spec: "That spec does not go with the class of this character. Nothing was changed. Ask the member to pick one of the specs of the class.",
  needs_role: "A feral druid can tank or fight in melee. Ask the member which one, then call again with role tank or melee. Nothing was changed.",
  invalid_role: "That role does not fit this spec. Nothing was changed. Leave role out, or for a feral druid give tank or melee.",
  locked: "The main's spec and raid role are locked from 30 minutes before the raid's start until its loot is settled. Nothing was changed. The member changes them after the loot summary is posted (at the latest 6 hours after the raid ends).",
};

const SetMyCharacterSpecFields = Schema.Struct({
  characterId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999_999 }))
    .annotate({ description: SET_MY_CHARACTER_SPEC_FIELDS.characterId }),
  spec: Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(40))
    .annotate({ description: SET_MY_CHARACTER_SPEC_FIELDS.spec }),
  role: Schema.optionalKey(Schema.Literals(SEAT_ROLES)
    .annotate({ description: SET_MY_CHARACTER_SPEC_FIELDS.role })),
  readToken: Schema.String.check(Schema.isMaxCodePoints(100))
    .annotate({ description: SET_MY_CHARACTER_SPEC_FIELDS.readToken }),
});

export const SetMyCharacterSpecInput = jsonInputWithMessage(SetMyCharacterSpecFields, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);

const CharacterSpecRole = Schema.Literals([...SEAT_ROLES, "dps"]);

export const CharacterSpecSummary = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  class: Schema.String,
  spec: Schema.String,
  role: CharacterSpecRole,
  isMain: Schema.Boolean,
});

export const PreviousCharacterSpec = Schema.Struct({
  spec: Schema.String,
  role: CharacterSpecRole,
});

export const SetMyCharacterSpecOutput = Schema.Struct({
  outcome: Schema.Literals(["updated", "unchanged"]),
  character: Schema.optional(CharacterSpecSummary),
  previous: Schema.optional(PreviousCharacterSpec),
  message: Schema.String,
});

export type SetMyCharacterSpecOutput = typeof SetMyCharacterSpecOutput.Type;

export const SetMyCharacterSpecRefusalReason = Schema.Literals([
  "not_configured",
  "read_token_required",
  "stale",
  "call_mismatch",
  "not_member",
  "unknown_character",
  "invalid_class",
  "invalid_spec",
  "needs_role",
  "invalid_role",
  "locked",
]);

export type SetMyCharacterSpecRefusalReason = typeof SetMyCharacterSpecRefusalReason.Type;

export const SetMyCharacterSpecRefusalStatus = Schema.Literals([400, 403, 404, 409, 503]);

export type SetMyCharacterSpecRefusalStatus = typeof SetMyCharacterSpecRefusalStatus.Type;

export const SetMyCharacterSpecUnavailableReason = Schema.Literals(["access", "prepare"]);

export type SetMyCharacterSpecUnavailableReason = typeof SetMyCharacterSpecUnavailableReason.Type;

export const RefusedSetMyCharacterSpec = Schema.Struct({
  outcome: Schema.Literal("refused"),
  reason: SetMyCharacterSpecRefusalReason,
  status: SetMyCharacterSpecRefusalStatus,
  character: Schema.optional(CharacterSpecSummary),
  message: Schema.String,
});

export const UnavailableEvidenceSetMyCharacterSpec = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  reason: SetMyCharacterSpecUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitSetMyCharacterSpec = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  message: Schema.String,
});

export const SetMyCharacterSpecFailure = Schema.Union([
  RefusedSetMyCharacterSpec,
  UnavailableEvidenceSetMyCharacterSpec,
  UnknownCommitSetMyCharacterSpec,
]);

export type SetMyCharacterSpecFailure = typeof SetMyCharacterSpecFailure.Type;

export class SetMyCharacterSpecDenied extends Schema.TaggedError<SetMyCharacterSpecDenied>()("SetMyCharacterSpecDenied", {
  status: SetMyCharacterSpecRefusalStatus,
  reason: SetMyCharacterSpecRefusalReason,
  message: Schema.String,
}) {}

export class SetMyCharacterSpecEvidenceUnavailable extends Schema.TaggedError<SetMyCharacterSpecEvidenceUnavailable>()("SetMyCharacterSpecEvidenceUnavailable", {
  reason: SetMyCharacterSpecUnavailableReason,
  message: Schema.String,
}) {}

export class SetMyCharacterSpecCommitUnknown extends Schema.TaggedError<SetMyCharacterSpecCommitUnknown>()("SetMyCharacterSpecCommitUnknown", {
  message: Schema.Literal(SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE),
}) {}

export interface SetMyCharacterSpecAccessRequest {
  readonly characterId: number;
  readonly readToken: string;
}

export type SetMyCharacterSpecSaveInput = Pick<CharacterSpecInput, "characterId" | "spec" | "role" | "now">;

export interface AuthorizedSetMyCharacterSpec {
  readonly memberId: string;
  readonly save: (
    input: SetMyCharacterSpecSaveInput,
  ) => Effect.Effect<CharacterSpecResult, SetMyCharacterSpecEvidenceUnavailable | SetMyCharacterSpecCommitUnknown>;
}

export class SetMyCharacterSpecAccess extends Context.Service<SetMyCharacterSpecAccess, {
  readonly authorize: (
    request: SetMyCharacterSpecAccessRequest,
  ) => Effect.Effect<AuthorizedSetMyCharacterSpec, SetMyCharacterSpecDenied | SetMyCharacterSpecEvidenceUnavailable>;
}>()("tiger/capabilities/SetMyCharacterSpecAccess") {}

export const SetMyCharacterSpecWireOutput = Schema.Struct({
  outcome: Schema.Literals(CHARACTER_SPEC_OUTCOMES),
  character: Schema.optional(CharacterSpecSummary),
  previous: Schema.optional(PreviousCharacterSpec),
  message: Schema.String,
});

export type SetMyCharacterSpecReply = typeof SetMyCharacterSpecWireOutput.Type;

export type SetMyCharacterSpecWireReply = SetMyCharacterSpecReply | { readonly error: string };

const setMyCharacterSpecParameters = lazyValue((): JsonSchema.JsonSchema => strictParameters(SetMyCharacterSpecFields));

export const setMyCharacterSpecContract = defineContract({
  name: "set_my_character_spec",
  description: SET_MY_CHARACTER_SPEC_DESCRIPTION,
  access: AGENT_TOOLS.set_my_character_spec,
  get parameters(): JsonSchema.JsonSchema {
    return setMyCharacterSpecParameters();
  },
  input: SetMyCharacterSpecInput,
  decodeOptions: strictFields,
  output: SetMyCharacterSpecOutput,
  failure: SetMyCharacterSpecFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function refuseSetMyCharacterSpec(
  status: SetMyCharacterSpecRefusalStatus,
  reason: SetMyCharacterSpecRefusalReason,
  message: string,
  character?: typeof CharacterSpecSummary.Type,
): Effect.Effect<never, SetMyCharacterSpecFailure> {
  return Effect.fail<SetMyCharacterSpecFailure>({ outcome: "refused", reason, status, character, message });
}

function toCharacterSummary(character: CharacterSpecResult["character"]): typeof CharacterSpecSummary.Type | undefined {
  return character === undefined ? undefined : {
    id: character.id,
    name: `${character.firstName} ${character.lastName}`,
    class: character.className,
    spec: character.spec,
    role: character.role,
    isMain: character.isMain,
  };
}

export const setMyCharacterSpec = implement(setMyCharacterSpecContract, ({ characterId, spec, role, readToken }) => Effect.gen(function*() {
  const { authorize } = yield* SetMyCharacterSpecAccess;
  const { now } = yield* RequestTime;

  const authorized = yield* authorize({ characterId, readToken }).pipe(Effect.catchTags({
    SetMyCharacterSpecDenied: denied => refuseSetMyCharacterSpec(denied.status, denied.reason, denied.message),
    SetMyCharacterSpecEvidenceUnavailable: missing => Effect.fail<SetMyCharacterSpecFailure>({
      outcome: "unavailable_evidence", reason: missing.reason, message: missing.message,
    }),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const result = yield* authorized.save({ characterId, spec, role, now }).pipe(Effect.catchTags({
    SetMyCharacterSpecEvidenceUnavailable: missing => Effect.fail<SetMyCharacterSpecFailure>({
      outcome: "unavailable_evidence", reason: missing.reason, message: missing.message,
    }),
    SetMyCharacterSpecCommitUnknown: unknown => Effect.fail<SetMyCharacterSpecFailure>({
      outcome: "unknown_commit", message: unknown.message,
    }),
  }));

  const character = toCharacterSummary(result.character);
  const message = SET_MY_CHARACTER_SPEC_MESSAGES[result.outcome];

  return yield* Match.value(result.outcome).pipe(
    Match.whenOr("updated", "unchanged", outcome => Effect.succeed({ outcome, character, previous: result.previous, message })),
    Match.whenOr("invalid_class", "invalid_spec", "needs_role", "invalid_role", outcome => refuseSetMyCharacterSpec(400, outcome, message, character)),
    Match.when("not_member", outcome => refuseSetMyCharacterSpec(403, outcome, message, character)),
    Match.when("unknown_character", outcome => refuseSetMyCharacterSpec(404, outcome, message, character)),
    Match.whenOr("stale", "call_mismatch", "locked", outcome => refuseSetMyCharacterSpec(409, outcome, message, character)),
    Match.exhaustive,
  );
}));

export function projectSetMyCharacterSpecRefusal(refusal: typeof RefusedSetMyCharacterSpec.Type): SetMyCharacterSpecWireReply {
  return Match.value(refusal.reason).pipe(
    Match.whenOr("not_configured", "read_token_required", () => ({ error: refusal.message })),
    Match.whenOr(
      "stale",
      "call_mismatch",
      "not_member",
      "unknown_character",
      "invalid_class",
      "invalid_spec",
      "needs_role",
      "invalid_role",
      "locked",
      reason => ({ outcome: reason, character: refusal.character, previous: undefined, message: refusal.message }),
    ),
    Match.exhaustive,
  );
}

export function projectSetMyCharacterSpecTool<R>(
  set: (input: Schema.Json, raw: string, call: Call) => Effect.Effect<SetMyCharacterSpecWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(setMyCharacterSpecContract, { output: SetMyCharacterSpecWireOutput, failure: Refusal }, (raw, call) => set(parseArguments(raw), raw, call));
}
