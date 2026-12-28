import { Temporal } from "@js-temporal/polyfill";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import type { DiscordActionRow, DiscordButtonComponent } from "@tiger/core/discord";
import { parseAwayDates } from "./away-dates.ts";
import { runAwayDraftCreate, runAwayDraftEdit, runAwayDraftGet } from "./away-draft-action.ts";
import { runAwayConfirm, wakeEventObjects } from "./away-file-action.ts";
import { parseAwayText } from "./away-parser.ts";
import { runAwayRemove } from "./away-remove-action.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { calendarToken } from "./calendar.ts";
import type { CommandComponentInput, CommandContext, CommandInput } from "./command-context.ts";
import { commandReply, signCommandId, stringOption, verifyCommandId } from "./command-context.ts";
import {
  characterAdd,
  characterList,
  characterRemove,
  characterMain,
  memberProfile,
  whoami,
} from "./domain/member-commands.ts";
import { classSpecs, specRole } from "@tiger/core/character-classes";
import { dateLabel, dutyLabel, rankLabel, roleLabel, sentenceLabel, signupStateLabel, specClassLabel, titleLabel } from "./labels.ts";
import { runProfileSettings, type ProfileSettingsActionOutcome } from "./profile-settings-action.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { CharacterStore } from "./stores/character-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import {
  MemberCommandStore,
  characterNameKey,
  type AwayDraft,
  type AwayReasonClass,
  type CharacterList,
  type CharacterMutationResult,
  type CharacterRole,
  type WhoAmIResult,
} from "./stores/member-command-store.ts";
import { parseCharacterName } from "./stores/member-policy.ts";
import { ModelUsageStore } from "./stores/model-usage-store.ts";

const MEMBER_SCOPE = "member";

const ACTION_TTL = "These buttons stop working after 15 minutes.";

const RETRY_MESSAGE = "The bot didn't get an answer. Try again in a minute.";

function text(value: string | undefined): string {
  return value?.trim() ?? "";
}

export type MemberCommandStores = CharacterStore | MemberCommandStore | BotLogStore | ModelUsageStore;

function outcomeReply(outcome: CharacterMutationResult["outcome"]): Response {
  return commandReply(Match.value(outcome).pipe(
    Match.when("not_member", () => "This command is for active members."),
    Match.when("forbidden", () => "You don't have access to that command."),
    Match.when("invalid_name", () => "Each part of the name needs 2 to 12 letters."),
    Match.when("invalid_class", () => "Pick one of the nine classes."),
    Match.when("invalid_spec", () => "That spec doesn't go with that class."),
    Match.when("invalid_role", () => "Pick tank, healer, melee, or ranged."),
    Match.when("duplicate", () => "You already have that character."),
    Match.when("unknown_character", () => "Can't find that character."),
    Match.when("future_signup", () => "Drop the sign-up first with `/raid withdraw`."),
    Match.when("locked", () => "Your main spec and raid role are locked from 30 minutes before the raid start until its loot is settled: the raid uses the values from that time. Change them after the loot summary is posted (at the latest 6 hours after the raid ends)."),
    Match.when("stale", () => "That character changed. Try again."),
    Match.orElse(() => "Character updated."),
  ));
}

function responseWithComponents(content: string, components: readonly DiscordActionRow[]): Response {
  return Response.json({
    type: 4,
    data: {
      content,
      flags: 64,
      allowed_mentions: { parse: [] },
      components,
    },
  });
}

function button(style: number, label: string, customId: string): DiscordButtonComponent {
  return { type: 2, style, label, custom_id: customId };
}

interface ModalTextInput {
  readonly type: 4;
  readonly custom_id: string;
  readonly style: 1 | 2;
  readonly label: string;
  readonly required: boolean;
  readonly value?: string;
  readonly placeholder?: string;
  readonly max_length?: number;
}

interface ModalActionRow {
  readonly type: 1;
  readonly components: readonly ModalTextInput[];
}

function actionRow(components: readonly ModalTextInput[]): ModalActionRow {
  return { type: 1, components };
}

function buttonRow(components: readonly DiscordButtonComponent[]): DiscordActionRow {
  return { type: 1, components };
}

function modal(customId: string, values: { readonly fromDate: string | null; readonly toDate: string | null; readonly reasonClass: AwayReasonClass | null }, note?: string): Response {
  const fromInput: ModalTextInput = {
    type: 4, custom_id: "from", style: 1, label: "From (YYYY-MM-DD)", required: true,
    max_length: 10, value: values.fromDate ?? "",
  };

  const fromField = note === undefined ? fromInput : { ...fromInput, placeholder: note.slice(0, 100) };

  return Response.json({
    type: 9,
    data: {
      custom_id: customId,
      title: note === undefined ? "Away notice" : "Enter away dates",
      components: [
        actionRow([fromField]),
        actionRow([{
          type: 4,
          custom_id: "to",
          style: 1,
          label: "To (YYYY-MM-DD)",
          required: true,
          max_length: 10,
          value: values.toDate ?? "",
        }]),
        actionRow([{
          type: 4,
          custom_id: "reason",
          style: 1,
          label: "Reason class",
          required: true,
          max_length: 12,
          placeholder: "work, family, travel, or other",
          value: values.reasonClass ?? "",
        }]),
      ],
    },
  });
}

export function formatCharacters(list: CharacterList, withAddonSpecs = true): string {
  if (list.characters.length === 0) return "No characters yet. Add one: `/me character set`.";

  const lines = list.characters.map(character => {
    const main = character.isMain ? " (Main)" : "";
    const spec = character.spec === "" ? "Spec not set" : titleLabel(character.spec);

    const line = `• ${character.firstName} ${character.lastName}${main} — ${titleLabel(character.className)} · ${spec} · ${roleLabel(character.role)}`;

    return character.addonSpecs === undefined || !withAddonSpecs ? line : `${line}\n  ↳ ${character.addonSpecs}`;
  });

  if (list.omittedCount > 0) lines.push(`…and ${list.omittedCount} more.`);

  return lines.join("\n");
}

function formatAwayDraft(draft: AwayDraft): string {
  return `Away notice\nFrom: ${draft.fromDate === null ? "Not set" : dateLabel(draft.fromDate)}\nTo: ${draft.toDate === null ? "Not set" : dateLabel(draft.toDate)}\nReason: ${draft.reasonClass === null ? "Not set" : sentenceLabel(draft.reasonClass)}\n\nConfirm or Edit. ${ACTION_TTL}`;
}

async function awayActionButtons(draft: AwayDraft, secret: string): Promise<readonly DiscordActionRow[]> {
  const confirm = await signCommandId(MEMBER_SCOPE, "confirm", draft.id, secret);
  const edit = await signCommandId(MEMBER_SCOPE, "edit", draft.id, secret);

  return [buttonRow([button(3, "Confirm", confirm), button(2, "Edit", edit)])];
}

async function awayPreview(draft: AwayDraft, secret: string, assistant = false): Promise<Response> {
  return responseWithComponents(`${assistant ? "Draft by assistant\n" : ""}${formatAwayDraft(draft)}`, await awayActionButtons(draft, secret));
}

const REPLY_LIMIT = 1_950;

const NAME_HELP = "Give a first and last name, for example `Nix Daemon`.";

type SpecChoice = { readonly spec: string; readonly role: CharacterRole } | { readonly error: string };

export function specChoice(className: string, value: string): SpecChoice {
  const match = /^(.+?)\s*\(?\b(tank|healer|melee|ranged)\)?$/u.exec(value.trim().toLowerCase());
  const spec = (match?.[1] ?? value).trim().toLowerCase();
  const specs = classSpecs(className);

  if (!specs.includes(spec)) return { error: specs.length === 0 ? "Pick a class from the list." : `Pick a ${titleLabel(className)} spec: ${specs.map(titleLabel).join(", ")}.` };
  const role = specRole(className, spec) ?? (match?.[2] === "tank" || match?.[2] === "melee" ? match[2] : undefined);

  return role === undefined ? { error: `A ${specClassLabel(spec, className)} can tank or fight in melee. Pick \`${titleLabel(spec)} (Tank)\` or \`${titleLabel(spec)} (Melee)\`.` } : { spec, role };
}

function characterCommand(
  input: CommandInput,
  ctx: CommandContext,
): Effect.Effect<Response, never, CharacterStore | MemberCommandStore> {
  const subcommand = input.path[1];
  const actor = { member_id: input.actorId };
  const typed = parseCharacterName(text(stringOption(input, subcommand === "set" ? "name" : "character")));

  if (typed === null) return Effect.succeed(commandReply(NAME_HELP));

  let setChoice: { readonly className: string; readonly spec: string; readonly role: CharacterRole } | undefined;

  if (subcommand === "set") {
    const className = text(stringOption(input, "class"));
    const choice = specChoice(className, text(stringOption(input, "spec")));

    if ("error" in choice) return Effect.succeed(commandReply(choice.error));
    setChoice = { className, spec: choice.spec, role: choice.role };
  } else if (subcommand !== "main" && subcommand !== "remove") {
    return Effect.succeed(commandReply("Pick set, main, or remove."));
  }

  return Effect.gen(function* () {
    const characters = yield* CharacterStore;
    const own = yield* characters.readOwnedCharacterNames(input.actorId);
    const wanted = characterNameKey(typed.firstName, typed.lastName);
    const name = own.find(row => characterNameKey(row.firstName, row.lastName) === wanted) ?? typed;
    const oldMain = yield* characters.readActiveMain(input.actorId);

    let result: CharacterMutationResult;
    let done: string;

    if (setChoice !== undefined) {
      result = yield* characterAdd(actor, { ...name, className: setChoice.className, spec: setChoice.spec, role: setChoice.role, now: ctx.now });
      done = result.outcome === "added" ? "Character added." : "Character updated.";

      if (result.outcome === "added" && oldMain !== null) done += " Your main is unchanged. The bot uses your confirmed in-game main for your Discord server nickname.";
    } else if (subcommand === "main") {
      result = yield* characterMain(actor, { ...name, previousMainId: oldMain?.id ?? null, now: ctx.now });
      done = "Main character set.";
    } else {
      result = yield* characterRemove(actor, { ...name, now: ctx.now });
      done = "Character removed.";
    }

    if (result.outcome !== "added" && result.outcome !== "updated" && result.outcome !== "main_set" && result.outcome !== "removed") return outcomeReply(result.outcome);
    const list = yield* characterList(actor);
    const resolved = list ?? { characters: [], omittedCount: 0 };
    const full = `${done}\n\n${formatCharacters(resolved)}`;

    return commandReply(full.length <= REPLY_LIMIT ? full : `${done}\n\n${formatCharacters(resolved, false)}`.slice(0, REPLY_LIMIT));
  }).pipe(Effect.catch(() => Effect.succeed(commandReply(RETRY_MESSAGE))));
}

function profileUpdateReply(update: ProfileSettingsActionOutcome, saved: string[]): Response | null {
  return Match.value(update).pipe(
    Match.withReturnType<Response | null>(),
    Match.discriminatorsExhaustive("kind")({
      applied: current => {
        if (current.decision.updated.timezone !== undefined) saved.push(`Time zone saved: ${current.decision.updated.timezone}.`);

        if (current.decision.updated.surveys !== undefined) saved.push(`Surveys: ${current.decision.updated.surveys === "on" ? "On" : "Off"}.`);

        return null;
      },
      refused: current => current.decision.reason === "invalid_timezone"
        ? commandReply("Pick a time zone from the list, for example `America/Chicago`.")
        : commandReply("This command is for active members."),
      invalid: () => commandReply("Pick a time zone from the list, for example `America/Chicago`."),
      unavailable_evidence: () => commandReply(RETRY_MESSAGE),
      unknown_commit: current => commandReply(current.decision.message),
    }),
  );
}

const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> =>
  Exit.isExit(program);

function profileCommand(
  input: CommandInput,
  ctx: CommandContext,
): Effect.Effect<Response, never, MemberCommandStore> {
  const actor = { member_id: input.actorId };
  const timezone = stringOption(input, "timezone");
  const surveys = stringOption(input, "surveys");

  if (surveys !== undefined && surveys !== "on" && surveys !== "off") {
    return Effect.succeed(commandReply("Pick On or Off for surveys."));
  }

  let updateProgram: Effect.Effect<ProfileSettingsActionOutcome, never, MemberCommandStore> | undefined;

  if (timezone !== undefined || surveys !== undefined) {
    updateProgram = runProfileSettings({
      memberId: input.actorId,
      source: "discord",
      timezone,
      surveys,
    });

    if (isSettledExit(updateProgram) && Exit.isSuccess(updateProgram)) {
      const earlySaved: string[] = [];
      const reply = profileUpdateReply(updateProgram.value, earlySaved);

      if (reply !== null) return Effect.succeed(reply);
    }
  }

  return Effect.suspend(() => {
    const saved: string[] = [];
    let incomplete = "I could not load your profile.";

    return Effect.gen(function* () {
      if (updateProgram !== undefined) {
        const update = yield* updateProgram;
        const reply = profileUpdateReply(update, saved);

        if (reply !== null) return reply;
      }

      const result = yield* whoami(actor, { now: ctx.now });

      if (result === null) {
        return commandReply(saved.length === 0
          ? "This command is for active members."
          : [...saved, "Your profile is no longer available."].join("\n"));
      }

      incomplete = "I could not show your profile and calendar link.";
      const token = yield* tryD1("member.calendarToken", () => calendarToken(input.actorId, ctx.env.FORM_SECRET));

      const link = yield* Effect.try({
        try: () => new URL(`/calendar/${token}.ics`, ctx.env.PUBLIC_SITE_ORIGIN).href,
        catch: cause => new D1Failed({ operation: "member.calendarUrl", cause }),
      });

      const content = [...saved, ...(saved.length === 0 ? [] : [""]), `**Calendar feed:** ${link}`, "Keep this link private.", "", formatProfile(result)].join("\n").slice(0, 1_950);
      const rows = yield* tryD1("member.awayRemoveRows", () => awayRemoveRows(result.absences, ctx.env.FORM_SECRET));

      return responseWithComponents(content, rows);
    }).pipe(Effect.catch(error => {
      if (error.cause instanceof LeaseLost) return Effect.die(error.cause);

      if (saved.length > 0) return Effect.succeed(commandReply([...saved, incomplete].join("\n")));

      return Effect.succeed(commandReply(RETRY_MESSAGE));
    }));
  });
}

function discordTime(iso: string): string {
  const time = Date.parse(iso);

  return Number.isNaN(time) ? iso : `<t:${Math.floor(time / 1_000)}:F>`;
}

function formatSignups(result: WhoAmIResult): string {
  if (result.nextSignups.length === 0) return "No upcoming raids.";

  const lines = result.nextSignups.map(raid => {
    if (raid.state === "out") return `• ${raid.instance} · ${discordTime(raid.startsAt)} · Away for this raid`;
    const state = raid.state === null ? "Not signed up" : `${signupStateLabel(raid.state)}${raid.characterName === null ? "" : ` as ${raid.characterName}`}`;

    return `• ${raid.instance} · ${discordTime(raid.startsAt)} · ${state}`;
  });

  if (result.omittedSignups > 0) lines.push(`…and ${result.omittedSignups} more.`);

  return lines.join("\n");
}

function formatProfile(result: WhoAmIResult): string {
  const duties = result.duties.length === 0 ? "None" : result.duties.map(dutyLabel).join(", ");

  const absences = result.absences.length === 0
    ? "None. Use `/away` when you'll miss a raid."
    : result.absences.map(absence => `• ${dateLabel(absence.fromDate)} to ${dateLabel(absence.toDate)} · ${sentenceLabel(absence.reasonClass ?? "other")}`).join("\n");

  const omitted = result.omittedAbsences > 0 ? `\n…and ${result.omittedAbsences} more.` : "";

  return [
    `**Rank:** ${rankLabel(result.rank)} · **Duties:** ${duties}`,
    `**Time zone:** ${result.timezone ?? "Not set. Add it: `/me settings timezone:`"} · **Surveys:** ${result.surveyOptIn ? "On" : "Off"}`,
    "",
    "**Characters**",
    formatCharacters(result.characters),
    "",
    "**Next raids**",
    formatSignups(result),
    "",
    "**Away notices**",
    `${absences}${omitted}`,
  ].join("\n");
}

function scheduleCommand(
  input: CommandInput,
  ctx: CommandContext,
): Effect.Effect<Response, never, MemberCommandStore> {
  return Effect.gen(function* () {
    const result = yield* whoami({ member_id: input.actorId }, { now: ctx.now });

    if (result === null) return commandReply("This command is for active members.");

    const actions = result.rank === "member" ? "" : "\n\nUse `/raid signup` to change a raid. Use `/away` for a date range.";

    return commandReply(`**Next raids**\n${formatSignups(result)}${actions}`.slice(0, 1_950));
  }).pipe(Effect.catch(() => Effect.succeed(commandReply(RETRY_MESSAGE))));
}

async function awayRemoveRows(absences: WhoAmIResult["absences"], secret: string): Promise<DiscordActionRow[]> {
  const buttons = await Promise.all(absences.map(async absence => button(4, `Remove away ${absence.fromDate}`, await signCommandId(MEMBER_SCOPE, "remove", absence.removalToken, secret))));
  const rows: DiscordActionRow[] = [];

  for (let index = 0; index < buttons.length; index += 5) rows.push(buttonRow(buttons.slice(index, index + 5)));

  return rows;
}

function createDiscordAwayDraft(
  actorId: string,
  now: string,
): Effect.Effect<AwayDraft | Response, never, MemberCommandStore> {
  return Effect.map(runAwayDraftCreate({
    memberId: actorId,
    source: "discord",
    fromDate: null,
    toDate: null,
    reasonClass: null,
    now,
  }), result => Match.value(result).pipe(
    Match.discriminator("kind")("unavailable_evidence", "unknown_commit", () => commandReply(RETRY_MESSAGE)),
    Match.discriminatorsExhaustive("kind")({
      applied: current => current.decision.draft,
      refused: current => {
        if (current.decision.reason === "not_member") return commandReply("This command is for active members.");

        if (current.decision.reason === "forbidden") return commandReply("Only raid ranks can post away notices.");

        return commandReply("Couldn't read those dates. Hit Edit and enter them.");
      },
      invalid: () => commandReply("Couldn't read those dates. Hit Edit and enter them."),
    }),
  ));
}

function awayCommand(
  input: CommandInput,
  ctx: CommandContext,
): Effect.Effect<Response, never, MemberCommandStore | ModelUsageStore> {
  return Effect.gen(function* () {
    const words = text(stringOption(input, "when"));
    const draft = yield* createDiscordAwayDraft(input.actorId, ctx.now);

    if (draft instanceof Response) return draft;

    const editId = yield* tryD1("member.signEdit", () => signCommandId(MEMBER_SCOPE, "edit", draft.id, ctx.env.FORM_SECRET));

    if (words === "") return modal(editId, draft);
    const profile = yield* memberProfile({ member_id: input.actorId });
    const timeZone = profile?.timezone ?? "America/Chicago";

    const local = yield* Effect.try({
      try: () => parseAwayDates(words, Temporal.Instant.from(ctx.now).toZonedDateTimeISO(timeZone).toPlainDate()),
      catch: cause => new D1Failed({ operation: "member.parseAwayDates", cause }),
    });

    const parsed = local !== null ? { ok: true as const, ...local } : yield* parseAwayText(ctx.env, {
      text: words, actorId: input.actorId, requestId: input.id,
      memberTimeZone: timeZone, now: ctx.now,
    });

    if (!parsed.ok) return responseWithComponents(parsed.note, [buttonRow([button(1, "Enter the dates", editId)])]);

    const updated = yield* runAwayDraftEdit({
      memberId: input.actorId,
      source: "discord",
      draftId: draft.id,
      fromDate: parsed.from,
      toDate: parsed.to,
      reasonClass: parsed.reasonClass,
      now: ctx.now,
    });

    return yield* Match.value(updated).pipe(
      Match.discriminator("kind")("refused", "invalid", () => Effect.succeed(responseWithComponents("Couldn't read those dates. Enter them yourself.", [buttonRow([button(1, "Enter the dates", editId)])]))),
      Match.discriminator("kind")("unavailable_evidence", "unknown_commit", () => Effect.succeed(commandReply(RETRY_MESSAGE))),
      Match.discriminatorsExhaustive("kind")({
        applied: current => tryD1("member.awayPreview", () => awayPreview(current.decision.draft, ctx.env.FORM_SECRET, local === null)),
      }),
    );
  }).pipe(Effect.catch(error => error.cause instanceof LeaseLost ? Effect.die(error.cause) : Effect.succeed(commandReply(RETRY_MESSAGE))));
}

const MEMBER_COMMANDS = new Set(["character", "profile", "schedule", "away"]);

export function handleMemberCommand(
  input: CommandInput,
  ctx: CommandContext,
): Effect.Effect<Response | null, never, MemberCommandStores> {
  if (!MEMBER_COMMANDS.has(input.name)) return Effect.succeed(null);

  if (input.name === "away") return awayCommand(input, ctx);

  if (input.name === "profile") return profileCommand(input, ctx);

  if (input.name === "character") return characterCommand(input, ctx);

  return scheduleCommand(input, ctx);
}

function catchComponentFault<R>(
  effect: Effect.Effect<Response, D1Failed, R>,
): Effect.Effect<Response, never, R> {
  return effect.pipe(
    Effect.catch(error => error.cause instanceof LeaseLost ? Effect.die(error.cause) : Effect.succeed(commandReply(RETRY_MESSAGE))),
    Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) || Cause.squash(cause) instanceof LeaseLost ? Effect.failCause(cause) : Effect.succeed(commandReply(RETRY_MESSAGE))),
  );
}

function removeAwayComponent(
  actorId: string,
  noticeId: string,
): Effect.Effect<Response, never, MemberCommandStore> {
  return catchComponentFault(Effect.map(runAwayRemove({ memberId: actorId, noticeId, source: "discord" }), result => Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => commandReply(current.decision.outcome === "removed" ? "Away notice removed." : "That away notice was already removed."),
      refused: current => {
        if (current.decision.reason === "forbidden") return commandReply("Only raid ranks can manage away notices.");

        if (current.decision.reason === "not_member") return commandReply("This command is for active members.");

        return commandReply("That away notice was already removed.");
      },
      invalid: () => commandReply("That away notice was already removed."),
      unavailable_evidence: () => commandReply(RETRY_MESSAGE),
      unknown_commit: current => commandReply(current.decision.message),
    }),
  )));
}

function confirmAwayComponent(
  actorId: string,
  draftId: string,
  now: string,
  eventObjects: CommandContext["env"]["EVENT_OBJECT"],
): Effect.Effect<Response, never, MemberCommandStore | BotLogStore> {
  return catchComponentFault(Effect.map(runAwayConfirm({
    memberId: actorId,
    draftId,
    now,
    wakeAwayEvents: wakeEventObjects(eventObjects),
  }), result => Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => {
        const { notice, withdrawnSignups } = current.decision;
        const dates = notice === undefined ? "the selected dates" : `${dateLabel(notice.from)} to ${dateLabel(notice.to)}`;

        return commandReply(`Away notice saved for ${dates}. ${withdrawnSignups} sign-up(s) withdrawn.`);
      },
      refused: current => {
        if (current.decision.reason === "already_confirmed") return commandReply("That away notice is already saved.");

        if (current.decision.reason === "expired") return commandReply("That away notice expired. Use `/away` again.");

        if (current.decision.reason === "forbidden") return commandReply("Only raid ranks can post away notices.");

        return commandReply("Can't find that away notice.");
      },
      invalid: () => commandReply("Can't find that away notice."),
      unavailable_evidence: () => commandReply(RETRY_MESSAGE),
      unknown_commit: current => commandReply(current.decision.message),
    }),
  )));
}

function editAwayComponent(
  input: CommandComponentInput,
  draftId: string,
  ctx: Pick<CommandContext, "env" | "now">,
): Effect.Effect<Response, never, MemberCommandStore> {
  return catchComponentFault(Effect.gen(function* () {
    if (input.type === 3) {
      const existing = yield* runAwayDraftGet({ memberId: input.actorId, draftId, source: "discord", now: ctx.now });

      return yield* Match.value(existing).pipe(
        Match.discriminator("kind")("refused", "invalid", () => Effect.succeed(commandReply("That away notice expired. Use `/away` again."))),
        Match.discriminatorsExhaustive("kind")({
          applied: current => Effect.map(
            tryD1("member.signModal", () => signCommandId(MEMBER_SCOPE, "edit", current.decision.draft.id, ctx.env.FORM_SECRET)),
            modalId => modal(modalId, current.decision.draft),
          ),
          unavailable_evidence: () => Effect.succeed(commandReply(RETRY_MESSAGE)),
        }),
      );
    }

    const result = yield* runAwayDraftEdit({
      memberId: input.actorId,
      draftId,
      source: "discord",
      fromDate: text(input.values.get("from")) || null,
      toDate: text(input.values.get("to")) || null,
      reasonClass: text(input.values.get("reason")).toLowerCase() || null,
      now: ctx.now,
    });

    return yield* Match.value(result).pipe(
      Match.discriminator("kind")("unavailable_evidence", "unknown_commit", () => Effect.succeed(commandReply(RETRY_MESSAGE))),
      Match.discriminatorsExhaustive("kind")({
        applied: current => tryD1("member.awayPreview", () => awayPreview(current.decision.draft, ctx.env.FORM_SECRET)),
        refused: current => {
          if (current.decision.reason === "expired") return Effect.succeed(commandReply("That away notice expired. Use `/away` again."));

          if (current.decision.reason === "invalid_dates") return Effect.succeed(commandReply("Enter real dates as YYYY-MM-DD, start date first."));

          if (current.decision.reason === "invalid_reason") return Effect.succeed(commandReply("The reason has to be work, family, travel, or other."));

          return Effect.succeed(commandReply("Can't find that away notice."));
        },
        invalid: () => Effect.succeed(commandReply("Can't find that away notice.")),
      }),
    );
  }));
}

function dispatchVerifiedComponent(
  input: CommandComponentInput,
  verified: { readonly action: string; readonly reference: string },
  ctx: CommandContext,
): Effect.Effect<Response | null, never, MemberCommandStore | BotLogStore> {
  if (verified.action === "remove" && input.type === 3) {
    return removeAwayComponent(input.actorId, verified.reference);
  }

  if (verified.action === "confirm" && input.type === 3) {
    return confirmAwayComponent(input.actorId, verified.reference, ctx.now, ctx.env.EVENT_OBJECT);
  }

  if (verified.action === "edit" && (input.type === 3 || input.type === 5)) {
    return editAwayComponent(input, verified.reference, ctx);
  }

  return Effect.succeed(null);
}

export async function prepareMemberComponent(
  input: CommandComponentInput,
  ctx: CommandContext,
): Promise<Effect.Effect<Response | null, never, MemberCommandStore | BotLogStore>> {
  if (!input.customId.startsWith("tiger-team:command:")) return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified === null || verified.scope !== MEMBER_SCOPE) return Effect.succeed(null);

  return dispatchVerifiedComponent(input, verified, ctx);
}
