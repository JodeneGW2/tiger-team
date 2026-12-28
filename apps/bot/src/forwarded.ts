import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { looseStruct } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { isWarcraftLogsUrl } from "./capabilities/warcraftlogs-policy.ts";

export const FORWARD_WINDOW_MS = 60_000;

const optionalText = Schema.optional(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const snapshot = Schema.Struct({
  message: Schema.Struct({
    content: optionalText,
    attachments: Schema.optional(Schema.Array(Schema.Unknown)).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
    embeds: Schema.optional(Schema.Array(looseStruct({ title: optionalText, description: optionalText, url: optionalText }))).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  }),
});

const visible = (text: string) => text.replace(/\p{Cf}/gu, "").trim();

const forwardableInput = looseStruct({
  content: Schema.String,
  attachments: Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  embeds: Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  message_snapshots: Schema.optional(Schema.Array(snapshot)).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
});

const forwardableOutput = looseStruct({
  content: Schema.String,
  attachments: Schema.Array(Schema.Unknown),
  embeds: Schema.Array(Schema.Unknown),
});

export const forwardable = forwardableInput.pipe(
  Schema.decodeTo(
    forwardableOutput,
    SchemaTransformation.transform({
      decode: ({ message_snapshots: snapshots, ...item }) => {
        const copy = snapshots?.[0]?.message;

        if (copy === undefined) return item;
        const text = visible(copy.content ?? "");
        const copyEmbeds = copy.embeds ?? [];
        const copyAttachments = copy.attachments ?? [];
        const card = copyEmbeds.flatMap(embed => (isWarcraftLogsUrl(embed.url) ? [embed.url] : [embed.title, embed.description, embed.url]).map(part => visible(part ?? "")));
        const lines: string[] = [];

        for (const line of [text, ...card]) if (line !== "" && !lines.some(kept => kept.includes(line))) lines.push(line);

        return {
          ...item,
          content: [item.content, lines.length > 0 ? ["[forwarded message]", ...lines].join("\n") : ""].filter(part => part.trim() !== "").join("\n"),
          attachments: [...item.attachments, ...copyAttachments],
          embeds: [...item.embeds, ...copyEmbeds],
        };
      },
      encode: value => value,
    }),
  ),
);

const decodeForwardableOption = Schema.decodeUnknownOption(forwardable);

export const foldForward = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Unknown,
    SchemaTransformation.transform({
      decode: input => {
        const folded = decodeForwardableOption(input);

        return Option.isSome(folded) ? folded.value : input;
      },
      encode: value => value,
    }),
  ),
);

export const withForwards = <T extends Schema.Top>(schema: T) => foldForward.pipe(Schema.decodeTo(schema));

export const previousMessage = Schema.Struct({
  id: Snowflake,
  channel_id: Schema.String,
  author: Schema.Struct({ id: Schema.String }),
  message_reference: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.Int) })),
  message_snapshots: Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

export const sentAt = (id: string) => Number((BigInt(id) >> 22n) + 1_420_070_400_000n);

export function isForwardBefore(item: typeof previousMessage.Type, mention: { readonly id: string; readonly channelId: string; readonly author: string }): boolean {
  const gap = sentAt(mention.id) - sentAt(item.id);

  return item.channel_id === mention.channelId && item.author.id === mention.author && item.message_reference?.type === 1 && item.message_snapshots.length > 0
    && gap >= 0 && gap <= FORWARD_WINDOW_MS;
}
