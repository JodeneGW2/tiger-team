import * as Schema from "effect/Schema";
import { Snowflake } from "./discord-id.ts";
import { positiveInt } from "./schema.ts";

export const relayMessageSchema = Schema.Struct({
  id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  channel_id: Snowflake,
  author: Schema.Struct({
    id: Snowflake,
    username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
    bot: Schema.optional(Schema.Boolean),
  }),
  member: Schema.optional(Schema.Struct({
    nick: Schema.optional(Schema.NullOr(Schema.String)),
  })),
  content: Schema.String.check(Schema.isMaxLength(4_000)),
  mentions: Schema.Array(Schema.Struct({ id: Snowflake })).check(Schema.isMaxLength(100)),
  webhook_id: Schema.optional(Snowflake),
  has_attachments: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.Int),
  message_reference: Schema.optional(Schema.Struct({
    message_id: Snowflake,
    channel_id: Schema.optional(Snowflake),
    guild_id: Schema.optional(Snowflake),
  })),
});

export const relayEventSchema = Schema.Struct({ type: Schema.Literal("event"), message: relayMessageSchema });

export const relayClaimSchema = Schema.Struct({ type: Schema.Literal("claim") });

export const relayLeaseSchema = Schema.Struct({ type: Schema.Literal("lease"), generation: positiveInt });

export const relayReleaseSchema = Schema.Struct({ type: Schema.Literal("release"), generation: positiveInt });

export const RELAY_STATUS = { refused: 400, disabled: 404, fenced: 409 } as const;
