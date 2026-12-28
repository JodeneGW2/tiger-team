import { SEAT_ROLES } from "@tiger/core/seat-board";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { CharacterAddInput, CharacterMutationOutcome, CharacterMutationResult, ExpectedCharacter, MemberProfile } from "../stores/member-command-store.ts";
import { characterVersion, isValidTimezone, parseCharacterName } from "../stores/member-policy.ts";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, strictFields, type Operation, type Operations } from "./contract.ts";
import { findLeaseLost } from "./lease.ts";
import { effectParameters, ownAction, strictParameters, trimmedRange } from "./effect-parameters.ts";
import {
  PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE,
  TogglePreference,
  type ProfileSettingsPatch,
} from "./profile-settings.ts";

const WRITE = { readOnly: false } as const;

export const SET_MY_SETTINGS_INVALID_MESSAGE = "Give a timezone such as America/Chicago, surveys on or off, signupReminders on or off, goalMessages on or off, or newsPing on or off. Nothing was changed.";

export const MANAGE_MY_CHARACTERS_INVALID_ACTION_MESSAGE = "Give action add, main or remove. Nothing was changed.";

export const MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE = "Give the name (first and last), the class and the spec. Nothing was changed.";

export const MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE = "Give the characterId and readToken from my_characters. Nothing was changed.";

export const MANAGE_MY_CHARACTERS_SPEC_CHANGE_MESSAGE = "Use set_my_character_spec to change an existing character's spec or role after reading my_characters. Nothing was changed.";

const UNCHANGED_CHARACTER_MESSAGE = "The caller has this character with this class, spec and role already. Nothing was changed.";

const CharacterNameInput = trimmedRange(3, 30);

const ClassInput = trimmedRange(3, 20);

const SpecInput = trimmedRange(1, 40);

const CharacterRole = Schema.Literals(SEAT_ROLES);

const CharacterId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999_999 }));

const ReadToken = Schema.String.check(Schema.isMaxLength(100));

const SetMySettingsInput = Schema.Struct({
  timezone: Schema.optionalKey(trimmedRange(3, 64)),
  surveys: Schema.optionalKey(TogglePreference),
  signupReminders: Schema.optionalKey(TogglePreference),
  newsPing: Schema.optionalKey(TogglePreference),
  goalMessages: Schema.optionalKey(TogglePreference),
}).check(Schema.makeFilter(
  value => value.timezone !== undefined || value.surveys !== undefined || value.signupReminders !== undefined || value.newsPing !== undefined || value.goalMessages !== undefined,
));

const ManageAddInput = Schema.Struct({
  action: Schema.Literal("add"),
  name: CharacterNameInput,
  class: ClassInput,
  spec: SpecInput,
  role: Schema.optionalKey(CharacterRole),
  characterId: Schema.optionalKey(CharacterId),
  readToken: Schema.optionalKey(ReadToken),
});

const ManageMainInput = Schema.Struct({
  action: Schema.Literal("main"),
  characterId: CharacterId,
  readToken: ReadToken,
});

const ManageRemoveInput = Schema.Struct({
  action: Schema.Literal("remove"),
  characterId: CharacterId,
  readToken: ReadToken,
});

const ManageMyCharactersInput = Schema.Union([ManageAddInput, ManageMainInput, ManageRemoveInput]);

const ManageMyCharactersParameters = Schema.Struct({
  characterId: Schema.optionalKey(CharacterId),
  readToken: Schema.optionalKey(ReadToken),
  name: Schema.optionalKey(CharacterNameInput),
  class: Schema.optionalKey(ClassInput),
  spec: Schema.optionalKey(SpecInput),
  role: Schema.optionalKey(CharacterRole),
  action: Schema.Literals(["add", "main", "remove"]),
});

export function manageMyCharactersInvalidMessage(value: Schema.Json): string {
  return Match.value(ownAction(value)).pipe(
    Match.when("add", () => MANAGE_MY_CHARACTERS_INVALID_ADD_MESSAGE),
    Match.whenOr("main", "remove", () => MANAGE_MY_CHARACTERS_INVALID_ID_MESSAGE),
    Match.orElse(() => MANAGE_MY_CHARACTERS_INVALID_ACTION_MESSAGE),
  );
}

const REFUSALS: Readonly<Record<Exclude<CharacterMutationOutcome, "added" | "updated" | "removed" | "main_set">, string>> = {
  stale: "The character changed after your read. Nothing was changed. Read my_characters again and check the request first.",
  not_member: "Only active members have characters. Nothing was changed.",
  forbidden: "That rank cannot change characters. Nothing was changed.",
  invalid_name: "Each part of the name needs 2 to 12 letters. Nothing was changed.",
  invalid_class: "Pick one of the nine classes. Nothing was changed.",
  invalid_spec: "That spec does not go with that class. Nothing was changed.",
  invalid_role: "Pick tank, healer, melee or ranged. Nothing was changed.",
  duplicate: "The caller has that character already. Nothing was changed.",
  unknown_character: "That is not one of the caller's active characters. Nothing was changed.",
  future_signup: "That character is signed up for a coming raid. Withdraw with join_run (state out) first. Nothing was changed.",
  locked: "The main's spec and raid role are locked from 30 minutes before the raid's start until its loot is settled. Nothing was changed. The member changes them after the loot summary is posted (at the latest 6 hours after the raid ends).",
};

const CharacterSummary = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
  isMain: Schema.Boolean,
});

export type CharacterSummary = typeof CharacterSummary.Type;

const ManageMyCharactersOutput = Schema.Struct({
  outcome: Schema.Literals(["added", "updated", "removed", "main_set", "unchanged"]),
  message: Schema.String,
  characters: Schema.optionalKey(Schema.Array(CharacterSummary)),
});

type ManageMyCharactersOutput = typeof ManageMyCharactersOutput.Type;

const ManageMyCharactersRefusal = Schema.Struct({
  outcome: Schema.optionalKey(Schema.Literal("refused")),
  error: Schema.String,
});

type ManageMyCharactersRefusal = typeof ManageMyCharactersRefusal.Type;

const SettingOutcomeSchema = Schema.Struct({
  outcome: Schema.Literals(["saved", "unchanged", "failed"]),
  message: Schema.String,
});

export type SettingOutcome = typeof SettingOutcomeSchema.Type;

const SettingsResultsSchema = Schema.Struct({
  timezone: Schema.optionalKey(SettingOutcomeSchema),
  surveys: Schema.optionalKey(SettingOutcomeSchema),
  signupReminders: Schema.optionalKey(SettingOutcomeSchema),
  newsPing: Schema.optionalKey(SettingOutcomeSchema),
  goalMessages: Schema.optionalKey(SettingOutcomeSchema),
});

const SetMySettingsOutput = Schema.Struct({
  outcome: Schema.Literals(["saved", "unchanged", "partially_saved"]),
  saved: Schema.Array(Schema.String),
  unchanged: Schema.optionalKey(Schema.Array(Schema.String)),
  failed: Schema.optionalKey(Schema.Array(Schema.String)),
  results: SettingsResultsSchema,
  timezone: Schema.NullOr(Schema.String),
  surveys: TogglePreference,
  signupReminders: TogglePreference,
});

const MemberActionRefusal = Schema.Struct({ error: Schema.String });

interface CharacterReadReceipt {
  readonly characterId: number;
  readonly version: string;
}

type CharacterSpecChoice =
  | { readonly error: string }
  | { readonly spec: string; readonly role: string };

export interface MemberCharactersJobs {
  readonly verify: ((receipt: string) => Operation<CharacterReadReceipt | null>) | null;
  readonly active: (id: number) => Operation<ExpectedCharacter | null>;
  readonly find: (first: string, last: string) => Operation<ExpectedCharacter | null>;
  readonly main: () => Operation<{ readonly id: number; readonly name: string } | null>;
  readonly choose: (className: string, value: string) => CharacterSpecChoice;
  readonly add: (input: Omit<CharacterAddInput, "now" | "expected"> & { readonly expected: ExpectedCharacter | "none" }) => Operation<CharacterMutationResult>;
  readonly promote: (character: ExpectedCharacter, previousMainId: number | null) => Operation<CharacterMutationResult>;
  readonly remove: (character: ExpectedCharacter) => Operation<CharacterMutationResult>;
  readonly list: () => Operation<readonly CharacterSummary[]>;
}

export class MemberCharacters extends Context.Service<MemberCharacters, MemberCharactersJobs>()("tiger/capabilities/MemberCharacters") {}

export type ProfileSettingsReply =
  | { readonly outcome: "saved"; readonly timezone: string | null; readonly surveys: TogglePreference; readonly signupReminders: TogglePreference }
  | { readonly error: string };

export interface MemberSettingsJobs {
  readonly profileSettings: (input: ProfileSettingsPatch) => Operation<ProfileSettingsReply>;
  readonly news: (choice: "on" | "off") => Operation<SettingOutcome>;
  readonly goalMessages: (choice: "on" | "off") => Operation<SettingOutcome>;
  readonly profile: () => Operation<MemberProfile | null>;
}

export class MemberSettings extends Context.Service<MemberSettings, MemberSettingsJobs>()("tiger/capabilities/MemberSettings") {}

function readOwned(jobs: MemberCharactersJobs, characterId: number, receipt: string): Operation<{ readonly character: ExpectedCharacter } | { readonly error: string }> {
  return Effect.gen(function*() {
    if (jobs.verify === null) return { error: "Character changes are not configured. Nothing was changed." };
    const read = yield* jobs.verify(receipt);

    if (read?.characterId !== characterId) return { error: "Read this character with my_characters in this run first. Nothing was changed." };
    const character = yield* jobs.active(characterId);

    if (character === null) return { error: REFUSALS.unknown_character };

    if ((yield* Effect.promise(() => characterVersion(character))) !== read.version) return { error: REFUSALS.stale };

    return { character };
  });
}

function isUnchangedCharacter(character: ExpectedCharacter, className: string, spec: string, role: string): boolean {
  return character.className.trim().toLowerCase() === className && character.spec.toLowerCase() === spec && character.role === role;
}

function refuseCharacter(error: string): Effect.Effect<never, ManageMyCharactersRefusal> {
  return Effect.fail({ error });
}

function finish(
  jobs: MemberCharactersJobs,
  result: CharacterMutationResult,
  message: string,
): Operation<ManageMyCharactersOutput, ManageMyCharactersRefusal, Operations> {
  return Effect.gen(function*() {
    if (result.outcome !== "added" && result.outcome !== "updated" && result.outcome !== "main_set" && result.outcome !== "removed") {
      return yield* Effect.fail<ManageMyCharactersRefusal>({ outcome: "refused", error: REFUSALS[result.outcome] });
    }

    return { outcome: result.outcome, message, characters: yield* jobs.list() };
  });
}

function toProfileSettingsPatch(
  timezone: string | undefined,
  surveys: TogglePreference | undefined,
  signupReminders: TogglePreference | undefined,
): ProfileSettingsPatch | null {
  if (timezone !== undefined) {
    if (surveys !== undefined) return signupReminders === undefined ? { timezone, surveys } : { timezone, surveys, signupReminders };

    return signupReminders === undefined ? { timezone } : { timezone, signupReminders };
  }

  if (surveys !== undefined) return signupReminders === undefined ? { surveys } : { surveys, signupReminders };

  return signupReminders === undefined ? null : { signupReminders };
}

export const setMySettingsContract = defineAgentContract({
  name: "set_my_settings",
  description: "Save the caller's settings, like /me settings. Give timezone (an IANA name such as America/Chicago), surveys (on or off), and signupReminders (on or off; stops or restores signup reminder DMs without changing any signup). newsPing on gives the caller the Forever News role and off takes it off, like the Toggle button under the daily news summary; it changes only the caller's own role, and it says when nothing changed. goalMessages off stops the private goal check notes and on restores them; open goals stay. Give at least one.",
  parameters: strictParameters(SetMySettingsInput),
  chat: { arguments: "required", invalid: SET_MY_SETTINGS_INVALID_MESSAGE } as const satisfies Chat,
  decodeOptions: strictFields,
  input: SetMySettingsInput,
  output: SetMySettingsOutput,
  failure: MemberActionRefusal,
  annotations: WRITE,
});

interface MutableSettingsResults {
  timezone?: SettingOutcome;
  surveys?: SettingOutcome;
  signupReminders?: SettingOutcome;
  newsPing?: SettingOutcome;
  goalMessages?: SettingOutcome;
}

interface MutableSettingsReply {
  outcome: "saved" | "unchanged" | "partially_saved";
  saved: string[];
  unchanged?: string[];
  failed?: string[];
  results: MutableSettingsResults;
  timezone: string | null;
  surveys: TogglePreference;
  signupReminders: TogglePreference;
}

const isLeaseError = (error: Error): boolean =>
  findLeaseLost(error) !== null;

export const setMySettingsAction = implement(setMySettingsContract, args => Effect.gen(function*() {
  const jobs = yield* MemberSettings;
  const saved: string[] = [];
  const unchanged: string[] = [];
  const failed: string[] = [];

  const results: MutableSettingsResults = {};

  const record = (key: keyof MutableSettingsResults, entry: SettingOutcome): void => {
    results[key] = entry;

    if (entry.outcome === "saved") saved.push(entry.message);
    else if (entry.outcome === "unchanged") unchanged.push(entry.message);
    else failed.push(entry.message);
  };

  let committed: { readonly timezone: string | null; readonly surveys: TogglePreference; readonly signupReminders: TogglePreference } | null = null;
  const patch = toProfileSettingsPatch(args.timezone, args.surveys, args.signupReminders);

  if (patch !== null) {
    if (args.timezone !== undefined && !isValidTimezone(args.timezone)) {
      return yield* Effect.fail({ error: PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE });
    }

    const before = yield* jobs.profile().pipe(
      Effect.catch(error => isLeaseError(error) ? Effect.fail(error) : Effect.succeed(null)),
    );

    const result = yield* jobs.profileSettings(patch);

    if ("error" in result) return yield* Effect.fail(result);
    committed = result;

    if (args.timezone !== undefined) {
      const same = before !== null && before.timezone === result.timezone;

      record("timezone", same
        ? { outcome: "unchanged", message: `Time zone is already ${result.timezone ?? args.timezone}.` }
        : { outcome: "saved", message: `Time zone saved: ${result.timezone ?? args.timezone}.` });
    }

    if (args.surveys !== undefined) {
      const same = before !== null && (before.surveyOptIn ? "on" : "off") === result.surveys;

      record("surveys", same
        ? { outcome: "unchanged", message: `Surveys are already ${result.surveys}.` }
        : { outcome: "saved", message: `Surveys: ${result.surveys}.` });
    }

    if (args.signupReminders !== undefined) {
      const same = before !== null && (before.signupReminders ? "on" : "off") === result.signupReminders;

      record("signupReminders", same
        ? { outcome: "unchanged", message: `Signup reminders are already ${result.signupReminders}.` }
        : { outcome: "saved", message: `Signup reminders: ${result.signupReminders}.` });
    }
  }

  if (args.newsPing !== undefined) record("newsPing", yield* jobs.news(args.newsPing));

  if (args.goalMessages !== undefined) {
    const goalResult = yield* jobs.goalMessages(args.goalMessages).pipe(
      Effect.catch(error => isLeaseError(error)
        ? Effect.fail(error)
        : Effect.succeed<SettingOutcome>({ outcome: "failed", message: "Goal messages could not be updated. Try again in a minute." })),
    );

    record("goalMessages", goalResult);
  }

  if (failed.length > 0 && saved.length === 0 && unchanged.length === 0) {
    return yield* Effect.fail({ error: failed.join(" ") });
  }

  const outcome = failed.length > 0 ? "partially_saved" as const : saved.length > 0 ? "saved" as const : "unchanged" as const;
  const profile = committed !== null ? null : yield* jobs.profile();

  const reply: MutableSettingsReply = {
    outcome,
    saved,
    results,
    timezone: committed !== null ? committed.timezone : (profile?.timezone ?? null),
    surveys: committed !== null ? committed.surveys : (profile?.surveyOptIn === true ? "on" as const : "off" as const),
    signupReminders: committed !== null ? committed.signupReminders : (profile?.signupReminders === true ? "on" as const : "off" as const),
  };

  if (unchanged.length > 0) reply.unchanged = unchanged;

  if (failed.length > 0) reply.failed = failed;

  return reply;
}));

export const manageMyCharactersContract = defineAgentContract({
  name: "manage_my_characters",
  description: "Change the caller's characters. Give action and read my_characters first. Action add adds a character for the caller, or corrects the class of one they have (use set_my_character_spec to change an existing character's spec or role), like /me character set: give name (first and last), class and spec; a feral druid also needs role; an existing character needs its characterId and readToken from my_characters in this run; only added or updated is saved. Action main makes one of the caller's characters the main, like /me character main: give characterId and readToken from my_characters in this run; only main_set is saved, and unchanged means it is the main already. Action remove removes one of the caller's characters, like /me character remove: give characterId and readToken from my_characters in this run; only removed is gone, and a character signed up for a coming raid is refused.",
  parameters: effectParameters(ManageMyCharactersParameters, strictFields),
  chat: { arguments: "required", invalid: manageMyCharactersInvalidMessage } as const satisfies Chat,
  decodeOptions: strictFields,
  input: ManageMyCharactersInput,
  output: ManageMyCharactersOutput,
  failure: ManageMyCharactersRefusal,
  annotations: WRITE,
});

export const manageMyCharactersAction = implement(manageMyCharactersContract, args => Effect.gen(function*() {
  const jobs = yield* MemberCharacters;

  return yield* Match.value(args).pipe(
    Match.discriminatorsExhaustive("action")({
      add: current => Effect.gen(function*() {
        const name = parseCharacterName(current.name);

        if (name === null) return yield* refuseCharacter("Give a first and last name, for example Nix Daemon. Nothing was changed.");
        const className = current.class.toLowerCase();
        const choice = jobs.choose(className, current.role === undefined ? current.spec : `${current.spec} ${current.role}`);

        if ("error" in choice) return yield* refuseCharacter(`${choice.error} Nothing was changed.`);
        const found = yield* jobs.find(name.firstName, name.lastName);
        let expected: ExpectedCharacter | "none" = "none";

        if (found !== null) {
          if (isUnchangedCharacter(found, className, choice.spec, choice.role)) return { outcome: "unchanged" as const, message: UNCHANGED_CHARACTER_MESSAGE };

          const owned = current.characterId === undefined || current.readToken === undefined
            ? { error: "That character exists. Read it with my_characters first, then give its characterId and readToken. Nothing was changed." }
            : yield* readOwned(jobs, current.characterId, current.readToken);

          if ("error" in owned) return yield* refuseCharacter(owned.error);

          if (owned.character.id !== found.id) return yield* refuseCharacter("The characterId is not the character with that name. Nothing was changed.");

          if (isUnchangedCharacter(owned.character, className, choice.spec, choice.role)) return { outcome: "unchanged" as const, message: UNCHANGED_CHARACTER_MESSAGE };

          if (owned.character.className.trim().toLowerCase() === className) return yield* refuseCharacter(MANAGE_MY_CHARACTERS_SPEC_CHANGE_MESSAGE);
          expected = owned.character;
        }

        const previousMain = yield* jobs.main();
        const result = yield* jobs.add({ ...name, className, spec: choice.spec, role: choice.role, expected });

        const added = result.outcome === "added" && (previousMain !== null || result.character?.isMain === false)
          ? " Your main is unchanged. The bot uses your confirmed in-game main for your Discord server nickname."
          : "";

        return yield* finish(jobs, result, `${result.outcome === "added" ? "Character added." : "Character updated."}${added}`);
      }),
      main: current => Effect.gen(function*() {
        const previousMain = yield* jobs.main();
        const owned = yield* readOwned(jobs, current.characterId, current.readToken);

        if ("error" in owned) return yield* refuseCharacter(owned.error);

        if (owned.character.isMain) return { outcome: "unchanged" as const, message: "That character is the main already. Nothing was changed." };
        const result = yield* jobs.promote(owned.character, previousMain?.id ?? null);

        return yield* finish(jobs, result, "Main character set.");
      }),
      remove: current => Effect.gen(function*() {
        const owned = yield* readOwned(jobs, current.characterId, current.readToken);

        if ("error" in owned) return yield* refuseCharacter(owned.error);
        const result = yield* jobs.remove(owned.character);

        return yield* finish(jobs, result, "Character removed.");
      }),
    }),
  );
}));
