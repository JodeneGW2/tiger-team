import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { CREW_NAMES, CREWS, type CrewSlug } from "@tiger/core/crews";
import type { DiscordFetch } from "@tiger/core/discord";
import { sendDiscordRequest } from "./discord-rest.ts";
import { logBotEvent, memberLabel, plainName } from "./bot-log.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { commandReply, stringOption, type CommandInput } from "./command-context.ts";
import { setCrew } from "./domain/members.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { MembershipStore } from "./stores/membership-store.ts";

export interface CrewEnv {
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_CREW_ROLE_IDS?: string | undefined;
}

type CrewRoles =
  | { readonly kind: "off" }
  | { readonly kind: "invalid" }
  | { readonly kind: "on"; readonly roles: Readonly<Record<CrewSlug, string>> };

const crewRoleSchema = Schema.Struct({ onyx: Snowflake, amber: Snowflake }).check(
  Schema.makeFilter(map => map.onyx !== map.amber),
);

const decodeCrewRolesOption = Schema.decodeUnknownOption(Schema.fromJsonString(crewRoleSchema), strictFields);

export function crewRoles(env: Pick<CrewEnv, "DISCORD_CREW_ROLE_IDS">): CrewRoles {
  if (env.DISCORD_CREW_ROLE_IDS === undefined || env.DISCORD_CREW_ROLE_IDS === "") return { kind: "off" };

  const parsed = decodeCrewRolesOption(env.DISCORD_CREW_ROLE_IDS);

  return Option.isSome(parsed) ? { kind: "on", roles: parsed.value } : { kind: "invalid" };
}

const syncCrewRoles = <R>(env: CrewEnv, memberId: string, crew: CrewSlug | null, transport: DiscordFetch<R>): Effect.Effect<"updated" | "not_set" | "invalid", Error, R> =>
  Effect.gen(function* () {
    const map = crewRoles(env);

    if (map.kind === "invalid") {
      console.warn(JSON.stringify({ event: "crew_role_map", outcome: "invalid" }));

      return "invalid";
    }

    if (map.kind === "off") return "not_set";
    const base = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(memberId)}/roles`;

    for (const slug of CREWS) {
      const method = slug === crew ? "PUT" : "DELETE";
      const response = yield* sendDiscordRequest(env, transport, method, `${base}/${encodeURIComponent(map.roles[slug])}`);

      if (response.redirected || (!response.ok && !(method === "DELETE" && response.status === 404))) return yield* Effect.fail(new Error("A Discord crew role could not be changed"));
    }

    return "updated";
  });

type CrewRoleOutcome = "updated" | "not_set" | "invalid" | "failed";

type CrewAssignment =
  | { readonly kind: "refused"; readonly reason: "not_officer" | "unknown_member" }
  | { readonly kind: "set"; readonly name: string; readonly roles: CrewRoleOutcome };

export const CREW_REFUSALS: Readonly<Record<Extract<CrewAssignment, { kind: "refused" }>["reason"], string>> = {
  not_officer: "Only an officer or the GM can set a crew. Nothing was changed.",
  unknown_member: "That member is not on the active roster. Nothing was changed.",
};

export const assignCrew = <R>(
  env: CrewEnv,
  transport: DiscordFetch<R>,
  input: { readonly actorId: string; readonly memberId: string; readonly crew: CrewSlug | null; readonly key: string; readonly now: string },
): Effect.Effect<CrewAssignment, D1Failed, MembershipStore | BotLogStore | R> =>
  Effect.gen(function* () {
    const outcome = yield* setCrew({ member_id: input.actorId }, { memberId: input.memberId, crew: input.crew, now: input.now });

    if (outcome !== "set") return { kind: "refused", reason: outcome };
    const botLog = yield* BotLogStore;
    const displayName = yield* botLog.readMemberDisplayName(input.memberId);
    const name = displayName ?? input.memberId;

    const roles: CrewRoleOutcome = yield* syncCrewRoles(env, input.memberId, input.crew, transport).pipe(
      Effect.catch(() => Effect.succeed<CrewRoleOutcome>("failed")),
    );

    yield* Effect.gen(function* () {
      const label = yield* memberLabel(input.actorId);

      yield* logBotEvent(`crew:${input.key}`, `${label} put ${plainName(name)} in ${crewLabel(input.crew)}. Discord roles ${roles === "updated" ? "updated" : "not updated"}.`, input.now);
    }).pipe(
      Effect.catch(() => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "crew_log", outcome: "failed" }));
      })),
    );

    return { kind: "set", name, roles };
  });

export function crewLabel(crew: CrewSlug | null): string {
  return crew === null ? "no crew" : `the ${CREW_NAMES[crew]} crew`;
}

const ROLE_TEXT: Readonly<Record<CrewRoleOutcome, string>> = {
  updated: "Discord roles updated.",
  not_set: "Discord roles were not changed: DISCORD_CREW_ROLE_IDS is not set.",
  invalid: "Discord roles were not changed: DISCORD_CREW_ROLE_IDS is not valid. It needs the onyx and amber role IDs, two different ones. The role check also stays off until the GM fixes it.",
  failed: "The record is saved, but Discord refused the role change. The next role check tries again.",
};

export function crewMessage(result: Extract<CrewAssignment, { kind: "set" }>, crew: CrewSlug | null): string {
  return `${plainName(result.name)} is now in ${crewLabel(crew)}. ${ROLE_TEXT[result.roles]}`;
}

const decodeCrewChoiceOption = Schema.decodeUnknownOption(Schema.Literals([...CREWS, "none"]));

export const crewCommand = (
  input: CommandInput,
  env: CrewEnv,
  transport: DiscordFetch,
): Effect.Effect<Response, never, MembershipStore | BotLogStore> => {
  const member = stringOption(input, "member");
  const chosen = decodeCrewChoiceOption(stringOption(input, "crew"));

  if (member === undefined || Option.isNone(chosen)) return Effect.succeed(commandReply("Pick a member and a crew."));
  const crew = chosen.value === "none" ? null : chosen.value;

  return assignCrew(env, transport, { actorId: input.actorId, memberId: member, crew, key: input.id, now: new Date().toISOString() }).pipe(
    Effect.map(result => commandReply(result.kind === "refused" ? CREW_REFUSALS[result.reason] : crewMessage(result, crew))),
    Effect.catch(() => Effect.succeed(commandReply("The bot didn't get an answer. Try again in a minute."))),
  );
};
