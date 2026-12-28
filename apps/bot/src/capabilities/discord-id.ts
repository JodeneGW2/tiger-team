import * as Schema from "effect/Schema";

const discordId = /^\d{17,20}$/u;

export const Snowflake = Schema.String.check(Schema.isPattern(discordId));
