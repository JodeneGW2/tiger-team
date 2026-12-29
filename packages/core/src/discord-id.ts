import * as Schema from "effect/Schema";

export const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/u;

export const Snowflake = Schema.String.check(Schema.isPattern(DISCORD_SNOWFLAKE_PATTERN));
