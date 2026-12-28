import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { patchOriginalResponse, type DiscordActionRow, type DiscordEmbed, type DiscordFetch, type DiscordMessagePayload } from "@tiger/core/discord";
import { LeaseLost } from "./capabilities/lease.ts";
import { failureCode } from "./background-failures.ts";
import { deferPlainWork, type WaitUntilContext } from "./stores/d1.ts";
import type { AwayParserEnv } from "./away-parser.ts";
import type { BountyEnv } from "./bounty-board.ts";
import type { ChannelPostEnv } from "./channel-posts.ts";
import type { LootBoardEnv } from "./loot-board.ts";
import type { SurveyEnv } from "./survey.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import type { ReviewCommandEnv } from "./review-commands.ts";
import type { RequestEnv } from "./bot-requests.ts";
import type { PreparationEnv } from "./preparation-commands.ts";
import type { EventAppEnv } from "./events.ts";
import type { CommandComponentMessage } from "./command-dispatch.ts";

export interface CommandInput {
  readonly id: string;
  readonly actorId: string;
  readonly token: string;
  readonly channelId: string | null;
  readonly guildId?: string | null;
  readonly name: string;
  readonly path: readonly string[];
  readonly values: ReadonlyMap<string, string | number | boolean>;
  readonly users: Readonly<Record<string, { readonly id: string; readonly username: string }>>;
}

export type CommandEnv = RaidJobEnv & RequestEnv & PreparationEnv & EventAppEnv & ReviewCommandEnv & DiscordAdminEnv
  & AwayParserEnv & BountyEnv & ChannelPostEnv & LootBoardEnv & SurveyEnv;

export interface CommandContext {
  readonly env: CommandEnv;
  readonly context: WaitUntilContext;
  readonly transport: DiscordFetch;
  readonly now: string;
}

export interface CommandComponentInput {
  readonly id: string;
  readonly type: 3 | 5;
  readonly actorId: string;
  readonly token: string;
  readonly channelId: string | null;
  readonly guildId?: string | null;
  readonly customId: string;
  readonly values: ReadonlyMap<string, string>;
  readonly selectedValues: readonly string[];
  readonly selected?: ReadonlyMap<string, readonly string[]>;
  readonly messageId: string | null;
  readonly message?: CommandComponentMessage;
}

export interface DiscordStringSelectOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string | undefined;
  readonly default?: boolean | undefined;
}

export interface DiscordStringSelectComponent {
  readonly type: 3;
  readonly custom_id: string;
  readonly options: readonly DiscordStringSelectOption[];
  readonly placeholder?: string | undefined;
  readonly min_values?: number | undefined;
  readonly max_values?: number | undefined;
  readonly disabled?: boolean | undefined;
}

export interface DiscordStringSelectActionRow {
  readonly type: 1;
  readonly components: readonly DiscordStringSelectComponent[];
}

export type CommandReplyActionRow = DiscordActionRow | DiscordStringSelectActionRow;

interface ReplyData {
  readonly content: string;
  readonly flags: 64;
  readonly allowed_mentions: { readonly parse: readonly [] };
  components?: readonly CommandReplyActionRow[];
  embeds?: readonly DiscordEmbed[];
}

export function commandReply(
  content: string,
  components?: readonly CommandReplyActionRow[],
  embeds?: readonly DiscordEmbed[],
): Response {
  if (content.length > 2_000) {
    throw new RangeError("Command reply exceeds Discord's content limit");
  }

  const data: ReplyData = { content, flags: 64, allowed_mentions: { parse: [] } };

  if (components !== undefined) data.components = components;

  if (embeds !== undefined) data.embeds = embeds;

  return Response.json({ type: 4, data });
}

export function pickerRow(
  customId: string,
  placeholder: string,
  options: readonly DiscordStringSelectOption[],
): DiscordStringSelectActionRow {
  return { type: 1, components: [{ type: 3, custom_id: customId, placeholder, min_values: 1, max_values: 1, options }] };
}

export function stringOption(input: CommandInput, name: string): string | undefined {
  const value = input.values.get(name);

  return Predicate.isString(value) ? value : undefined;
}

const decodeIntOption = Schema.decodeUnknownOption(Schema.Int);

export function integerOption(input: CommandInput, name: string): number | undefined {
  const value = decodeIntOption(input.values.get(name));

  return Option.isSome(value) ? value.value : undefined;
}

export async function signCommandId(scope: string, action: string, reference: string, secret: string): Promise<string> {
  const body = `tiger-team:command:${scope}:${action}:${reference}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const signature = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const id = `${body}:${signature}`;

  if (id.length > 100) throw new RangeError("Command component identifier is too long");

  return id;
}

export function parseCommandId(id: string): { readonly scope: string; readonly action: string; readonly reference: string; readonly signature: string } | null {
  const match = /^tiger-team:command:([a-z-]+):([a-z-]+):([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]{43})$/.exec(id);
  const scope = match?.[1];
  const action = match?.[2];
  const reference = match?.[3];
  const signature = match?.[4];

  return scope && action && reference && signature ? { scope, action, reference, signature } : null;
}

export async function verifyCommandId(id: string, secret: string): Promise<{ readonly scope: string; readonly action: string; readonly reference: string } | null> {
  const parsed = parseCommandId(id);

  if (parsed === null) return null;
  const { scope, action, reference, signature } = parsed;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(atob(signature.replaceAll("-", "+").replaceAll("_", "/") + "="), character => character.charCodeAt(0));
  const valid = await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(`tiger-team:command:${scope}:${action}:${reference}`));

  return valid ? { scope, action, reference } : null;
}

const completedResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literals([4, 7]),
    data: looseStruct({ content: Schema.String.check(Schema.isMaxLength(2_000)), flags: Schema.optional(Schema.Finite) }),
  }),
  Schema.Struct({ type: Schema.Literal(5) }),
]);

const decodeCompletedResponse = Schema.decodeUnknownSync(completedResponse);

async function replyPayload(work: () => Promise<Response | null>): Promise<DiscordMessagePayload | null> {
  try {
    const response = await work();

    if (response === null) throw new Error("No command handler matched");

    const result = decodeCompletedResponse(await response.json());

    if (result.type === 5) return null;

    const { flags: _flags, ...data } = result.data;

    return { ...data, allowed_mentions: { parse: [] } };
  } catch (error) {
    if (error instanceof LeaseLost) throw error;

    console.error(JSON.stringify({ event: "command_reply", outcome: "failure", error: failureCode(error) }));

    return {
      content: "That didn't go through. Check where things stand before you try again.",
      allowed_mentions: { parse: [] },
    };
  }
}

function finishCommandReply(
  token: string,
  ctx: CommandContext,
  work: () => Promise<Response | null>,
  deadline: number,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const payload = yield* Effect.tryPromise({ try: () => replyPayload(work), catch: error => error }).pipe(
      Effect.catch(error => error instanceof LeaseLost ? Effect.die(error) : Effect.die(new Error("Command reply payload failed"))),
    );

    if (payload === null) return;

    const response = yield* patchOriginalResponse({
      applicationId: ctx.env.DISCORD_APPLICATION_ID,
      token,
      payload,
      transport: ctx.transport,
      deadline,
    });

    if (!response.ok) return yield* Effect.fail(new Error("Discord command response could not be updated"));
  }).pipe(
    Effect.catch(error => Effect.sync(() => {
      console.error(JSON.stringify({ event: "command_reply", outcome: "update_failed", error: failureCode(error) }));
    })),
  );
}

export function deferCommandReply(
  input: { readonly token: string },
  ctx: CommandContext,
  work: () => Promise<Response | null>,
  options: { readonly update?: boolean } = {},
): Response {
  deferPlainWork(ctx.context, finishCommandReply(input.token, ctx, work, Date.now() + 25_000));

  return Response.json(options.update === true ? { type: 6 } : { type: 5, data: { flags: 64 } });
}
