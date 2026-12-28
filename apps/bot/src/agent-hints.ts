import { toError } from "@tiger/core/error";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AiRunOptions, ApplicationAi } from "@tiger/core/application";
import { AgentHintStore } from "./stores/agent-hint-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { recoverEffectWith } from "./background-failures.ts";

export const HINT_MODELS = {
  embedding: "@cf/baai/bge-small-en-v1.5",
  sentiment: "@cf/huggingface/distilbert-sst-2-int8",
} as const;

export type HintName = "ack";

export type LogKind = HintName | "dedupe" | "promise";

const DEFAULT_HINTS: readonly HintName[] = ["ack"];

export function enabledHints(setting: string | undefined): ReadonlySet<HintName> {
  if (setting === undefined || setting.trim() === "") return new Set(DEFAULT_HINTS);

  return new Set(setting.split(",").map(name => name.trim()).filter((name): name is HintName => name === "ack"));
}

export interface UtilityInput {
  readonly text?: string | readonly string[];
}

export interface HintAi {
  run(model: string, input: UtilityInput, options: AiRunOptions): Promise<object>;
}

export function hintAi(binding: ApplicationAi): HintAi {
  // SAFETY: the Workers AI binding accepts the input of each catalog model. `HintAi` is the same `run` with the input of the hint models.
  return binding as HintAi;
}

const HINT_MS = 4_000;

const call = (ai: HintAi, gateway: string, model: string, input: UtilityInput): Effect.Effect<object, Error> =>
  Effect.tryPromise({
    try: () => ai.run(model, input, { gateway: { id: gateway, skipCache: false, collectLog: false, metadata: { feature: "bot-agent-hint" } } }),
    catch: toError,
  }).pipe(Effect.timeoutOrElse({ duration: HINT_MS, orElse: () => Effect.fail(new Error("hint timeout")) }));

const decodeEmbedded = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(Schema.Array(Schema.Finite)) }));

export const embed = (ai: HintAi, gateway: string, texts: readonly string[]): Effect.Effect<number[][] | null> =>
  recoverEffectWith(
    "agent_hints_recovery",
    "embed",
    () => null,
    call(ai, gateway, HINT_MODELS.embedding, { text: texts }).pipe(
      Effect.map(raw => {
        const parsed = decodeEmbedded(raw);

        return Option.isSome(parsed) && parsed.value.data.length === texts.length ? parsed.value.data.map(row => [...row]) : null;
      }),
    ),
  );

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let left = 0;
  let right = 0;

  for (const [index, value] of a.entries()) {
    const other = b[index] ?? 0;
    dot += value * other;
    left += value * value;
    right += other * other;
  }

  return left === 0 || right === 0 ? 0 : dot / Math.sqrt(left * right);
}

export interface HintRecord {
  readonly kind: LogKind;
  readonly model: string;
  readonly verdict: string;
  readonly score: number | null;
  readonly action: "none" | "note" | "hint";
}

export function logHint(requestId: string, record: HintRecord, now: string): Effect.Effect<void, D1Failed, AgentHintStore> {
  return Effect.gen(function* () {
    console.log(JSON.stringify({ event: "agent_hint", run: requestId, ...record }));
    const store = yield* AgentHintStore;

    yield* store.recordHint({ requestId, ...record, now });
  });
}

const decodeSentimentOutput = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ label: Schema.String, score: Schema.Finite })));

export interface Sentiment {
  readonly label: "POSITIVE" | "NEGATIVE";
  readonly score: number;
}

export const sentimentOf = (ai: HintAi, gateway: string, text: string): Effect.Effect<Sentiment | null> =>
  recoverEffectWith(
    "agent_hints_recovery",
    "sentiment",
    () => null,
    call(ai, gateway, HINT_MODELS.sentiment, { text: text.slice(0, 500) }).pipe(
      Effect.map((raw): Sentiment | null => {
        const parsed = decodeSentimentOutput(raw);
        const best = Option.isSome(parsed) ? [...parsed.value].sort((a, b) => b.score - a.score)[0] : undefined;

        return best === undefined || (best.label !== "POSITIVE" && best.label !== "NEGATIVE") ? null : { label: best.label, score: best.score };
      }),
    ),
  );

const ACKS: readonly (readonly [string, string])[] = [
  ["lol", "😂"], ["lmao", "😂"], ["haha", "😂"], ["nice", "👍"], ["thanks", "🙏"], ["thank you", "🙏"], ["ty", "🙏"], ["ok", "👍"], ["okay got it", "👍"],
  ["gg", "🎉"], ["checks out", "✅"], ["true", "👍"], ["fair enough", "👍"], ["same", "👍"], ["love it", "❤️"], ["vibe check for sure", "😎"],
  ["makes sense", "👍"], ["good bot", "❤️"], ["based", "😎"], ["perfect", "👍"], ["wonderful", "❤️"], ["ha that's great", "😂"],
];

const NOT_ACKS = ["what time is raid?", "undo", "Oof", "Meow", "For the Forsaken", "Sir this is a Wendy's", "explain yourself!", "catch me up", "can you summarize this?", "whats mana /joke", "what does the druid say", "You are giving millennial core", "is it true everyone loves paladins?", "Doesn't fix warriors though.", "All listed there please", "are we all human players", "what can you do?", "yes", "no", "do it", "try again", "why", "wait what", "hello", "hi", "who is healing", "remember this", "I think you are chaotic neutral. Its wonderful", "tell me a joke", "help"];

export const ACK_SCORE = 0.82;

export const ACK_MARGIN = 0.1;

export interface Ack {
  readonly emoji: string;
  readonly score: number;
  readonly margin: number;
  readonly confident: boolean;
}

export function ackCandidate(text: string): boolean {
  const trimmed = text.trim();

  return trimmed !== "" && trimmed.length <= 40 && trimmed.split(/\s+/u).length <= 5 && !/[?]|https?:|<[@#:]|\d/u.test(trimmed);
}

export const ackOf = (ai: HintAi, gateway: string, text: string): Effect.Effect<Ack | null> =>
  Effect.gen(function* () {
    const vectors = yield* embed(ai, gateway, [text, ...ACKS.map(item => item[0]), ...NOT_ACKS]);

    if (vectors === null) return null;
    const [message = [], ...rest] = vectors;
    const acks = rest.slice(0, ACKS.length).map((vector, index) => ({ score: cosine(message, vector), emoji: ACKS[index]?.[1] ?? "👍" })).sort((a, b) => b.score - a.score);
    const others = Math.max(...rest.slice(ACKS.length).map(vector => cosine(message, vector)));
    const best = acks[0];

    if (best === undefined) return null;
    const margin = best.score - others;
    const sentiment = yield* sentimentOf(ai, gateway, text);

    return { emoji: best.emoji, score: best.score, margin, confident: best.score >= ACK_SCORE && margin >= ACK_MARGIN && sentiment !== null && !(sentiment.label === "NEGATIVE" && sentiment.score >= 0.8) };
  });

const paragraphKey = (text: string) => /[`/@]/u.test(text) ? text : text.trim().replace(/\s+/gu, " ").toLowerCase().replace(/[.!]+$/u, "");

export interface Deduped {
  readonly text: string;
  readonly removed: number;
}

export function dedupeParagraphs(text: string): Deduped {
  const kept: string[] = [];
  const seen = new Set<string>();
  let removed = 0;
  let inCode = false;

  for (const paragraph of text.split(/\n{2,}/u)) {
    const fences = paragraph.match(/^\s*```/gmu)?.length ?? 0;

    if (inCode || fences > 0) {
      if (fences % 2 === 1) inCode = !inCode;
      kept.push(paragraph);
      continue;
    }

    const key = paragraphKey(paragraph);

    if (seen.has(key)) removed += 1;
    else {
      kept.push(paragraph);

      if (key.split(" ").length >= 6) seen.add(key);
    }
  }

  return { text: kept.join("\n\n"), removed };
}

export interface QueuedEffects {
  readonly react: boolean;
  readonly gif: boolean;
  readonly reminderCount?: number;
}

const REACTION_PROMISE = /\b(?:reaction|react|emoji)(?:['’]s| is| was)?\s+(?:on the way|on its way|incoming|coming|queued|is up|added)\b|\bI(?:'ll| will)\s+(?:react|add a reaction|drop a reaction)\b/iu;

const GIF_PROMISE = /\bgif\b[^.!?\n]*\b(?:on the way|on its way|incoming|coming|queued|is up|posted|below)\b|\bI(?:'ll| will)\s+(?:post|drop|send) a gif\b/iu;

const ACTION_PROMISE = /\bI(?:['’]ll|\s+will)\s+(?:(?:remind|ping|dm|message|notify)\s+you|set\s+a\s+reminder)\b/iu;

const ACTION_PHRASES = new RegExp(ACTION_PROMISE, "giu");

const SENTENCE_BREAK = /(?<=[.!?])[^\S\r\n]+/u;

function reminderConfirmation(count: number | undefined): string | null {
  if (count === undefined || !Number.isSafeInteger(count) || count <= 0) return null;

  return count === 1 ? "I saved 1 reminder." : `I saved ${count} reminders.`;
}

const SAVED_COUNT = /^I saved \d+ reminders?[.!]?$/iu;

export function dropUnkeptPromises(text: string, queued: QueuedEffects): Deduped {
  const confirmation = reminderConfirmation(queued.reminderCount);
  const lines = text.replace(ACTION_PHRASES, phrase => phrase.replace(/\s+/gu, " ")).split(/\r?\n/u);
  const sentences = lines.map(line => line.trim().split(SENTENCE_BREAK));
  const hasCount = confirmation !== null && sentences.some(parts => parts.includes(confirmation));
  const keptLines: string[] = [];
  let confirmed = false;
  let removed = 0;
  let droppedLine = false;

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      if (!droppedLine || keptLines.at(-1)?.trim()) keptLines.push(line);
      continue;
    }

    const before = removed;
    const kept: string[] = [];

    for (const sentence of sentences[index] ?? []) {
      if (ACTION_PROMISE.test(sentence) || SAVED_COUNT.test(sentence)) {
        if (!confirmed && confirmation && (!hasCount || sentence === confirmation)) {
          kept.push(confirmation);
          confirmed = true;

          if (sentence === confirmation) continue;
        }
      } else if ((queued.react || !REACTION_PROMISE.test(sentence)) && (queued.gif || !GIF_PROMISE.test(sentence))) {
        kept.push(sentence);
        continue;
      }

      removed += 1;
    }

    droppedLine = kept.length === 0;

    if (droppedLine) continue;

    const indent = line.slice(0, line.length - line.trimStart().length);

    keptLines.push(removed === before ? line : indent + kept.join(" "));
  }

  if (removed === 0) return { text, removed };

  while (droppedLine && keptLines.length && !keptLines.at(-1)?.trim()) keptLines.pop();

  return { text: keptLines.join(text.includes("\r\n") ? "\r\n" : "\n"), removed };
}
