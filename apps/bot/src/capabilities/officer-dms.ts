import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { strictParameters, trimmedRange } from "./effect-parameters.ts";
import { callIdOrNew } from "./tool-call.ts";

export const MAX_PART = 1_800;

export const MAX_PARTS = 3;

export const MAX_RECIPIENTS = 10;

const MAX_NAME = 100;

export interface DmMember {
  readonly id: string;
  readonly name: string;
}

export type ExistingDm =
  | {
    readonly outcome: "preview" | "sent" | "sending" | "discarded";
    readonly id: number;
    readonly members: readonly string[];
    readonly report: string;
  }
  | { readonly outcome: "preview_refused" };

export type OfficerDmDraft =
  | ExistingDm
  | { readonly outcome: "save_failed" };

export type NameSearch = readonly DmMember[] | "unchecked" | "many";

export interface OfficerDmJobs {
  readonly officer: () => Operation<boolean>;
  readonly privatePlace: () => Operation<boolean>;
  readonly existing: (callId: string) => Operation<ExistingDm | null>;
  readonly find: (wanted: string) => Operation<NameSearch>;
  readonly saveAndPreview: (callId: string, recipients: readonly DmMember[], parts: readonly string[]) => Operation<OfficerDmDraft>;
}

export class OfficerDmDrafts extends Context.Service<OfficerDmDrafts,
  | { readonly configured: false }
  | (OfficerDmJobs & { readonly configured: true; readonly callId?: string | undefined })
>()("tiger/capabilities/OfficerDmDrafts") {}

const SendDmInput = Schema.Struct({
  members: Schema.Array(trimmedRange(1, MAX_NAME)).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_RECIPIENTS)),
  messages: Schema.Array(trimmedRange(1, MAX_PART)).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PARTS)),
});

const SendDmOutput = Schema.Struct({
  outcome: Schema.Literals(["preview", "sent", "sending", "discarded"]),
  id: Schema.Int,
  members: Schema.Array(Schema.String),
  message: Schema.String,
});

const sendDmContract = defineAgentContract({
  name: "send_dm_to_members",
  description: `Send a direct message from the bot to 1 to ${MAX_RECIPIENTS} named guild members for an officer (including raid leads and the GM). Use it whenever an officer asks you to send, DM or message text to named members, for example test steps or a guide; do not say that you cannot DM members. members are the people to message: a Discord mention or id, an exact Discord display name, an exact Discord username, or the exact name of the member's main character. Never guess a name from part of it. This works only in a DM with the officer or in the officers channel: in any other chat the tool refuses, so tell the officer to ask in one of those two. messages is the text, written from what was said in this chat, in the plain guild voice: one entry up to ${MAX_PART} characters, or up to ${MAX_PARTS} entries for a longer text, each up to ${MAX_PART} characters, sent in order. Code blocks are fine. The bot shows the caller a preview in this chat with Post and Discard buttons, and nothing is sent until the officer who asked presses Post: say that in one short line and do not paste the text again. Send only what the officer wrote. Never add member records to the text. When the result refuses, tell the caller in one plain line.`,
  input: SendDmInput,
  parameters: strictParameters(SendDmInput),
  decodeOptions: strictFields,
  chat: { arguments: "required", invalid: `Give the members (1 to ${MAX_RECIPIENTS}) and the text (1 to ${MAX_PARTS} messages of up to ${MAX_PART} characters). Nothing was drafted.` } as const satisfies Chat,
  output: SendDmOutput,
  failure: Refusal,
  annotations: { readOnly: false },
});

const MESSAGES = {
  preview: "The preview is in this chat with Post and Discard buttons. Nothing is sent until the officer who asked presses Post.",
  sent: "This DM was sent already. Ask me again if you need a new one.",
  sending: "This DM is going out now.",
  discarded: "This DM was discarded. Ask me again if you need a new one.",
} as const;

const PREVIEW_UNAVAILABLE = "I can't show the preview in this chat. The draft is saved but nothing was sent.";

export const sendDmToMembersAction = implement(sendDmContract, ({ members: wanted, messages }) => Effect.gen(function*() {
  const jobs = yield* OfficerDmDrafts;

  if (!jobs.configured) return yield* refuse("The DM buttons are not set up. Nothing was drafted.");

  if (!(yield* jobs.officer())) return yield* refuse("Only an officer can ask me to DM members. Nothing was drafted.");

  if (!(yield* jobs.privatePlace())) return yield* refuse("Ask me in a DM or in the officers channel for this. Nothing was drafted.");
  const callId = callIdOrNew(jobs.callId);
  const saved = yield* jobs.existing(callId);

  if (saved !== null) {
    if (saved.outcome === "preview_refused") return yield* refuse(PREVIEW_UNAVAILABLE);

    return { outcome: saved.outcome, id: saved.id, members: saved.members, message: saved.report === "" ? MESSAGES[saved.outcome] : `${MESSAGES[saved.outcome]}\n${saved.report}` } as const;
  }

  const found = new Map<string, DmMember>();
  const problems: string[] = [];

  for (const name of wanted) {
    const matches = yield* jobs.find(name);

    if (matches === "unchecked") {
      problems.push("I could not check Discord names right now.");
      break;
    }

    if (matches === "many") {
      problems.push(`Too many Discord names start with "${name.slice(0, 40)}". Use a mention.`);
      continue;
    }

    const [only] = matches;

    if (only === undefined) problems.push(`I can't find a current member called "${name.slice(0, 40)}".`);
    else if (matches.length > 1) problems.push(`"${name.slice(0, 40)}" matches more than one member. Give a mention or a full character name.`);
    else found.set(only.id, only);
  }

  if (problems.length > 0) return yield* refuse(`${problems.join(" ")} Nothing was drafted.`);

  const recipients = [...found.values()];
  const draft = yield* jobs.saveAndPreview(callId, recipients, messages);

  if (draft.outcome === "save_failed") return yield* refuse("The draft could not be saved. Nothing was drafted.");

  if (draft.outcome === "preview_refused") return yield* refuse(PREVIEW_UNAVAILABLE);

  return { outcome: draft.outcome, id: draft.id, members: draft.members, message: draft.report === "" ? MESSAGES[draft.outcome] : `${MESSAGES[draft.outcome]}\n${draft.report}` } as const;
}));
