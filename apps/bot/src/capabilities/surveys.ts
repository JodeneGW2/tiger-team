import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, strictFields, type Operation } from "./contract.ts";
import { effectParameters, ownAction } from "./effect-parameters.ts";
import { AUDIENCES, audienceLabel, checkQuestion, cleanTitle, MAX_OPTIONS, MAX_QUESTIONS, QUESTION_MAX, TITLE_MAX, type Audience, type Question } from "./survey-model.ts";
import { callIdOrNew } from "./tool-call.ts";

export interface Survey {
  readonly id: string;
  readonly kind: "monthly" | "on_demand";
  readonly period: string;
  readonly title: string;
  readonly questions: readonly Question[];
  readonly audience: Audience;
  readonly state: "draft" | "open" | "closed" | "skipped";
  readonly version: number;
  readonly sentAt: string | null;
  readonly expiresAt: string | null;
  readonly closedAt: string | null;
  readonly resultsDeliveredAt: string | null;
}

export type DraftLookup =
  | { readonly ok: true; readonly campaign: Survey }
  | { readonly ok: false; readonly reason: "gone" | "state" | "stale"; readonly campaign: Survey | null };

export type MoveResult = DraftLookup
  | { readonly ok: false; readonly reason: "over" | "capacity"; readonly campaign: Survey | null };

export interface DraftPatch {
  readonly title?: string;
  readonly audience?: Audience;
  readonly questions?: readonly Question[];
}

type Place = "draft" | "skipped";

interface Ref {
  readonly id: string;
  readonly version: number;
}

export interface SurveyJobs {
  readonly access: () => Operation<"allowed" | "not_gm" | "not_dm">;
  readonly find: (campaign: string) => Operation<Survey | null>;
  readonly page: (page: number) => Operation<{ readonly surveys: readonly Survey[]; readonly nextPage: number | null }>;
  readonly duplicateTitles: () => Operation<ReadonlySet<string>>;
  readonly eligible: (audience: Audience) => Operation<number>;
  readonly counts: (id: string) => Operation<{ readonly invited: number; readonly answered: number } | null>;
  readonly start: () => Operation<Survey | null>;
  readonly save: (draft: Survey, patch: DraftPatch) => Operation<Survey | null>;
  readonly load: (id: string) => Operation<Survey | null>;
  readonly move: (ref: Ref, from: Place, to: Place) => Operation<MoveResult>;
  readonly buttons: boolean;
  readonly preview: (draft: Survey, callId: string) => Operation<{ readonly eligible: number } | "refused">;
  readonly callId?: string | undefined;
}

export class Surveys extends Context.Service<Surveys, SurveyJobs>()("tiger/capabilities/Surveys") {}

const REFUSED_CHANNEL = "Surveys are managed only in a private DM with me. Nothing was changed.";

const REFUSED_MEMBER = "Only the Guild Master can use the surveys. Nothing was changed.";

const MAX_DRAFTS_REFUSAL = "Five drafts are waiting already. Discard one first.";

const SENT_NOTE = "Nothing was sent to members.";

const INVALID_ACTION = "Give action view, start, edit, skip, restore or preview. Nothing was changed.";

const INVALID_VIEW = "Give a survey id or monthly, or leave it out. Nothing was changed.";

const INVALID_START = "This action takes no arguments. Nothing was changed.";

const INVALID_EDIT = "Give campaign, version, and at least one of title, audience or questions. Nothing was saved.";

const INVALID_PICK = "Give campaign and version. Nothing was changed.";

const INVALID_PREVIEW = "Give campaign and version. Nothing was posted.";

const CampaignRef = Schema.String.check(Schema.isPattern(/^(?:monthly|[a-z0-9]{6,12})$/u));

const SurveyVersion = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9_999 }));

const SurveyPage = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

const SurveyAudience = Schema.Literals(AUDIENCES);

const QuestionInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("rating"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("written"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("choice"), text: Schema.String, options: Schema.Array(Schema.String).check(Schema.isMinLength(2), Schema.isMaxLength(MAX_OPTIONS)) }),
], { mode: "oneOf" });

const QuestionsInput = Schema.Array(QuestionInput).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_QUESTIONS));

const ViewInput = Schema.Struct({
  action: Schema.Literal("view"),
  campaign: Schema.optionalKey(CampaignRef),
  page: Schema.optionalKey(SurveyPage),
});

const StartInput = Schema.Struct({
  action: Schema.Literal("start"),
});

const EditInput = Schema.Struct({
  action: Schema.Literal("edit"),
  campaign: CampaignRef,
  version: SurveyVersion,
  title: Schema.optionalKey(Schema.String),
  audience: Schema.optionalKey(SurveyAudience),
  questions: Schema.optionalKey(QuestionsInput),
}).check(Schema.makeFilter(
  value => value.title !== undefined || value.audience !== undefined || value.questions !== undefined,
));

const TargetInput = Schema.Struct({
  action: Schema.Literals(["skip", "restore", "preview"]),
  campaign: CampaignRef,
  version: SurveyVersion,
});

const ManageSurveysInput = Schema.Union([ViewInput, StartInput, EditInput, TargetInput]);

const ManageSurveysParameters = Schema.Struct({
  campaign: Schema.optionalKey(CampaignRef.annotate({ description: "monthly for this month's survey, or the survey id from view." })),
  version: Schema.optionalKey(SurveyVersion.annotate({ description: "The version of the survey from the last view or result. A different version means it changed: read it again." })),
  title: Schema.optionalKey(Schema.String.annotate({ description: `The new title, up to ${TITLE_MAX} characters.` })),
  audience: Schema.optionalKey(SurveyAudience.annotate({ description: `Who gets it: ${AUDIENCES.map(audience => `${audience} (${audienceLabel(audience)})`).join(", ")}. A rank or a crew limits the survey to it.` })),
  questions: Schema.optionalKey(QuestionsInput.annotate({ description: `The whole list of questions, up to ${MAX_QUESTIONS}, each up to ${QUESTION_MAX} characters. A rating is 1 to 5, a choice has 2 to ${MAX_OPTIONS} options, a written answer is free text. It replaces the saved questions: copy the ones to keep from view.` })),
  page: Schema.optionalKey(SurveyPage.annotate({ description: "Use nextPage from view to find an older or skipped survey." })),
  action: Schema.Literals(["view", "start", "edit", "skip", "restore", "preview"]),
});

function manageSurveysInvalidMessage(value: Schema.Json): string {
  return Match.value(ownAction(value)).pipe(
    Match.when("view", () => INVALID_VIEW),
    Match.when("start", () => INVALID_START),
    Match.when("edit", () => INVALID_EDIT),
    Match.whenOr("skip", "restore", () => INVALID_PICK),
    Match.when("preview", () => INVALID_PREVIEW),
    Match.orElse(() => INVALID_ACTION),
  );
}

const QuestionOut = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["rating", "written"]), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("choice"), text: Schema.String, options: Schema.Array(Schema.String) }),
]);

const Facts = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["monthly", "on_demand"]),
  period: Schema.String,
  title: Schema.String,
  state: Schema.Literals(["draft", "open", "closed", "skipped"]),
  version: Schema.Int,
  audience: SurveyAudience,
  audienceLabel: Schema.String,
  questions: Schema.Array(QuestionOut),
  eligibleMembers: Schema.optionalKey(Schema.Int),
  invited: Schema.optionalKey(Schema.Int),
  answered: Schema.optionalKey(Schema.Int),
});

const Moved = Schema.Struct({ outcome: Schema.Literals(["draft", "saved", "skipped", "restored"]), survey: Facts, message: Schema.String });

const ManageSurveysOutput = Schema.Union([
  Schema.Struct({ surveys: Schema.Array(Schema.Struct({ ...Facts.fields, duplicateTitle: Schema.Boolean })), nextPage: Schema.NullOr(Schema.Int) }),
  Moved,
  Schema.Struct({ outcome: Schema.Literal("preview_posted"), survey: Facts, eligibleMembers: Schema.Int, message: Schema.String }),
  Schema.Struct({ survey: Facts }),
]);

const SurveyRefusal = Schema.Struct({
  error: Schema.String,
  survey: Schema.optionalKey(Facts),
});

type SurveyRefusal = typeof SurveyRefusal.Type;

interface DraftRefusals {
  readonly missing: string;
  readonly state: string;
  readonly stale: string;
}

const refuse = (error: string): Effect.Effect<never, SurveyRefusal> => Effect.fail({ error });

function requireAccess(jobs: SurveyJobs): Operation<void, SurveyRefusal> {
  return jobs.access().pipe(
    Effect.flatMap(access => (access === "allowed" ? Effect.void : refuse(access === "not_gm" ? REFUSED_MEMBER : REFUSED_CHANNEL))),
  );
}

function surveyFacts(jobs: SurveyJobs, survey: Survey, eligibleMembers?: number): Operation<typeof Facts.Type> {
  return Effect.gen(function*() {
    const summary = {
      id: survey.id,
      kind: survey.kind,
      period: survey.period,
      title: survey.title,
      state: survey.state,
      version: survey.version,
      audience: survey.audience,
      audienceLabel: audienceLabel(survey.audience),
      questions: survey.questions,
    } as const;

    if (survey.state === "draft") return { ...summary, eligibleMembers: eligibleMembers ?? (yield* jobs.eligible(survey.audience)) };
    const counts = survey.state === "skipped" ? null : yield* jobs.counts(survey.id);

    return counts === null ? summary : { ...summary, invited: counts.invited, answered: counts.answered };
  });
}

function changed(jobs: SurveyJobs, survey: Survey | null, why: string): Operation<never, SurveyRefusal> {
  return survey === null
    ? refuse(`That survey is gone. ${SENT_NOTE}`)
    : surveyFacts(jobs, survey).pipe(Effect.flatMap(current => Effect.fail({ error: `${why} ${SENT_NOTE}`, survey: current })));
}

function loadDraft(jobs: SurveyJobs, campaign: string, version: number, messages: DraftRefusals): Operation<Survey, SurveyRefusal> {
  return Effect.gen(function*() {
    const target = yield* jobs.find(campaign);

    if (target === null) return yield* refuse(messages.missing);

    if (target.state !== "draft") return yield* changed(jobs, target, messages.state);

    if (target.version !== version) return yield* changed(jobs, target, messages.stale);

    return target;
  });
}

function parseDraftPatch(args: typeof EditInput.Type): Effect.Effect<DraftPatch, SurveyRefusal> {
  const patch: { -readonly [Key in keyof DraftPatch]: DraftPatch[Key] } = {};

  if (args.title !== undefined) {
    const title = cleanTitle(args.title);

    if (title === null) return refuse(`Give a title of 1 to ${TITLE_MAX} characters. Nothing was saved.`);
    patch.title = title;
  }

  if (args.audience !== undefined) patch.audience = args.audience;

  if (args.questions !== undefined) {
    const questions: Question[] = [];
    const problems: string[] = [];

    for (const [index, item] of args.questions.entries()) {
      const checked = checkQuestion(item.kind, item.text, item.kind === "choice" ? item.options : []);

      if (checked.ok) questions.push(checked.value);
      else problems.push(`Question ${index + 1}: ${checked.error}.`);
    }

    if (problems.length > 0) return refuse(`${problems.join(" ")} Nothing was saved.`);
    patch.questions = questions;
  }

  return Effect.succeed(patch);
}

function move(jobs: SurveyJobs, campaign: string, version: number, from: Place, to: Place, done: string): Operation<typeof Moved.Type, SurveyRefusal> {
  return Effect.gen(function*() {
    const target = yield* jobs.find(campaign);

    if (target === null) return yield* refuse("No survey has that id. Nothing was changed.");
    const moved = yield* jobs.move({ id: target.id, version }, from, to);

    if (moved.ok) return { outcome: to === "skipped" ? "skipped" : "restored", survey: yield* surveyFacts(jobs, moved.campaign), message: `${done} ${SENT_NOTE}` } as const;

    if (moved.reason === "over") return yield* refuse("That month is over. Start a new survey instead. Nothing was changed.");

    if (moved.reason === "capacity") return yield* refuse(`${MAX_DRAFTS_REFUSAL} Nothing was changed.`);

    return yield* changed(jobs, moved.campaign, moved.reason === "state" ? `That survey is ${moved.campaign?.state === "open" ? "already sent" : `not ${from === "draft" ? "a draft" : "skipped"}`}.` : "That survey changed since you read it. Read it again, then try again.");
  });
}

const manageSurveysContract = defineAgentContract({
  name: "manage_surveys",
  description: "The Guild Master's survey chat, in a private DM only. view reads the pending monthly draft and other surveys including skipped ones. For a title lookup, check every page via nextPage. Ask which survey before changing a duplicateTitle. Each survey includes details (title, who gets it, questions, state, version, counts, never an answer). start makes a new on-demand draft. edit changes the title, the audience (all, a rank, or the Onyx or Amber crew) and the questions of a draft, and keeps what you leave out. skip puts a draft aside, restore brings a skipped one back. preview has the bot post the signed recipient preview in the DM, with every name, paging and the Send button. Always view first in a new turn, then pass the version you read. Only the GM can approve the final preview by direct reply or button. Read the skill officer-surveys first.",
  parameters: effectParameters(ManageSurveysParameters, strictFields),
  chat: { arguments: "required", invalid: manageSurveysInvalidMessage } as const satisfies Chat,
  input: ManageSurveysInput,
  decodeOptions: strictFields,
  output: ManageSurveysOutput,
  failure: SurveyRefusal,
  annotations: { readOnly: false },
});

export const manageSurveysAction = implement(manageSurveysContract, args => Effect.gen(function*() {
  const jobs = yield* Surveys;

  yield* requireAccess(jobs);

  return yield* Match.value(args).pipe(
    Match.when({ action: "view" }, current => Effect.gen(function*() {
      if (current.campaign !== undefined) {
        const one = yield* jobs.find(current.campaign);

        return one === null ? yield* refuse("No survey has that id.") : { survey: yield* surveyFacts(jobs, one) };
      }

      const { surveys, nextPage } = yield* jobs.page(current.page ?? 1);
      const titles = yield* jobs.duplicateTitles();

      const items = yield* Effect.forEach(
        surveys,
        item => surveyFacts(jobs, item).pipe(Effect.map(summary => ({ ...summary, duplicateTitle: titles.has(item.title.toLowerCase()) }))),
        { concurrency: "unbounded" },
      );

      return { surveys: items, nextPage };
    })),
    Match.when({ action: "start" }, () => Effect.gen(function*() {
      const draft = yield* jobs.start();

      if (draft === null) return yield* refuse(`${MAX_DRAFTS_REFUSAL} Nothing was started.`);

      return { outcome: "draft", survey: yield* surveyFacts(jobs, draft), message: `A draft is ready with the questions of the monthly survey. ${SENT_NOTE}` } as const;
    })),
    Match.when({ action: "edit" }, current => Effect.gen(function*() {
      const patch = yield* parseDraftPatch(current);

      const found = yield* loadDraft(jobs, current.campaign, current.version, {
        missing: "No survey has that id. Nothing was saved.",
        state: "That survey is not a draft anymore, so it cannot change.",
        stale: "That survey changed since you read it. Read it again, then make the change.",
      });

      const saved = yield* jobs.save(found, patch);

      if (saved === null) return yield* changed(jobs, yield* jobs.load(found.id), "That survey changed since you read it. Read it again, then make the change.");

      return { outcome: "saved", survey: yield* surveyFacts(jobs, saved), message: `Saved. ${SENT_NOTE}` } as const;
    })),
    Match.when({ action: "skip" }, current => move(jobs, current.campaign, current.version, "draft", "skipped", "Skipped.")),
    Match.when({ action: "restore" }, current => move(jobs, current.campaign, current.version, "skipped", "draft", "Back as a draft.")),
    Match.when({ action: "preview" }, current => Effect.gen(function*() {
      if (!jobs.buttons) return yield* refuse("The survey buttons are not set up. Nothing was posted.");

      const found = yield* loadDraft(jobs, current.campaign, current.version, {
        missing: "No survey has that id. Nothing was posted.",
        state: "That survey is not a draft anymore, so it has no preview.",
        stale: "That survey changed since you read it. Read it again, then ask for the preview.",
      });

      const posted = yield* jobs.preview(found, callIdOrNew(jobs.callId));

      if (posted === "refused") return yield* refuse("I can't show the preview in this DM. Nothing was sent.");

      return {
        outcome: "preview_posted",
        survey: yield* surveyFacts(jobs, found, posted.eligible),
        eligibleMembers: posted.eligible,
        message: "The recipient preview is in this DM with the full list of names, page by page. Tell the GM to reply directly to the preview with 'next page' if needed and 'send it' on the final page, or use the buttons. Nothing was sent. Do not say that it was sent, and do not paste the names again.",
      } as const;
    })),
    Match.exhaustive,
  );
}));
