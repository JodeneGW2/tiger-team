import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import * as Schema from "effect/Schema";

export const Snowflake = Schema.String.check(Schema.isPattern(DISCORD_SNOWFLAKE_PATTERN));
