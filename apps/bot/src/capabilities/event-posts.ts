import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, strictFields, whenApproved, type Operation, type Operations } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { effectParameters, strictParameters } from "./effect-parameters.ts";
import type { RunMember } from "./events.ts";

const WRITE = { readOnly: false } as const;

const INVALID_LAUNCHER = "Give confirm true only after the officer says yes. Nothing was posted.";

const INVALID_FUNNEL = "This tool takes no arguments. Send an empty object. Nothing was posted.";

const INVALID_REMINDER_ACTION = "Give action preview or post. Nothing was changed.";

const INVALID_REMINDER_PREVIEW = "Give reminder text of 1 to 1800 characters, or leave it out. Nothing was sent.";

const INVALID_REMINDER_POST = "Give the channel id and, after the officer says yes, confirm true. Nothing was posted.";

const NOT_ACTOR = { error: "Guild membership could not be checked. Nothing was posted." } as const;

const NOT_OFFICER = { error: "Only a current officer or the guild owner can do this. Nothing was posted." } as const;

const PRIVATE_REMINDER_TEXT = {
  error: "The text has a name or copied text from officer records that you read in this chat. A channel post cannot hold them. Nothing was posted.",
} as const;

type Target = { readonly channelId: string } | { readonly error: string };

const Post = Schema.Struct({
  outcome: Schema.Literals(["queued", "preview"]),
  channel: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  message: Schema.String,
});

const Refusal = Schema.Struct({ error: Schema.String });

type Refusal = typeof Refusal.Type;

const Confirm = Schema.Boolean.annotate({ description: "true only after the officer said yes to the post in this chat." });

const ReminderText = Schema.String.check(
  Schema.isMaxLength(1_800),
  Schema.makeFilter(text => text.trim().length > 0, {
    message: "Enter reminder text from 1 to 1800 characters.",
    toJsonSchema: () => [{}, true] as const,
  }),
).annotate({ description: "The reminder text, 1 to 1800 characters. Leave out to use the saved draft." });

const LauncherInput = Schema.Struct({ confirm: Schema.optionalKey(Confirm) });

const FunnelInput = Schema.Record(Schema.String, Schema.Never);

const ReminderPreviewInput = Schema.Struct({
  action: Schema.Literal("preview"),
  text: Schema.optionalKey(ReminderText),
});

const ReminderPostInput = Schema.Struct({
  action: Schema.Literal("post"),
  channel: Snowflake,
  text: Schema.optionalKey(ReminderText),
  confirm: Schema.optionalKey(Confirm),
});

const ProfessionReminderInput = Schema.Union([ReminderPreviewInput, ReminderPostInput]);

const ProfessionReminderParameters = Schema.Struct({
  channel: Schema.optionalKey(Snowflake.annotate({ description: "The channel id from list_channels." })),
  text: Schema.optionalKey(ReminderText),
  confirm: Schema.optionalKey(Confirm),
  action: Schema.Literals(["preview", "post"]),
});

interface Officers {
  readonly refusal: () => Operation<Refusal | null>;
  readonly member: () => Operation<RunMember | null>;
  readonly callKey: () => Operation<string>;
}

interface LauncherJobs extends Officers {
  readonly target: (member: RunMember) => Operation<Target>;
  readonly queue: (member: RunMember, key: string) => Operation<Target>;
}

interface FunnelJobs extends Officers {
  readonly queue: (key: string) => Operation<{ readonly posted: boolean; readonly message: string }>;
}

interface ReminderJobs extends Officers {
  readonly draft: string;
  readonly canPost: (actor: RunMember, channel: string) => Operation<boolean>;
  readonly leaks: (text: string) => readonly string[];
  readonly preview: (text: string, key: string) => Operation<void>;
  readonly post: (channel: string, text: string, key: string) => Operation<void>;
}

export class EventsLauncher extends Context.Service<EventsLauncher, LauncherJobs | null>()("tiger/capabilities/EventsLauncher") {}

export class FunnelReport extends Context.Service<FunnelReport, FunnelJobs | null>()("tiger/capabilities/FunnelReport") {}

export class ProfessionReminder extends Context.Service<ProfessionReminder, ReminderJobs | null>()("tiger/capabilities/ProfessionReminder") {}

const refuse = (error: string) => Effect.fail({ error });

const callKey = (jobs: Officers) => jobs.callKey().pipe(Effect.map(digest => `chat:${digest}`));

function requireAvailableOfficer<I, S extends Officers>(
  service: Context.Key<I, S | null>,
  unavailable: string,
): Operation<{ readonly jobs: S; readonly actor: RunMember }, Refusal, Operations | I> {
  return Effect.gen(function*() {
    const jobs = yield* service;

    if (jobs === null) return yield* refuse(unavailable);
    const refusal = yield* jobs.refusal();

    if (refusal !== null) return yield* Effect.fail(refusal);
    const actor = yield* jobs.member();

    if (actor === null) return yield* Effect.fail(NOT_ACTOR);

    if (!actor.canManage) return yield* Effect.fail(NOT_OFFICER);

    return { jobs, actor };
  });
}

function professionReminderInvalidMessage(value: Schema.Json): string {
  if (!Predicate.isObject(value) || Array.isArray(value)) return INVALID_REMINDER_ACTION;
  const action = Object.getOwnPropertyDescriptor(value, "action")?.value;

  return Match.value(action).pipe(
    Match.when("preview", () => INVALID_REMINDER_PREVIEW),
    Match.when("post", () => INVALID_REMINDER_POST),
    Match.orElse(() => INVALID_REMINDER_ACTION),
  );
}

const postEventsLauncherContract = defineAgentContract({
  name: "post_events_launcher",
  description: "Post the shared Organize a run button and the Open events link in #lfg, like /officer events launcher and its Post button. The post is queued through the durable post job and posts once for each call. Ask the officer to confirm in chat first. Call without confirm to check the target and post nothing. Call with confirm true only after the officer says yes. Officers and the guild owner only.",
  parameters: strictParameters(LauncherInput),
  chat: { arguments: "required", invalid: INVALID_LAUNCHER } as const satisfies Chat,
  input: LauncherInput,
  decodeOptions: strictFields,
  output: Post,
  failure: Refusal,
  annotations: WRITE,
});

export const postEventsLauncherAction = implement(postEventsLauncherContract, args => Effect.gen(function*() {
  const { jobs, actor } = yield* requireAvailableOfficer(EventsLauncher, "The events launcher is not set up. Nothing was posted.");

  return yield* whenApproved(args.confirm, actor, {
    proposed: poster => Effect.gen(function*() {
      const target = yield* jobs.target(poster);

      if ("error" in target) return yield* refuse(`${target.error} Nothing was posted.`);

      return { outcome: "preview" as const, channel: "#lfg", message: "Nothing was posted. The button goes to #lfg. Ask the officer to confirm, then call again with confirm true." };
    }),
    approved: poster => Effect.gen(function*() {
      const posted = yield* jobs.queue(poster, yield* callKey(jobs));

      if ("error" in posted) return yield* refuse(`${posted.error} Nothing was posted.`);

      return { outcome: "queued" as const, channel: "#lfg", message: "The shared Organize a run button is queued for #lfg." };
    }),
  });
}));

const postFunnelReportContract = defineAgentContract({
  name: "post_funnel_report",
  description: "Post the application funnel report in the bot log channel (#bot-log) now, like /officer members funnel. The post is queued through the durable post job and posts once for each call. Officers and the GM only.",
  parameters: strictParameters(FunnelInput),
  chat: { arguments: "required", invalid: INVALID_FUNNEL } as const satisfies Chat,
  input: FunnelInput,
  decodeOptions: strictFields,
  output: Post,
  failure: Refusal,
  annotations: WRITE,
});

export const postFunnelReportAction = implement(postFunnelReportContract, () => Effect.gen(function*() {
  const { jobs } = yield* requireAvailableOfficer(FunnelReport, "The funnel report is not set up. Nothing was posted.");
  const result = yield* jobs.queue(yield* callKey(jobs));

  if (!result.posted) return yield* refuse(`${result.message} Nothing was posted.`);

  return { outcome: "queued" as const, message: result.message };
}));

const professionReminderContract = defineAgentContract({
  name: "profession_reminder",
  description: "Send or post the profession reminder with the Set character plans button. Officers and the GM only. Action preview sends it to the caller as a private DM, like /officer professions preview: give text to try your own words, or leave it out for the saved draft; the DM is queued and posts once for each call, and delivery is not confirmed at once. Action post posts it in a channel, like /officer professions post: give channel (the channel id from list_channels) and text, or leave text out for the saved draft. Use action preview first when the officer wants to see it. For post, ask the officer to confirm in chat first. Call post without confirm to check the channel and post nothing. Call it with confirm true only after the officer says yes. The post is queued and posts once for each call.",
  parameters: effectParameters(ProfessionReminderParameters, strictFields),
  chat: { arguments: "required", invalid: professionReminderInvalidMessage } as const satisfies Chat,
  input: ProfessionReminderInput,
  decodeOptions: strictFields,
  output: Post,
  failure: Refusal,
  annotations: WRITE,
});

export const professionReminderAction = implement(professionReminderContract, args => Effect.gen(function*() {
  const { jobs, actor } = yield* requireAvailableOfficer(
    ProfessionReminder,
    args.action === "preview"
      ? "The profession reminder is not set up. Nothing was sent."
      : "The profession reminder is not set up. Nothing was posted.",
  );

  return yield* Match.value(args).pipe(
    Match.discriminatorsExhaustive("action")({
      preview: current => Effect.gen(function*() {
        yield* jobs.preview(current.text ?? jobs.draft, yield* callKey(jobs));

        return { outcome: "queued" as const, message: "The DM preview is queued for the caller. Delivery is not confirmed yet. Its button opens the real form. Submitting saves only the caller's own character plan." };
      }),
      post: current => Effect.gen(function*() {
        if (!(yield* jobs.canPost(actor, current.channel))) return yield* refuse("That is not a text channel where you and the bot can post. Read list_channels for a channel id. Nothing was posted.");

        if (current.text !== undefined && jobs.leaks(current.text).length > 0) return yield* Effect.fail(PRIVATE_REMINDER_TEXT);

        return yield* whenApproved(current.confirm, { channel: current.channel, text: current.text ?? jobs.draft }, {
          proposed: ({ channel, text }) => Effect.succeed({ outcome: "preview" as const, channel: `<#${channel}>`, text, message: "Nothing was posted. Show the text to the officer and ask them to confirm, then call again with confirm true." }),
          approved: ({ channel, text }) => Effect.gen(function*() {
            yield* jobs.post(channel, text, yield* callKey(jobs));

            return { outcome: "queued" as const, channel: `<#${channel}>`, message: `The profession reminder is queued for <#${channel}>.` };
          }),
        });
      }),
    }),
  );
}));
