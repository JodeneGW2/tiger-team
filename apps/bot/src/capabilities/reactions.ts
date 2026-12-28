import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { defineAgentContract } from "./agent.ts";
import { implement, lazyValue, strictFields, type Operation } from "./contract.ts";
import { strictParameters } from "./effect-parameters.ts";
import { isLeaseStop } from "./lease.ts";
import { callIdOrNew } from "./tool-call.ts";

const unicodeEmoji = lazyValue(() => new RegExp("^\\p{RGI_Emoji}$", "v"));

function isUnicodeEmoji(value: string): boolean {
  return unicodeEmoji().test(value);
}

const CUSTOM_EMOJI = /^(?:<a?:)?:?([\w~]{2,32}):?(?::(\d{17,20})>?)?$/u;

const CLAIM_TRIES = 2;

const SERVER_EMOJI_LIMIT = 60;

const WRITE = { readOnly: false } as const;

const Status = Schema.Struct({
  status: Schema.Literals(["queued", "cooldown", "unavailable", "no_match", "repeat"]),
  hint: Schema.optionalKey(Schema.String),
});

type StatusName = typeof Status.Type["status"];

const status = (value: StatusName, hint?: string): typeof Status.Type => hint === undefined ? { status: value } : { status: value, hint };

const refuse = (error: string) => Effect.fail({ error });

const emojiLabel = (emoji: string) => emoji.includes(":") ? `:${emoji.split(":")[0]}:` : emoji;

export interface ServerEmoji {
  readonly id: string;
  readonly name: string;
}

export function serverEmojiLabels(emojis: readonly ServerEmoji[]): string[] {
  return emojis.slice(0, SERVER_EMOJI_LIMIT).map(item => `:${item.name}:`);
}

export class Reacting extends Context.Service<Reacting, {
  readonly serverEmojis: () => Operation<readonly ServerEmoji[] | null>;
  readonly recent: () => Operation<readonly string[]>;
  readonly queue: (emoji: string, callId: string) => Operation<"queued" | "cooldown">;
  readonly callId?: string | undefined;
}>()("tiger/capabilities/Reacting") {}

function reactionEmoji(jobs: Reacting["Service"], text: string): Operation<string, { readonly error: string }> {
  return Effect.gen(function*() {
    const emoji = text.trim();

    if (isUnicodeEmoji(emoji)) return emoji;
    const custom = CUSTOM_EMOJI.exec(emoji);

    if (custom === null) return yield* refuse("Give one standard emoji, or the name of a custom emoji of this server.");
    const emojis = yield* jobs.serverEmojis();

    if (emojis === null) return yield* refuse("The server emojis could not be read. Use a standard emoji.");
    const [, name, id] = custom;
    const match = emojis.find(item => id === undefined ? item.name.toLowerCase() === name?.toLowerCase() : item.id === id);

    if (match !== undefined) return `${match.name}:${match.id}`;

    return yield* refuse(`No custom emoji of this server has that name. Server emojis: ${serverEmojiLabels(emojis).join(" ") || "none"}. Or use a standard emoji.`);
  });
}

const ReactInput = Schema.Struct({
  emoji: Schema.String.check(Schema.isMaxLength(100)),
});

const reactContract = defineAgentContract({
  name: "react",
  description: "Add one emoji reaction to the caller's message. Use a standard emoji or a custom :name: from serverEmojis in the request data. The bot adds it after your text. React only when it fits the message. Pick a different emoji if the result is \"repeat\". Skip serious, sad, or angry messages.",
  input: ReactInput,
  parameters: strictParameters(ReactInput),
  decodeOptions: strictFields,
  output: Status,
  failure: Schema.Struct({ error: Schema.String }),
  annotations: WRITE,
});

export const reactAction = implement(reactContract, ({ emoji }) => Effect.gen(function*() {
  const jobs = yield* Reacting;
  const reaction = yield* reactionEmoji(jobs, emoji);
  const recent = yield* jobs.recent();

  if (recent.includes(reaction)) {
    return status("repeat", `You used ${recent.map(emojiLabel).join(" ")} in your last reactions. Pick a different emoji that fits this message, or skip the reaction.`);
  }

  return status(yield* jobs.queue(reaction, callIdOrNew(jobs.callId)));
}));

export class GifQueue extends Context.Service<GifQueue, {
  readonly query: (phrase: string | undefined, wow: boolean) => string | null;
  readonly keyFor: (callId: string) => string;
  readonly live: () => Operation<{ readonly key: string; readonly link: string | null } | null>;
  readonly available: () => Operation<boolean>;
  readonly leaks: (query: string) => readonly string[];
  readonly reserve: (callId: string, query: string, wow: boolean) => Operation<"reserved" | "cooldown" | "replay" | "searching">;
  readonly recent: () => Operation<Set<string>>;
  readonly pick: (attempt: { readonly key: string; readonly callKey: string; readonly query: string; readonly wow: boolean; readonly recent: ReadonlySet<string> }) => Operation<{ readonly provider: string; readonly link: string; readonly claimed: boolean } | null>;
  readonly cancel: (key: string) => Operation<void>;
  readonly reportFailure: (errorClass: string) => void;
  readonly callId?: string | undefined;
}>()("tiger/capabilities/GifQueue") {}

const PostGifInput = Schema.Struct({
  phrase: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  wow: Schema.optionalKey(Schema.Boolean),
});

const postGifContract = defineAgentContract({
  name: "post_gif",
  description: "Queue one GIF as a reply to the caller's message. The bot posts it after your text. Give a short phrase of 2 to 5 plain words for a clear, well-known reaction, for example \"slow clap\" or \"mind blown\". Set wow to true for a World of Warcraft GIF; with wow and no phrase the bot picks a WoW theme. The phrase must hold no names or private facts. One GIF for each message, with a short wait between GIFs in a channel and a daily limit for each member. The result is queued, cooldown, unavailable or no_match: on any result but queued, just answer in text.",
  input: PostGifInput,
  parameters: strictParameters(PostGifInput),
  decodeOptions: strictFields,
  output: Status,
  failure: Schema.Never,
  annotations: WRITE,
});

export const postGifAction = implement(postGifContract, ({ phrase, wow = false }) => Effect.gen(function*() {
  const jobs = yield* GifQueue;
  const query = jobs.query(phrase, wow);

  if (query === null) return status("no_match", "Use a phrase of 2 to 5 plain words.");

  if (jobs.leaks(query).length > 0) return status("no_match", "The phrase has a member name or text from officer records that you read in this chat. Use a phrase with no private facts.");
  const existing = yield* jobs.live();

  if (existing !== null) return status(existing.link !== null ? "queued" : "no_match");

  if (!(yield* jobs.available())) return status("unavailable");
  const callId = callIdOrNew(jobs.callId);
  const reserved = yield* jobs.reserve(callId, query, wow);

  if (reserved === "cooldown") return status("cooldown");

  if (reserved === "replay") return status("queued");

  if (reserved === "searching") return status("no_match");
  const key = jobs.keyFor(callId);

  const search = yield* Effect.exit(Effect.gen(function*() {
    const recent = yield* jobs.recent();

    for (let attempt = 0; attempt < CLAIM_TRIES; attempt += 1) {
      const gif = yield* jobs.pick({ key, callKey: attempt === 0 ? key : `${key}:${attempt}`, query, wow, recent });

      if (gif === null) break;

      if (gif.claimed) return status("queued");
      recent.add(`${gif.provider} ${gif.link}`);
    }

    yield* jobs.cancel(key);

    return status("no_match");
  }));

  if (Exit.isSuccess(search)) return search.value;

  if (Cause.hasInterruptsOnly(search.cause) || isLeaseStop(search.cause)) return yield* Effect.failCause(search.cause);
  const error = Cause.squash(search.cause);

  yield* jobs.cancel(key);
  jobs.reportFailure(error instanceof Error ? (error.cause instanceof Error ? error.cause : error).constructor.name : "unknown");

  return status("unavailable");
}));
