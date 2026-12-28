import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { isServingOfficer } from "./domain/members.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { PreparationStore } from "./stores/preparation-store.ts";
import { PrepDraftStore } from "./stores/prep-draft-store.ts";
import type { DiscordButtonComponent } from "@tiger/core/discord";
import { commandReply, parseCommandId, pickerRow, signCommandId, stringOption, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandInput, type CommandReplyActionRow } from "./command-context.ts";
import {
  approvePrepDraft,
  canDecidePrepDraft,
  discardPrepDraft,
  eligiblePrepMembers,
  readPrepDraft,
  refreshPrepDraftCard,
  savePrepDraftEdit,
  type PrepDraftApprovalEnv,
  type PrepDraftApprovalOutcome,
  type PrepDraftDiscardOutcome,
  type PrepDraftEditOutcome,
  type PrepDraftRecord,
} from "./prep-draft-approval.ts";
import { isStructuredPlan, readStoredPlan, renderPrepPlan, type PrepPlan } from "./prep-plan.ts";
import { regenerateBrief, startPrepDraft, type PreparationStores } from "./preparation-commands.ts";

type PrepDraftRequestStores = BotLogStore | JobsStore | MembershipStore | PreparationStore | PrepDraftStore;

type PrepDraftCommandContext = Pick<CommandContext, "now"> & {
  readonly env: Omit<CommandContext["env"], "DB">;
};

type PrepDraftComponentContext = Pick<CommandContext, "now" | "transport"> & {
  readonly context?: CommandContext["context"];
  readonly env: PrepDraftApprovalEnv;
};

const NOT_ALLOWED_REPLY = "Only the Raid Lead or GM can approve or discard a prep draft.";

const CLOSED_REPLY = "This prep draft is already closed.";

const ALREADY_PUBLISHING_REPLY = "This prep draft is already being published. Check again in a minute.";

const RAID_BUSY_REPLY = "Another prep draft for this raid is already being published. Check again in a minute.";

const STALE_EDIT_REPLY = "This prep draft changed while you edited it. Open it again before saving.";

const STALE_DISCARD_REPLY = "This prep draft changed before you discarded it. Review the latest text and try again.";

const STALE_APPROVE_REPLY = "This prep draft changed while you approved it. Review the latest text and try again.";

const PUBLISH_FAILED_REPLY = "Couldn't publish the prep brief. Check where it stands, then try again.";

const PAGE_SIZE = 25;

interface ParsedPrepAction {
  readonly kind: "edit" | "discard" | "approve" | "pick" | "g" | "set" | "txt";
  readonly draftId: string;
  readonly revision?: number;
  readonly target: number;
  readonly page: number;
}

function parsePrepAction(action: string, reference: string): ParsedPrepAction | null {
  if (action === "edit" || action === "discard") return { kind: action, draftId: reference, target: 0, page: 0 };

  if (action === "approve") return { kind: action, draftId: reference, revision: 1, target: 0, page: 0 };

  if (action === "pub") {
    const [, draftId, revision] = /^(.+)_([0-9a-z]+)$/u.exec(reference) ?? [];

    return draftId && revision ? { kind: "approve", draftId, revision: Number.parseInt(revision, 36), target: 0, page: 0 } : null;
  }

  if (action !== "pick" && action !== "g" && action !== "set" && action !== "txt") return null;
  const parts = /^(.+)_([0-9a-z]+)(?:-([0-9a-z]+))?(?:-([0-9a-z]+))?$/u.exec(reference);

  if (!parts?.[1] || !parts[2]) return null;

  return {
    kind: action, draftId: parts[1], revision: Number.parseInt(parts[2], 36),
    target: Number.parseInt(parts[3] ?? "0", 36), page: Number.parseInt(parts[4] ?? "0", 36),
  };
}

function editChoices(plan: PrepPlan) {
  return plan.bosses.flatMap((boss, bossIndex) => [
    { bossIndex, slot: null, label: "Edit notes", description: boss.boss },
    ...boss.assignments.flatMap((duty, index) => {
      const label = duty.category.replaceAll("_", " ");
      const slots = duty.backup === null ? ["primary"] as const : ["primary", "backup"] as const;

      return slots.map(key => ({
        bossIndex, slot: { index, key },
        label: `${label}${key === "backup" ? " backup" : ""} · ${duty[key]?.name}`, description: boss.boss,
      }));
    }),
  ]);
}

async function pickPage(
  reference: string, target: number, page: number, secret: string, title: string,
  options: Parameters<typeof pickerRow>[2],
  update: boolean,
) {
  const start = page * PAGE_SIZE;
  const visible = options.slice(start, start + PAGE_SIZE);

  if (visible.length === 0) return commandReply("No eligible members on this page. Open Edit again.");
  const selectId = target === 0 ? await signCommandId("prep", "pick", reference, secret) : await signCommandId("prep", "set", `${reference}-${target.toString(36)}`, secret);
  const select = pickerRow(selectId, title.slice(0, 100), visible);
  const buttons: DiscordButtonComponent[] = [];

  for (const next of [page - 1, page + 1]) {
    if (next < 0 || next * PAGE_SIZE >= options.length) continue;
    const id = await signCommandId("prep", "g", `${reference}-${target.toString(36)}-${next.toString(36)}`, secret);
    buttons.push({ type: 2, style: 2, custom_id: id, label: next < page ? "Previous" : "Next" });
  }

  const components: readonly CommandReplyActionRow[] = buttons.length === 0 ? [select] : [select, { type: 1, components: buttons }];
  const content = buttons.length === 0 ? title : `${title} · Page ${page + 1} of ${Math.ceil(options.length / PAGE_SIZE)}`;

  return update ? Response.json({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } }) : commandReply(content, components);
}

function editDraft(input: CommandComponentInput, ctx: PrepDraftComponentContext, draft: PrepDraftRecord, parsed: ParsedPrepAction) {
  return Effect.gen(function* () {
    if (parsed.revision !== undefined && parsed.revision !== draft.revision) return commandReply(STALE_EDIT_REPLY);
    const plan = readStoredPlan(draft.bossPlans);

    if (!isStructuredPlan(plan)) return commandReply("This draft is too old to edit. Ask for a new draft.");
    const choices = editChoices(plan);
    const secret = ctx.env.FORM_SECRET;
    const reference = `${draft.id}_${draft.revision.toString(36)}`;
    const [selected] = input.selectedValues;

    if ((parsed.kind === "pick" || parsed.kind === "set") && (input.selectedValues.length !== 1 || !selected)) return commandReply("Pick one option.");

    if (parsed.kind === "edit" || (parsed.kind === "g" && parsed.target === 0)) {
      const options = choices.map((choice, index) => ({ label: choice.label.slice(0, 100), description: choice.description.slice(0, 100), value: String(index + 1) }));

      return yield* tryD1("prep-draft.choices", () => pickPage(reference, 0, parsed.page, secret, "Pick notes or a duty", options, parsed.kind === "g"));
    }

    const target = parsed.kind === "pick" ? Number(selected) : parsed.target;
    const choice = choices[target - 1];
    const boss = choice && plan.bosses[choice.bossIndex];

    if (!choice || !boss) return commandReply(STALE_EDIT_REPLY);

    const save = (updated: typeof boss) => {
      const edited = { ...plan, bosses: plan.bosses.with(choice.bossIndex, updated) };

      if (renderPrepPlan(edited).overflow > renderPrepPlan(plan).overflow) return Effect.succeed(commandReply("That's too long to post. Shorten the notes and try again."));

      return Effect.map(savePrepDraftEdit(ctx.env, { draft, actorId: input.actorId, now: ctx.now, transport: ctx.transport, plan: edited }), editReply);
    };

    if (choice.slot === null) {
      if (input.type === 5 && parsed.kind === "txt") {
        const notes = input.values.get("body")?.trim();

        if (notes === undefined) return commandReply(STALE_EDIT_REPLY);

        return yield* save({ ...boss, notes });
      }

      if (input.type !== 3 || parsed.kind !== "pick") return commandReply(STALE_EDIT_REPLY);
      const modalId = yield* tryD1("prep-draft.notes", () => signCommandId("prep", "txt", `${reference}-${target.toString(36)}`, secret));

      return Response.json({ type: 9, data: {
        custom_id: modalId, title: `Notes · ${boss.boss}`.slice(0, 45),
        components: [{ type: 1, components: [{ type: 4, custom_id: "body", style: 2, label: "Boss notes", value: boss.notes, required: false, max_length: Math.max(1_900, boss.notes.length) }] }],
      } });
    }

    const { index, key } = choice.slot;
    const duty = boss.assignments[index];

    if (!duty || input.type !== 3) return commandReply(STALE_EDIT_REPLY);
    const other = key === "backup" ? duty.primary : duty.backup;
    const members = (yield* eligiblePrepMembers(draft.raidId)).filter(member => member.id !== other?.id);

    if (parsed.kind === "pick" || parsed.kind === "g") {
      const options = members.map(member => ({ label: member.name.slice(0, 100), value: member.id }));

      return yield* tryD1("prep-draft.members", () => pickPage(reference, target, parsed.page, secret, `${boss.boss} · ${choice.label}`, options, true));
    }

    const member = members.find(item => item.id === selected);

    if (!member || parsed.kind !== "set") return commandReply("That member isn't eligible. Pick someone else.");

    return yield* save({ ...boss, assignments: boss.assignments.with(index, { ...duty, [key]: member }) });
  });
}

function editReply(outcome: PrepDraftEditOutcome): Response {
  const messages = {
    saved: "Prep draft saved. The Raid Lead or GM can approve it now.",
    not_allowed: NOT_ALLOWED_REPLY,
    publishing: ALREADY_PUBLISHING_REPLY,
    stale_revision: STALE_EDIT_REPLY,
    closed: CLOSED_REPLY,
  } as const satisfies Record<PrepDraftEditOutcome["kind"], string>;

  return commandReply(messages[outcome.kind]);
}

function discardReply(outcome: PrepDraftDiscardOutcome): Response {
  const messages = {
    discarded: "Prep draft discarded.",
    not_allowed: NOT_ALLOWED_REPLY,
    publishing: ALREADY_PUBLISHING_REPLY,
    stale_revision: STALE_DISCARD_REPLY,
    closed: CLOSED_REPLY,
  } as const satisfies Record<PrepDraftDiscardOutcome["kind"], string>;

  return commandReply(messages[outcome.kind]);
}

function approvalReply(outcome: PrepDraftApprovalOutcome): Response {
  return Match.value(outcome).pipe(
    Match.discriminator("kind")("invalid_draft", "failed", () => commandReply(PUBLISH_FAILED_REPLY)),
    Match.discriminatorsExhaustive("kind")({
      approved: current => commandReply(`Approved prep brief: ${current.url}`),
      not_allowed: () => commandReply(NOT_ALLOWED_REPLY),
      already_publishing: () => commandReply(ALREADY_PUBLISHING_REPLY),
      raid_busy: () => commandReply(RAID_BUSY_REPLY),
      stale_revision: () => commandReply(STALE_APPROVE_REPLY),
      ineligible: () => commandReply("The roster or away notices changed. Ask for a new prep draft."),
      too_long: () => commandReply("This prep draft is too long to post in full. Use Edit to shorten the notes, or discard it and use `/raid plan`."),
      raid_unavailable: () => commandReply("Can't find that raid."),
      publish_unfinalized: () => commandReply("The prep brief was sent, but the bot couldn't record the approval. Check where it stands; recovery will finish it shortly."),
      lost_claim: current => {
        if (current.status === "approved") return commandReply("This prep draft is already approved.");

        if (current.status === "publishing") return commandReply(ALREADY_PUBLISHING_REPLY);

        if (current.status === "ready") return commandReply(PUBLISH_FAILED_REPLY);

        return commandReply(CLOSED_REPLY);
      },
      closed: () => commandReply(CLOSED_REPLY),
    }),
  );
}

export function requestPrepDraft(
  input: CommandInput,
  ctx: PrepDraftCommandContext,
): Effect.Effect<Response, D1Failed, PrepDraftRequestStores> {
  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply("Only officers can request a prep draft.");
    const raidId = Number(stringOption(input, "raid"));

    if (!Number.isSafeInteger(raidId) || raidId < 1) return commandReply("That's not a valid raid ID.");
    const prepDraft = yield* PrepDraftStore;
    const activeRaidId = yield* prepDraft.readActiveRaidId(raidId);

    if (activeRaidId === null) return commandReply("Can't find that raid.");

    if (ctx.env.PREP_DRAFT === undefined || ctx.env.DISCORD_RAID_LEADERSHIP_CHANNEL_ID === undefined) return commandReply("Prep drafts are down. Write the plan yourself with `/raid plan`.");
    const existing = yield* prepDraft.readStatus(input.id);

    if (existing !== null) return commandReply(`Prep draft state: ${existing}.`);
    const enqueued = yield* startPrepDraft(ctx.env.JOBS, { id: input.id, raidId, actorId: input.actorId, now: ctx.now });

    if (!enqueued) return commandReply("The prep draft is queued. The bot will try again soon.");

    return commandReply("The assistant is working on a draft. Check it in #raid-leadership before it goes out.");
  });
}

function executePrepDraftComponent(
  input: CommandComponentInput,
  ctx: PrepDraftComponentContext,
  parsed: ParsedPrepAction,
): Effect.Effect<Response | null, D1Failed, PreparationStores> {
  return Effect.gen(function* () {
    if (!(yield* canDecidePrepDraft(input.actorId))) return commandReply(NOT_ALLOWED_REPLY);
    const draft = yield* readPrepDraft(parsed.draftId);

    if (draft === null || draft.body === null) return commandReply(CLOSED_REPLY);

    if (parsed.kind !== "discard" && parsed.kind !== "approve") {
      if (draft.status === "publishing") return commandReply(ALREADY_PUBLISHING_REPLY);

      if (draft.status !== "ready") return commandReply(CLOSED_REPLY);

      return yield* editDraft(input, ctx, draft, parsed);
    }

    if (parsed.kind === "discard" && input.type === 3) {
      if (draft.status === "publishing") return commandReply(ALREADY_PUBLISHING_REPLY);

      if (draft.status !== "ready") return commandReply(CLOSED_REPLY);

      return discardReply(yield* discardPrepDraft(ctx.env, {
        draft,
        actorId: input.actorId,
        now: ctx.now,
        transport: ctx.transport,
      }));
    }

    if (parsed.kind !== "approve" || input.type !== 3) return null;

    if (parsed.revision !== draft.revision && (draft.status === "ready" || draft.status === "publishing")) {
      if (draft.status === "ready") yield* refreshPrepDraftCard(ctx.env, ctx.transport, { ...draft, body: draft.body });

      return commandReply(STALE_APPROVE_REPLY);
    }

    return approvalReply(yield* approvePrepDraft(ctx.env, {
      draft,
      actorId: input.actorId,
      now: ctx.now,
      transport: ctx.transport,
    }, regenerateBrief));
  });
}

export async function preparePrepDraftComponent(
  input: CommandComponentInput,
  ctx: PrepDraftComponentContext,
): Promise<Effect.Effect<Response | null, D1Failed, PreparationStores>> {
  if (parseCommandId(input.customId)?.scope !== "prep") return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified?.scope !== "prep") return Effect.succeed(null);

  if (verified.action === "edit-r" || (verified.action === "edit" && input.type === 5)) return Effect.succeed(commandReply(STALE_EDIT_REPLY));
  const parsed = parsePrepAction(verified.action, verified.reference);

  return parsed === null ? Effect.succeed(null) : executePrepDraftComponent(input, ctx, parsed);
}
