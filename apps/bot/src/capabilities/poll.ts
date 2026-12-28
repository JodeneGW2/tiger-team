import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineAgentContract } from "./agent.ts";
import { implement, strictFields, type Operation } from "./contract.ts";
import { strictParameters, trimmedRange } from "./effect-parameters.ts";
import { callIdOrNew } from "./tool-call.ts";

const MIN_ANSWERS = 2;

const MAX_ANSWERS = 10;

const DurationHours = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 768 }));

const PollInput = Schema.Struct({
  question: trimmedRange(1, 300).annotate({ description: "The poll question." }),
  answers: Schema.Array(trimmedRange(1, 55)).check(Schema.isMinLength(MIN_ANSWERS), Schema.isMaxLength(MAX_ANSWERS)).annotate({ description: "The answers, 2 to 10." }),
  durationHours: DurationHours.annotate({ description: "How long the poll stays open, in hours. Default 24.", default: 24 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(24))),
  multiselect: Schema.Boolean.annotate({ description: "True to allow more than one answer. Default false.", default: false }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

type PollPost = typeof PollInput.Type;

export interface PollOutage {
  readonly error: string;
}

export class Polls extends Context.Service<Polls, {
  readonly canSend: () => Operation<boolean, PollOutage>;
  readonly leaks: (text: string) => readonly string[];
  readonly post: (poll: PollPost, callId: string) => Operation<{ readonly messageId: string } | "refused", PollOutage>;
  readonly callId?: string | undefined;
}>()("tiger/capabilities/Polls") {}

const createPollContract = defineAgentContract({
  name: "create_poll",
  description: "Post a native Discord poll in this channel, for the caller. Any member can do this where they can send messages. Give the question (up to 300 characters), 2 to 10 short answers (up to 55 characters each), durationHours (1 to 768, default 24) and multiselect (true to let people pick more than one answer). Post it once: the poll appears in the channel at once, so your text reply should only say that it is up. It never mentions anyone.",
  input: PollInput,
  parameters: strictParameters(PollInput),
  decodeOptions: strictFields,
  chat: { arguments: "required", json: "plain", invalid: "Give a question and 2 to 10 answers (each up to 55 characters). No poll was posted." },
  output: Schema.Struct({ outcome: Schema.Literal("posted"), messageId: Schema.String, answers: Schema.Int, durationHours: Schema.Int, multiselect: Schema.Boolean }),
  failure: Schema.Struct({ error: Schema.String }),
  annotations: { readOnly: false },
});

export const createPollAction = implement(createPollContract, poll => Effect.gen(function*() {
  const jobs = yield* Polls;

  if (!(yield* jobs.canSend())) return yield* Effect.fail({ error: "The caller cannot send messages in this channel, so no poll was posted." });

  if (jobs.leaks([poll.question, ...poll.answers].join(" ")).length > 0) return yield* Effect.fail({ error: "The poll has a name or copied text from officer records that you read in this chat. Not everyone here can see those records. No poll was posted." });
  const posted = yield* jobs.post(poll, callIdOrNew(jobs.callId));

  if (posted === "refused") return yield* Effect.fail({ error: "I cannot post a poll in this channel (I may lack the Create Polls permission). No poll was posted." });

  return { outcome: "posted", messageId: posted.messageId, answers: poll.answers.length, durationHours: poll.durationHours, multiselect: poll.multiselect } as const;
}));
