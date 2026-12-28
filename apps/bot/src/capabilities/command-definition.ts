import * as Schema from "effect/Schema";
import {
  DISCORD_BOOLEAN_OPTION_TYPE,
  DISCORD_CHANNEL_OPTION_TYPE,
  DISCORD_CHAT_INPUT_COMMAND_TYPE,
  DISCORD_INTEGER_OPTION_TYPE,
  DISCORD_ROLE_OPTION_TYPE,
  DISCORD_STRING_OPTION_TYPE,
  DISCORD_SUBCOMMAND_GROUP_TYPE,
  DISCORD_SUBCOMMAND_TYPE,
  DISCORD_USER_OPTION_TYPE,
} from "./command-types.ts";
import { inWireOrder } from "./contract.ts";

const Named = { name: Schema.String, description: Schema.String };

const Field = { ...Named, required: Schema.optionalKey(Schema.Boolean) };

const Text = Schema.Struct({
  type: Schema.Literal(DISCORD_STRING_OPTION_TYPE), ...Field,
  choices: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
  max_length: Schema.optionalKey(Schema.Int),
  autocomplete: Schema.optionalKey(Schema.Boolean),
});

const Integer = Schema.Struct({
  type: Schema.Literal(DISCORD_INTEGER_OPTION_TYPE), ...Field,
  min_value: Schema.optionalKey(Schema.Int),
  max_value: Schema.optionalKey(Schema.Int),
  autocomplete: Schema.optionalKey(Schema.Boolean),
});

const User = Schema.Struct({ type: Schema.Literal(DISCORD_USER_OPTION_TYPE), ...Field });

const Primitive = Schema.Union([
  Text,
  Integer,
  Schema.Struct({ type: Schema.Literal(DISCORD_BOOLEAN_OPTION_TYPE), ...Field }),
  User,
  Schema.Struct({ type: Schema.Literal(DISCORD_CHANNEL_OPTION_TYPE), ...Field, channel_types: Schema.optionalKey(Schema.Array(Schema.Int)) }),
  Schema.Struct({ type: Schema.Literal(DISCORD_ROLE_OPTION_TYPE), ...Field }),
]);

const Subcommand = Schema.Struct({ type: Schema.Literal(DISCORD_SUBCOMMAND_TYPE), ...Named, options: Schema.optionalKey(Schema.Array(Primitive)) });

const Group = Schema.Struct({ type: Schema.Literal(DISCORD_SUBCOMMAND_GROUP_TYPE), ...Named, options: Schema.Array(Subcommand) });

const Command = {
  type: Schema.Literal(DISCORD_CHAT_INPUT_COMMAND_TYPE), ...Named,
  integration_types: Schema.Array(Schema.Literal(0)),
  contexts: Schema.Array(Schema.Literals([0, 1])),
};

const Registration = Schema.Union([
  Schema.Struct({ ...Command, options: Schema.optionalKey(Schema.Array(Primitive)) }),
  Schema.Struct({ ...Command, options: Schema.Array(Schema.Union([Subcommand, Group])), default_member_permissions: Schema.optionalKey(Schema.String) }),
]);

export type StringOption = typeof Text.Type;

export type UserOption = typeof User.Type;

export type PrimitiveOption = typeof Primitive.Type;

export type DiscordSubcommand = typeof Subcommand.Type;

export type DiscordSubcommandGroup = typeof Group.Type;

export type DiscordApplicationCommand = typeof Registration.Type;

export const CommandList = Schema.Array(inWireOrder(Registration));
