import { activityMode, type ActivityMode } from "./events-activity-mode.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { COMMAND_DEFINITIONS } from "./commands.ts";
import { discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";

const DISCORD_BOT_TOKEN_ENV = "DISCORD_BOT_TOKEN";

const DISCORD_APPLICATION_ID_ENV = "DISCORD_APPLICATION_ID";

const DISCORD_GUILD_ID_ENV = "DISCORD_GUILD_ID";

type RegistrationVariable =
  | typeof DISCORD_BOT_TOKEN_ENV
  | typeof DISCORD_APPLICATION_ID_ENV
  | typeof DISCORD_GUILD_ID_ENV;

export interface RegistrationTarget {
  readonly applicationId: string;
  readonly guildId: string;
}

export interface RegistrationResult {
  readonly status: number;
  readonly commandCount: number;
  readonly changed: boolean;
}

function requiredValue(value: string | undefined, name: RegistrationVariable): string {
  const trimmed = value?.trim();

  if (trimmed === undefined || trimmed.length === 0) {
    throw new Error(`Missing ${name}.`);
  }

  return trimmed;
}

function requiredDiscordIdentifier(value: string, label: string): string {
  if (!/^\d{1,20}$/.test(value)) {
    throw new Error(`${label} must be a Discord snowflake.`);
  }

  return value;
}

export function registrationTarget(
  defaults: Readonly<Record<typeof DISCORD_APPLICATION_ID_ENV | typeof DISCORD_GUILD_ID_ENV, string>>,
  environment: Readonly<Partial<Record<RegistrationVariable, string>>>,
): RegistrationTarget {
  return {
    applicationId: requiredDiscordIdentifier(
      requiredValue(environment[DISCORD_APPLICATION_ID_ENV] ?? defaults[DISCORD_APPLICATION_ID_ENV], DISCORD_APPLICATION_ID_ENV),
      "Application ID",
    ),
    guildId: requiredDiscordIdentifier(
      requiredValue(environment[DISCORD_GUILD_ID_ENV] ?? defaults[DISCORD_GUILD_ID_ENV], DISCORD_GUILD_ID_ENV),
      "Guild ID",
    ),
  };
}

const choiceSchema = Schema.Struct({ name: Schema.String, value: Schema.Union([Schema.String, Schema.Finite]) });

interface RegisteredOption {
  readonly type: number;
  readonly name: string;
  readonly description: string;
  readonly required?: boolean | undefined;
  readonly choices?: readonly (typeof choiceSchema.Type)[] | undefined;
  readonly min_value?: number | undefined;
  readonly max_value?: number | undefined;
  readonly max_length?: number | undefined;
  readonly autocomplete?: boolean | undefined;
  readonly options?: readonly RegisteredOption[] | undefined;
}

type RegisteredCommand = typeof commandSchema.Type;

export const COMMAND_REGISTRATION = {
  global: COMMAND_DEFINITIONS.filter(command => !["activity", "dungeon", "events"].includes(command.name)),
  guild: COMMAND_DEFINITIONS.flatMap(command => {
    if (command.name !== "events") return [];
    const { contexts: _contexts, integration_types: _integrationTypes, ...definition } = command;

    return [definition];
  }),
} as const;

export function commandRegistration(mode: ActivityMode) {
  const entry: RegisteredCommand = { type: 4, name: "launch", description: "Browse guild events and organize a run.", handler: 1, integration_types: [0], contexts: [0] };

  return { guild: COMMAND_REGISTRATION.guild, global: [...COMMAND_REGISTRATION.global, ...mode === "disabled" ? [] : [entry]] };
}

interface ComparableOption {
  readonly type: number;
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly choices: readonly (typeof choiceSchema.Type)[];
  readonly min_value: number | null;
  readonly max_value: number | null;
  readonly max_length: number | null;
  readonly autocomplete: boolean;
  readonly options: readonly ComparableOption[];
}

const optionSchema: Schema.Codec<RegisteredOption> = Schema.suspend(() => Schema.Struct({
  type: Schema.Finite, name: Schema.String, description: Schema.String, required: Schema.optional(Schema.Boolean),
  choices: Schema.optional(Schema.Array(choiceSchema)), min_value: Schema.optional(Schema.Finite), max_value: Schema.optional(Schema.Finite),
  max_length: Schema.optional(Schema.Finite), autocomplete: Schema.optional(Schema.Boolean),
  options: Schema.optional(Schema.Array(optionSchema)),
}));

function commandOption(option: RegisteredOption): ComparableOption {

  return {
    type: option.type, name: option.name, description: option.description,
    required: option.required ?? false,
    choices: option.choices?.map(choice => ({ name: choice.name, value: choice.value })) ?? [],
    min_value: option.min_value ?? null, max_value: option.max_value ?? null,
    max_length: option.max_length ?? null, autocomplete: option.autocomplete ?? false,
    options: option.options?.map(commandOption) ?? [],
  };
}

const commandSchema = Schema.Struct({ handler: Schema.optional(Schema.Literals([1, 2])), type: Schema.Finite, name: Schema.String, description: Schema.String, default_member_permissions: Schema.optional(Schema.NullOr(Schema.String)), integration_types: Schema.optional(Schema.Array(Schema.Finite)), contexts: Schema.optional(Schema.NullOr(Schema.Array(Schema.Finite))), options: Schema.optional(Schema.Array(optionSchema)) }).check(Schema.makeFilter(command => command.type !== 4 || command.handler !== undefined));

const decodeErrorCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.optional(Schema.Finite) }));

const decodeCommands = Schema.decodeUnknownOption(Schema.Array(commandSchema));

function commandPayload(command: RegisteredCommand) {
  return {
    type: command.type, name: command.name, description: command.description, handler: command.handler ?? null,
    default_member_permissions: command.default_member_permissions ?? null,
    integration_types: command.integration_types ?? [0],
    contexts: command.contexts ?? null,
    options: command.options?.map(commandOption) ?? [],
  };
}

export function commandsMatch(registered: readonly RegisteredCommand[], definitions: readonly RegisteredCommand[] = COMMAND_DEFINITIONS): boolean {
  if (registered.length !== definitions.length) return false;
  const byName = (left: { readonly name: string; readonly type: number }, right: { readonly name: string; readonly type: number }): number => left.type - right.type || left.name.localeCompare(right.name);

  return JSON.stringify(registered.toSorted(byName).map(commandPayload)) === JSON.stringify(definitions.toSorted(byName).map(commandPayload));
}

export function buildCommandUrl(target: RegistrationTarget): URL {
  const applicationId = requiredDiscordIdentifier(target.applicationId, "Application ID");

  return new URL(`${DISCORD_API}/applications/${applicationId}/commands`);
}

export function buildGuildCommandUrl(target: RegistrationTarget): URL {
  const applicationId = requiredDiscordIdentifier(target.applicationId, "Application ID");
  const guildId = requiredDiscordIdentifier(target.guildId, "Guild ID");

  return new URL(
    `${DISCORD_API}/applications/${applicationId}/guilds/${guildId}/commands`,
  );
}

async function registrationFailure(response: Response): Promise<Error> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = decodeErrorCode(body);
  const code = Option.isSome(parsed) ? parsed.value.code : undefined;

  return new Error(`Discord command registration failed: HTTP ${response.status}${code === undefined ? "" : `, Discord code ${code}`}.`);
}

function sendCommandRequest(url: URL, method: "GET" | "PUT", token: string, fetcher: DiscordFetch, body: readonly RegisteredCommand[], proxy = false): Effect.Effect<Response, Error> {
  const directToken = token.trim();

  if (directToken.length === 0 && !proxy) return Effect.fail(new Error("Run registration through Agent Vault or supply DISCORD_BOT_TOKEN."));
  const headers = new Headers();
  const init: RequestInit = { method, headers };

  if (directToken) headers.set("Authorization", `Bot ${directToken}`);

  if (method === "PUT") {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }

  return discordFetchWithRetry(fetcher, url.toString(), init).pipe(
    Effect.mapError((cause) => new Error("Discord command registration could not reach the API.", { cause })),
    Effect.flatMap(response =>
      response.ok
        ? Effect.succeed(response)
        : Effect.flatMap(
            Effect.tryPromise({
              try: () => registrationFailure(response),
              catch: (cause) => new Error(`Discord command registration failed: HTTP ${response.status}.`, { cause }),
            }),
            Effect.fail,
          ),
    ),
  );
}

function registrationScopes(target: RegistrationTarget, mode: ActivityMode) {
  const manifest = commandRegistration(mode);

  return [
    { url: buildGuildCommandUrl(target), definitions: manifest.guild },
    { url: buildCommandUrl(target), definitions: manifest.global },
  ];
}

function readCommands(url: URL, token: string, fetcher: DiscordFetch, proxy: boolean): Effect.Effect<readonly RegisteredCommand[], Error> {
  return Effect.gen(function* () {
    const response = yield* sendCommandRequest(url, "GET", token, fetcher, [], proxy);

    const raw = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new Error("Discord command list was invalid.", { cause }),
    });

    const parsed = decodeCommands(raw);

    if (Option.isNone(parsed)) return yield* Effect.fail(new Error("Discord command list was invalid."));

    return parsed.value;
  });
}

export function syncCommands(target: RegistrationTarget, token: string, fetcher: DiscordFetch, proxy = false, mode: ActivityMode = "disabled"): Effect.Effect<RegistrationResult, Error> {
  return Effect.gen(function* () {
    const scopes = yield* Effect.all(registrationScopes(target, activityMode(mode)).map(scope =>
      Effect.map(readCommands(scope.url, token, fetcher, proxy), registered => ({ ...scope, registered }))), { concurrency: "unbounded" });

    for (const scope of scopes) {
      const primary = scope.registered.filter(command => command.type === 4);

      if (primary.length > 1 || scope.url.pathname.includes("/guilds/") && primary.length !== 0) return yield* Effect.fail(new Error("Discord entry point list was invalid."));
    }

    let changed = false;

    for (const scope of scopes) {
      const primary = scope.registered.filter(command => command.type === 4);

      const definitions = mode === "disabled" && !scope.url.pathname.includes("/guilds/") ? [...scope.definitions, ...primary] : scope.definitions;

      if (commandsMatch(scope.registered, definitions)) continue;
      yield* sendCommandRequest(scope.url, "PUT", token, fetcher, definitions, proxy);
      changed = true;
    }

    return { status: 200, commandCount: COMMAND_DEFINITIONS.length, changed };
  });
}
