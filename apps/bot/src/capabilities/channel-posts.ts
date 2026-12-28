import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { audienceCovers, type ChannelAudience, type PrivacyClass } from "../agent-tool-registry.ts";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, strictFields, type Operation } from "./contract.ts";
import { strictParameters, trimmedRange } from "./effect-parameters.ts";
import { callIdOrNew } from "./tool-call.ts";

export const MAX_TEXT = 1_800;

const MAX_CHANNEL = 100;

export type TargetCheck =
  | { readonly ok: true; readonly channel: { readonly id: string; readonly name: string }; readonly audience: ChannelAudience }
  | { readonly ok: false; readonly reason: string };

export type DraftPreview =
  | { readonly outcome: "shown"; readonly id: number }
  | { readonly outcome: "save_failed" }
  | { readonly outcome: "preview_refused" };

export interface ChannelPostDraftJobs {
  readonly officer: () => Operation<boolean>;
  readonly target: (wanted: string) => Operation<TargetCheck>;
  readonly privacyClass: () => PrivacyClass | undefined;
  readonly previewAudience: () => Operation<ChannelAudience | "dm">;
  readonly saveAndPreview: (callId: string, channel: string, text: string, ping: boolean, audience: ChannelAudience) => Operation<DraftPreview>;
}

export class ChannelPostDrafts extends Context.Service<ChannelPostDrafts,
  | { readonly configured: false }
  | (ChannelPostDraftJobs & {
    readonly configured: true;
    readonly callId?: string | undefined;
  })
>()("tiger/capabilities/ChannelPostDrafts") {}

const PostToChannelInput = Schema.Struct({
  channel: trimmedRange(1, MAX_CHANNEL),
  text: trimmedRange(1, MAX_TEXT),
  pingEveryone: Schema.optionalKey(Schema.Boolean),
});

const PostToChannelOutput = Schema.Struct({
  outcome: Schema.Literal("preview"),
  id: Schema.Int,
  channel: Schema.String,
  message: Schema.String,
});

const PostToChannelFailure = Schema.Struct({
  error: Schema.String,
});

const refuse = (error: string) => Effect.fail({ error });

const postToChannelContract = defineAgentContract({
  name: "post_to_channel",
  description: `Post a message in a guild text channel for an officer (including raid leads and the GM). Use it whenever an officer asks you to post, announce or put a call-out in a channel; do not say that you cannot post there. The bot shows the caller a preview in this chat with Post, Edit and Discard buttons, and nothing is posted until an officer presses Post: say that in one short line and do not paste the text again. channel is the channel id (from <#id>) or its name. text is the whole message, up to ${MAX_TEXT} characters, written from what was said in this chat, in the plain guild voice: short, clear, no forced jokes, no assistant phrasing. The officer checks the preview and decides what goes out, so draft what they ask for. Do not add private records that they did not ask for. When this chat read officer records, the preview works only in a DM or an officers channel. pingEveryone: true only when the officer asks for @everyone or @here in so many words; otherwise the post pings nobody. The requester must be able to view and send messages in the target channel: when the result refuses, tell the caller in one plain line.`,
  input: PostToChannelInput,
  parameters: strictParameters(PostToChannelInput),
  decodeOptions: strictFields,
  chat: { arguments: "required", invalid: `Give the channel and the text (up to ${MAX_TEXT} characters). Nothing was drafted.` } as const satisfies Chat,
  output: PostToChannelOutput,
  failure: PostToChannelFailure,
  annotations: { readOnly: false },
});

export const postToChannelAction = implement(postToChannelContract, ({ channel: wanted, text, pingEveryone = false }) => Effect.gen(function*() {
  const jobs = yield* ChannelPostDrafts;

  if (!jobs.configured) return yield* refuse("The post buttons are not set up. Nothing was drafted.");
  const officer = yield* jobs.officer();

  if (!officer) return yield* refuse("Only an officer can ask me to post in a channel. Nothing was drafted.");
  const target = yield* jobs.target(wanted);

  if (!target.ok) return yield* refuse(`${target.reason} Nothing was drafted.`);

  const preview = yield* jobs.previewAudience();

  if (preview !== "dm") {
    if (!audienceCovers(target.audience, preview)) {
      return yield* refuse(`Not everyone in this chat can see #${target.channel.name}, so I can't show the preview here. Ask me in a DM or a matching channel. Nothing was drafted.`);
    }

    if (preview !== "officers" && jobs.privacyClass() === "officer") {
      return yield* refuse("This chat read officer records, so I can't show the preview here. Ask me in a DM or an officers channel. Nothing was drafted.");
    }
  }

  const draft = yield* jobs.saveAndPreview(callIdOrNew(jobs.callId), target.channel.id, text, pingEveryone, target.audience);

  if (draft.outcome === "save_failed") return yield* refuse("The draft could not be saved. Nothing was drafted.");

  if (draft.outcome === "preview_refused") return yield* refuse("I can't show the preview in this chat. The draft is saved but nothing was posted.");

  return { outcome: "preview", id: draft.id, channel: `#${target.channel.name}`, message: "The preview is in this chat with Post, Edit and Discard buttons. Nothing is posted until an officer presses Post." } as const;
}));
