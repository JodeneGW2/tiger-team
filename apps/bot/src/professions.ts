import * as Effect from "effect/Effect";
import { sha256Hex } from "@tiger/core/crypto";
import * as Match from "effect/Match";
import { bullets, section } from "./discord-format.ts";
import { isServingOfficer } from "./domain/members.ts";
import { ProfessionStore, type PlanCharacter, type PlanView, type ProfessionReport } from "./stores/profession-store.ts";
import {
  COVERAGE_MINIMUM,
  parsePlanChoices,
  PRIMARY_PROFESSIONS,
  professionLabel,
  SECONDARY_PROFESSIONS,
  UNDECIDED,
  type ChoiceProblem,
} from "./stores/profession-policy.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { runGuildProfessions, runMyProfessions, runUpdateMyProfessions, type ProfessionActionStores } from "./agent-professions.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { commandReply, pickerRow, signCommandId, stringOption, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "./command-context.ts";
import { PLAN_BUTTON, REMINDER_TEXT, reminderMessage } from "./profession-reminder.ts";
import { specClassLabel } from "./labels.ts";
import { queueProfessionPreview } from "./raid-commands.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";

const SCOPE = "professions";

const FLOW = "plans";

const NO_CHARACTERS = "No characters yet. Add one with `/me character set`, then come back.";

const OFFICERS_ONLY = "Only officers and the GM can use that.";

const RETRY_REPLY = "The bot didn't get an answer. Try again in a minute.";

const EXPIRED_FORM = "That form doesn't match a plan anymore. Use `/me professions` to open a fresh one.";

type VerifiedCommandId = NonNullable<Awaited<ReturnType<typeof verifyCommandId>>>;

export type ProfessionsStores = ProfessionActionStores | MembershipStore;

export interface ProfessionsEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly FORM_SECRET: string;
}

type ProfessionsServicesContext = Pick<CommandContext, "now"> & { readonly env: ProfessionsEnv };

const retryOrLease = <R>(program: Effect.Effect<Response | null, D1Failed, R>): Effect.Effect<Response | null, D1Failed, R> =>
  program.pipe(
    Effect.catch(error => error.cause instanceof LeaseLost ? Effect.fail(error) : Effect.succeed(commandReply(RETRY_REPLY))),
    Effect.catchDefect(defect => defect instanceof LeaseLost ? Effect.die(defect) : Effect.succeed(commandReply(RETRY_REPLY))),
  );

interface SelectOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
  readonly default?: boolean;
}

interface StringSelect {
  readonly type: 3;
  readonly custom_id: string;
  readonly placeholder: string;
  readonly min_values: number;
  readonly max_values: number;
  readonly required: boolean;
  readonly options: readonly SelectOption[];
}

interface LabeledSelect {
  readonly type: 18;
  readonly label: string;
  readonly description: string;
  readonly component: StringSelect;
}

function select(customId: string, placeholder: string, options: readonly SelectOption[], range: { readonly min: number; readonly max: number }): StringSelect {
  return { type: 3, custom_id: customId, placeholder, min_values: range.min, max_values: range.max, required: range.min > 0, options };
}

function labeled(label: string, description: string, component: StringSelect): LabeledSelect {
  return { type: 18, label, description, component };
}

function characterLabel(character: PlanCharacter): string {
  return `${character.name} · ${specClassLabel(character.spec, character.className)}${character.isMain ? " · Main" : ""}`;
}

export function planModal(customId: string, view: PlanView): Response {
  const plan = view.plan;
  const option = (code: string, chosen: readonly string[]): SelectOption => ({ label: professionLabel(code), value: code, default: chosen.includes(code) });
  const primary = plan?.primary ?? [];
  const secondary = plan?.secondary ?? [];

  return Response.json({
    type: 9,
    data: {
      custom_id: customId,
      title: `Professions: ${view.character.name}`.slice(0, 45),
      components: [
        labeled("Primary professions", "Up to two. Pick Undecided for a slot you haven't chosen.", select("primary", "Pick one or two", [
          ...PRIMARY_PROFESSIONS.map(entry => option(entry.code, primary)),
          { label: "Undecided", value: UNDECIDED, description: "Not chosen yet", default: primary.includes(UNDECIDED) },
        ], { min: 1, max: 2 })),
        labeled("Secondary skills", "Cooking, First Aid, Fishing. Pick any, or none.", select("secondary", "None yet", SECONDARY_PROFESSIONS.map(entry => option(entry.code, secondary)), { min: 0, max: SECONDARY_PROFESSIONS.length })),
        labeled("How firm is this plan?", "Officers can read names and choices in their private results.", select("status", "Pick one", [
          { label: "Tentative", value: "tentative", description: "Might still change", default: plan?.status === "tentative" },
          { label: "Confirmed", value: "confirmed", description: "This is the plan", default: plan?.status === "confirmed" },
        ], { min: 1, max: 1 })),
        labeled("Switch for guild coverage?", "If a profession runs short, could this character take it?", select("flexible", "Pick one", [
          { label: "Yes, I can switch", value: "yes", default: plan?.flexible === true },
          { label: "No, keep this plan", value: "no", default: plan?.flexible === false },
        ], { min: 1, max: 1 })),
      ],
    },
  });
}

function pickMessage(customId: string, characters: readonly PlanCharacter[]): Response {
  const options = characters.map(character => ({ label: characterLabel(character).slice(0, 100), value: String(character.id), description: character.hasPlan ? "Plan saved" : "No plan yet" }));

  return commandReply("Select a character. Each character has its own plan. Use `/me character set` to edit its class or spec.", [pickerRow(customId, "Pick a character", options)]);
}

function saveId(view: PlanView, secret: string): Effect.Effect<string, D1Failed> {
  return tryD1("professions.saveId", () => signCommandId(SCOPE, "save", `${view.character.id}_${view.plan?.revision ?? 0}`, secret));
}

function openFlow(actorId: string, ctx: ProfessionsServicesContext): Effect.Effect<Response, D1Failed, ProfessionStore> {
  return Effect.gen(function* () {
    const result = yield* runMyProfessions(ctx.env, { memberId: actorId, source: "discord" }, {});

    if (result.kind === "unavailable_evidence" || result.kind === "invalid") return commandReply(RETRY_REPLY);

    if (result.kind === "loaded") {
      const view: PlanView = { character: result.decision.character, plan: result.decision.plan };

      return planModal(yield* saveId(view, ctx.env.FORM_SECRET), view);
    }

    if (result.kind === "choose_character") {
      if (result.decision.characters.length === 0) return commandReply(NO_CHARACTERS);
      const customId = yield* tryD1("professions.pickId", () => signCommandId(SCOPE, "pick", FLOW, ctx.env.FORM_SECRET));

      return pickMessage(customId, result.decision.characters);
    }

    return commandReply(result.decision.reason === "unknown_character" ? NO_CHARACTERS : RETRY_REPLY);
  });
}

const PROBLEM_MESSAGES = {
  invalid_primary: "Pick one or two primary professions from the list. Undecided counts as one.",
  invalid_secondary: "Pick secondary skills from the list only.",
  invalid_status: "Say whether the plan is tentative or confirmed.",
  invalid_flexible: "Say whether this character could switch for guild coverage.",
} as const satisfies Record<ChoiceProblem, string>;

function problemReply(problem: ChoiceProblem): Response {
  return commandReply(PROBLEM_MESSAGES[problem]);
}

function planSummary(view: PlanView): string {
  const plan = view.plan;

  if (plan === null) return view.character.name;
  const secondary = plan.secondary.length === 0 ? "none" : plan.secondary.map(professionLabel).join(", ");
  const flexible = plan.flexible ? "Would switch to cover a gap." : "Keeping this plan.";

  return `**${view.character.name}:** ${plan.primary.map(professionLabel).join(" + ")} (${plan.status}). Secondary: ${secondary}. ${flexible}`;
}

function saveSubmit(input: CommandComponentInput, reference: string, ctx: ProfessionsServicesContext): Effect.Effect<Response, never, ProfessionActionStores> {
  const match = /^(\d{1,12})_(\d{1,9})$/u.exec(reference);

  if (match === null) return Effect.succeed(commandReply(EXPIRED_FORM));
  const answers = (field: string): readonly string[] => input.selected?.get(field) ?? [];
  const parsed = parsePlanChoices({ primary: answers("primary"), secondary: answers("secondary"), status: answers("status"), flexible: answers("flexible") });

  if (parsed.outcome !== "ok") return Effect.succeed(problemReply(parsed.outcome));
  const characterId = Number(match[1]);

  if (characterId < 1) return Effect.succeed(commandReply("Can't find that character on your list. It may have been removed."));
  const revision = Number(match[2]);
  const choices = parsed.choices;

  return Effect.map(
    runUpdateMyProfessions(ctx.env, { memberId: input.actorId, source: "discord", now: ctx.now }, {
      characterId,
      revision,
      primary: [...choices.primary],
      secondary: [...choices.secondary],
      status: choices.status,
      flexible: choices.flexible,
    }),
    result => Match.value(result).pipe(
      Match.discriminatorsExhaustive("kind")({
        applied: current => {
          const view: PlanView = { character: current.decision.character, plan: current.decision.plan };

          return commandReply(`${current.decision.outcome === "created" ? "Saved. " : "Updated. "}${planSummary(view)}\nChange it any time with \`/me professions\`.`);
        },
        refused: current => Match.value(current.decision.reason).pipe(
          Match.whenOr("invalid_primary", "invalid_secondary", "invalid_status", "invalid_flexible", reason => problemReply(reason)),
          Match.when("save_invalid_choices", () => commandReply("The plan has invalid choices. Open the form again.")),
          Match.whenOr("unknown_character", "save_unknown_character", () => commandReply("Can't find that character on your list. It may have been removed.")),
          Match.whenOr("stale", "save_stale", () => commandReply("This plan changed after you opened the form, so nothing was saved. Use `/me professions` to open the latest one.")),
          Match.whenOr("not_configured", "read_token_required", "replay_conflict", "needs_answers", "no_changes", () => commandReply(RETRY_REPLY)),
          Match.exhaustive,
        ),
        invalid: () => commandReply("The plan has invalid choices. Open the form again."),
        unavailable_evidence: () => commandReply(RETRY_REPLY),
        unknown_commit: current => commandReply(current.decision.message),
      }),
    ),
  );
}

function countLine(entry: ProfessionReport["counts"][number]): string {
  return `• ${entry.label}: ${entry.mains} / ${entry.characters}`;
}

export function reportText(report: ProfessionReport): string {
  const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

  const shortages = report.shortages.length === 0
    ? `Coverage: every target profession has ${COVERAGE_MINIMUM} or more mains.`
    : section(`Short of ${COVERAGE_MINIMUM} mains`, bullets(report.shortages.map(entry => `${entry.label} (${entry.mains})`)));

  const summary = [
    "**Profession plans**",
    `${plural(report.plannedCharacters, "character")} with a plan · ${plural(report.plannedMains, "main")}`,
    `${report.undecidedCharacters} undecided · ${report.flexibleCharacters} willing to switch`,
    `${plural(report.mainsWithoutPlan, "raid-rank main")} without a plan`,
  ].join("\n");

  return [
    summary,
    shortages,
    section("Primary (mains / all characters)", report.counts.filter(entry => entry.slot === "primary").map(countLine)),
    section("Secondary (mains / all characters)", report.counts.filter(entry => entry.slot === "secondary").map(countLine)),
  ].join("\n\n");
}

export function queueReminderPost(env: ProfessionsEnv, key: string, channelId: string, text: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const message = yield* tryD1("professions.reminderMessage", () => reminderMessage(env.FORM_SECRET, text));

    yield* queueChannelMessage(env, { jobId: `professions-announce:${key}`, channelId }, message, now);
  });
}

async function verifyProfessionsComponent(input: CommandComponentInput, secret: string): Promise<VerifiedCommandId | null> {
  if (!input.customId.startsWith(`tiger-team:command:${SCOPE}:`)) return null;
  const reminder = input.message?.embeds?.[0]?.description;
  const isPost = input.customId.startsWith(`tiger-team:command:${SCOPE}:post:`);
  const signingKey = isPost && reminder !== undefined ? `${secret}:${await sha256Hex(reminder)}` : secret;
  const verified = await verifyCommandId(input.customId, signingKey);

  return verified !== null && verified.scope === SCOPE ? verified : null;
}

function announcePreview(input: CommandInput, ctx: ProfessionsServicesContext): Effect.Effect<Response, D1Failed, MembershipStore> {
  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);
    const channelId = stringOption(input, "channel");

    if (channelId === undefined || !/^\d{17,20}$/u.test(channelId)) return commandReply("Pick the channel to post in.");

    const text = stringOption(input, "text") ?? REMINDER_TEXT;

    if (text.trim().length === 0 || text.length > 1_800) return commandReply("Enter reminder text from 1 to 1800 characters.");
    const signingKey = `${ctx.env.FORM_SECRET}:${yield* tryD1("professions.reminderDigest", () => sha256Hex(text))}`;
    const customId = yield* tryD1("professions.postId", () => signCommandId(SCOPE, "post", channelId, signingKey));

    return Response.json({
      type: 4,
      data: {
        embeds: [{ description: text }],
        content: `Preview for <#${channelId}>. Press **Post in channel** to send the text below with a **${PLAN_BUTTON}** button.`,
        flags: 64,
        allowed_mentions: { parse: [] },
        components: [{ type: 1, components: [{ type: 2, style: 1, label: `Post in channel`, custom_id: customId }] }],
      },
    });
  });
}

export function handleProfessionsCommand(input: CommandInput, ctx: ProfessionsServicesContext): Effect.Effect<Response | null, D1Failed, ProfessionsStores> {
  if (input.name !== "professions") return Effect.succeed(null);
  const subcommand = input.path[1];

  if (subcommand === undefined) return retryOrLease(openFlow(input.actorId, ctx));

  if (subcommand === "report") {
    return retryOrLease(Effect.gen(function* () {
      if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);
      const result = yield* runGuildProfessions({ memberId: input.actorId }, {});

      return Match.value(result).pipe(
        Match.discriminator("kind")("loaded", "empty", current => commandReply(reportText(current.decision.report))),
        Match.discriminator("kind")("unavailable_evidence", "invalid", () => commandReply(RETRY_REPLY)),
        Match.discriminatorsExhaustive("kind")({
          refused: () => commandReply(OFFICERS_ONLY),
        }),
      );
    }));
  }

  if (subcommand === "announce") return retryOrLease(announcePreview(input, ctx));

  if (subcommand === "preview") {
    return retryOrLease(Effect.gen(function* () {
      if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);
      const text = stringOption(input, "text") ?? REMINDER_TEXT;

      if (text.trim().length === 0 || text.length > 1_800) return commandReply("Enter reminder text from 1 to 1800 characters.");
      yield* queueProfessionPreview(ctx.env, input.id, input.actorId, text, ctx.now);

      return commandReply("Your DM preview is queued. Delivery is not yet confirmed. Its button opens the real form. Submitting saves only your own character plan; you can view it without submitting.");
    }));
  }

  return Effect.succeed(null);
}

function dispatchVerifiedComponent(input: CommandComponentInput, verified: VerifiedCommandId, ctx: ProfessionsServicesContext): Effect.Effect<Response | null, D1Failed, ProfessionsStores> {
  if (verified.action === "open" && input.type === 3) return openFlow(input.actorId, ctx);

  if (verified.action === "pick" && input.type === 3) {
    if (input.selectedValues.length !== 1) return Effect.succeed(commandReply("Select one character from your list."));
    const [choice] = input.selectedValues;
    const characterId = choice !== undefined && /^\d{1,12}$/u.test(choice) ? Number(choice) : null;

    if (characterId === null || characterId < 1) return Effect.succeed(commandReply("That character isn't on your list. Use `/me professions` again."));

    return Effect.gen(function* () {
      const result = yield* runMyProfessions(ctx.env, { memberId: input.actorId, source: "discord" }, { characterId });

      if (result.kind === "choose_character" || result.kind === "unavailable_evidence") return commandReply(RETRY_REPLY);

      if (result.kind === "loaded") {
        const view: PlanView = { character: result.decision.character, plan: result.decision.plan };

        return planModal(yield* saveId(view, ctx.env.FORM_SECRET), view);
      }

      if (result.kind === "refused") {
        return commandReply(result.decision.reason === "unknown_character" ? "That character isn't on your list. Use `/me professions` again." : RETRY_REPLY);
      }

      return commandReply("That character isn't on your list. Use `/me professions` again.");
    });
  }

  if (verified.action === "save" && input.type === 5) return saveSubmit(input, verified.reference, ctx);

  if (verified.action === "post" && input.type === 3) {
    return Effect.gen(function* () {
      if (!(yield* isServingOfficer(input.actorId))) return commandReply(OFFICERS_ONLY);
      const match = /^(\d{17,20})$/u.exec(verified.reference);
      const text = input.message?.embeds?.[0]?.description;

      if (match === null || text === undefined || text.length > 1_800) return commandReply("This preview is invalid. Open a new reminder preview.");
      const channelId = match[1];
      const previewId = input.messageId;

      if (channelId === undefined || previewId === null || !/^\d{17,20}$/u.test(previewId) || input.message?.id !== previewId) return commandReply("This preview is invalid. Open a new reminder preview.");
      yield* queueReminderPost(ctx.env, previewId, channelId, text, ctx.now);

      return commandReply(`Posting your profession reminder in <#${channelId}>.`);
    });
  }

  return Effect.succeed(null);
}

export async function prepareProfessionsComponent(input: CommandComponentInput, ctx: ProfessionsServicesContext): Promise<Effect.Effect<Response | null, D1Failed, ProfessionsStores>> {
  const verified = await verifyProfessionsComponent(input, ctx.env.FORM_SECRET);

  if (verified === null) return Effect.succeed(null);

  return retryOrLease(dispatchVerifiedComponent(input, verified, ctx));
}
