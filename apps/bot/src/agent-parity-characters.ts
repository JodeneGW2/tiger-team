import { setGoalMessages } from "./member-goals.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { characterAdd, characterList, characterMain, characterRemove, memberProfile } from "./domain/member-commands.ts";
import { CharacterStore, type ActiveCharacterRow } from "./stores/character-store.ts";
import { characterNameKey, type CharacterSpecRunLease } from "./stores/member-command-store.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import {
  MemberCharacters,
  MemberSettings,
  SET_MY_SETTINGS_INVALID_MESSAGE,
  manageMyCharactersAction,
  setMySettingsAction,
  type ProfileSettingsReply,
} from "./capabilities/characters.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { verifyCharacterReadToken } from "./character-read-token.ts";
import { changeNewsPing } from "./forever-news-role.ts";
import { specChoice } from "./member-commands.ts";
import { runProfileSettings } from "./profile-settings-action.ts";

type CharacterToolsServicesEnv = Parameters<typeof changeNewsPing>[0];

function toCharacter(row: ActiveCharacterRow | null) {
  return row === null ? null : {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    className: row.class,
    spec: row.spec,
    role: row.role,
    isMain: row.is_main === 1,
  };
}

interface CharacterToolsContext {
  readonly requester: string;
  readonly requestId: string;
  readonly now: string;
  readonly runLease?: CharacterSpecRunLease | undefined;
}

export function characterTools(
  env: CharacterToolsServicesEnv,
  transport: DiscordFetch<BotOperation>,
  context: CharacterToolsContext,
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now } = context;
  const actor = { member_id: requester };
  const runLease = context.runLease === undefined ? undefined : { ...context.runLease, runId: requestId };
  const secret = env.FORM_SECRET;

  const characterServices = Context.make(MemberCharacters, {
    verify: secret ? receipt => Effect.promise(() => verifyCharacterReadToken(secret, requester, requestId, receipt)) : null,
    active: id => Effect.map(Effect.flatMap(CharacterStore, store => store.readActiveCharacter(requester, id)), toCharacter),
    find: (first, last) => {
      const wanted = characterNameKey(first, last);

      return Effect.map(
        Effect.flatMap(CharacterStore, store => store.listActiveCharacters(requester)),
        rows => toCharacter(rows.find(row => characterNameKey(row.first_name, row.last_name) === wanted) ?? null),
      );
    },
    main: () => Effect.flatMap(CharacterStore, store => store.readActiveMain(requester)),
    choose: specChoice,
    add: input => (
      runLease === undefined
        ? characterAdd(actor, { ...input, now })
        : characterAdd(actor, { ...input, now, runLease })
    ).pipe(Effect.flatMap(result => result.outcome === "lease_lost"
      ? Effect.fail(new LeaseLost("The run is closed."))
      : Effect.succeed(result))),
    promote: (expected, previousMainId) => {
      const input = { previousMainId, firstName: expected.firstName, lastName: expected.lastName, expected, now };

      return characterMain(actor, input);
    },
    remove: expected => characterRemove(actor, { firstName: expected.firstName, lastName: expected.lastName, expected, now }),
    list: () => Effect.map(
      characterList(actor),
      list => list?.characters.map(item => ({
        id: item.id, name: `${item.firstName} ${item.lastName}`, class: item.className, spec: item.spec, role: item.role, isMain: item.isMain,
      })) ?? [],
    ),
  });

  const settingsServices = Context.make(MemberSettings, {
    profileSettings: patch => runProfileSettings({ memberId: requester, source: "chat", ...patch }).pipe(
      Effect.flatMap((result): Effect.Effect<ProfileSettingsReply> => Match.value(result).pipe(
        Match.withReturnType<Effect.Effect<ProfileSettingsReply>>(),
        Match.discriminator("kind")("refused", "unavailable_evidence", current => Effect.succeed({ error: current.decision.message })),
        Match.discriminatorsExhaustive("kind")({
          applied: current => Effect.succeed({
            outcome: "saved",
            timezone: current.decision.timezone,
            surveys: current.decision.surveys,
            signupReminders: current.decision.signupReminders,
          }),
          invalid: () => Effect.succeed({ error: SET_MY_SETTINGS_INVALID_MESSAGE }),
          unknown_commit: current => {
            const raw = current.cause?.cause;

            return Effect.die(raw !== undefined ? raw : new Error(current.decision.message));
          },
        }),
      )),
    ),
    news: choice => changeNewsPing(env, transport, requester, now, choice),
    goalMessages: choice => setGoalMessages(requester, choice, now),
    profile: () => requester.trim() === "" ? Effect.succeed(null) : memberProfile(actor),
  });

  return [
    chatTool(manageMyCharactersAction, characterServices),
    chatTool(setMySettingsAction, settingsServices),
  ];
}
