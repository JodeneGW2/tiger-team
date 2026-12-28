import * as Schema from "effect/Schema";

export const activityTokenSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));

export const activityAttempt = {
  path: "api/attempt",
  reply: Schema.Struct({ attempt: Schema.String, expiresAt: Schema.String }),
} as const;

export const activitySession = {
  path: "api/session",
  request: Schema.Struct({ attempt: activityTokenSchema, code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)) }),
  replyFields: { discordAccessToken: Schema.String, sessionToken: Schema.String, expiresAt: Schema.String },
} as const;

export const activityLogout = { path: "api/logout" } as const;

export const ACTIVITY_EVENTS_PATH = "events/api/";

export type ActivitySessionReply<Bootstrap> = Schema.Struct.Type<typeof activitySession.replyFields> & { readonly bootstrap: Bootstrap };
