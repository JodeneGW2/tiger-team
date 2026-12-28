import * as Schema from "effect/Schema";
import { positiveInt } from "./schema.ts";

const snowflake = Schema.String.check(Schema.isPattern(/^\d{17,20}$/u));

export const relayMessageSchema = Schema.Struct({
  id: snowflake,
  guild_id: Schema.optional(snowflake),
  channel_id: snowflake,
  author: Schema.Struct({
    id: snowflake,
    username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
    bot: Schema.optional(Schema.Boolean),
  }),
  member: Schema.optional(Schema.Struct({
    nick: Schema.optional(Schema.NullOr(Schema.String)),
  })),
  content: Schema.String.check(Schema.isMaxLength(4_000)),
  mentions: Schema.Array(Schema.Struct({ id: snowflake })).check(Schema.isMaxLength(100)),
  webhook_id: Schema.optional(snowflake),
  has_attachments: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.Int),
  message_reference: Schema.optional(Schema.Struct({
    message_id: snowflake,
    channel_id: Schema.optional(snowflake),
    guild_id: Schema.optional(snowflake),
  })),
});

export const relayEventSchema = Schema.Struct({ type: Schema.Literal("event"), message: relayMessageSchema });

export const relayClaimSchema = Schema.Struct({ type: Schema.Literal("claim") });

export const relayLeaseSchema = Schema.Struct({ type: Schema.Literal("lease"), generation: positiveInt });

export const relayReleaseSchema = Schema.Struct({ type: Schema.Literal("release"), generation: positiveInt });

export const RELAY_STATUS = { refused: 400, disabled: 404, fenced: 409 } as const;
