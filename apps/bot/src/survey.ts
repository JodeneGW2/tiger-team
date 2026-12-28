import type { Survey as Campaign, DraftLookup, DraftPatch, MoveResult } from "./capabilities/surveys.ts";
import { Hex } from "effect/encoding";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { failureCode } from "./background-failures.ts";
import { fitRows } from "./discord-format.ts";
import { D1Failed, tryD1Sync as trySync, tryD1 } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MemberCommandStore } from "./stores/member-command-store.ts";
import { SurveyStore, SurveyStoreError, type SurveyCampaignRow } from "./stores/survey-store.ts";
import type { DiscordActionRow, DiscordButtonComponent, DiscordMessagePayload, DiscordFetch } from "@tiger/core/discord";
import { plain } from "./capabilities/plain.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "./command-context.ts";
import { runProfileSettings } from "./profile-settings-action.ts";
import { queueDirectMessage } from "./raid-post-queue.ts";
import { publishSurveyResults, SurveyForumPendingError, type SurveyForumEnv, type SurveyForumStores } from "./survey-forum.ts";
import {
  answersFit, answersSchema, AUDIENCES, audienceLabel, cleanTitle, DEFAULT_QUESTIONS, formatQuestionLine, MINIMUM_WRITTEN_RESPONDENTS, parseAnswers, parseAudience, parseQuestionLines,
  questionsSchema, TITLE_MAX, type Answer, type Audience, type Question,
} from "./capabilities/survey-model.ts";
import { resultPages } from "./survey-results.ts";

const SCOPE = "survey";

export type SurveySendStores = SurveyStore | JobsStore;

export type SurveyComponentStores = SurveySendStores | MemberCommandStore;

export type SurveyRunStores = SurveyStore | SurveyForumStores | JobsStore;

export type VerifiedSurveyCommand = { readonly scope: string; readonly action: string; readonly reference: string };

const mapSurveyError = (error: D1Failed): D1Failed =>
  error.cause instanceof SurveyStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const useSurvey = <A>(
  fn: (store: typeof SurveyStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, SurveyStore> =>
  Effect.flatMap(SurveyStore, fn).pipe(Effect.mapError(mapSurveyError));

export const QUESTIONS = [
  { id: "time_used", label: "Our raid time is well used (1 to 5)" },
  { id: "expectations", label: "I know what to prepare (1 to 5)" },
  { id: "fairness", label: "Decisions and loot are fair (1 to 5)" },
] as const;

export function surveyPeriod(now: string): string {
  return now.slice(0, 7);
}

interface Totals {
  readonly answers: number;
  readonly averages: readonly number[];
  readonly comments: readonly string[];
}

export function surveyTotals(period: string): Effect.Effect<Totals, D1Failed, SurveyStore> {
  return Effect.map(useSurvey(store => store.listLegacyResponses(period)), rows => {
    const answers = rows.length;
    const average = (pick: (row: (typeof rows)[number]) => number): number => answers === 0 ? 0 : Math.round((rows.reduce((sum, row) => sum + pick(row), 0) / answers) * 10) / 10;
    const comments = rows.flatMap(row => row.comment === null || row.comment.trim() === "" ? [] : [row.comment.trim()]).sort();

    return { answers, averages: [average(row => row.time_used), average(row => row.expectations), average(row => row.fairness)], comments };
  });
}

export function totalsText(period: string, totals: Totals): string {
  if (totals.answers === 0) return `**Member survey, ${period}:** no answers.`;
  const summary = `**Member survey · ${period}**\n${totals.answers} answer${totals.answers === 1 ? "" : "s"}`;
  const averages = QUESTIONS.map((question, index) => `• ${question.label.replace(" (1 to 5)", "")}: ${totals.averages[index] ?? 0}`);
  const report = `${summary}\n\n**Averages from 1 to 5**\n${averages.join("\n")}`;

  if (totals.comments.length === 0) return report;

  if (totals.answers < MINIMUM_WRITTEN_RESPONDENTS) return `${report}\n\n${totals.comments.length} comment(s) hidden: fewer than ${MINIMUM_WRITTEN_RESPONDENTS} people answered, so they could give someone away.`;

  const heading = `${report}\n\n**Comments**\n`;
  const comments = totals.comments.map(comment => `> ${comment.replaceAll("\n", " ")}`);

  return heading + fitRows(comments, 1_950 - heading.length);
}

export type SurveyEnv = SurveyForumEnv & {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly FORM_SECRET: string;
};

export type CardServicesEnv = Pick<SurveyEnv, "FORM_SECRET">;

const ON_DEMAND_DAYS = 7;

const MAX_DRAFTS = 5;

const MENU_PAGE_SIZE = 4;

const MAX_DRAFTS_MENU_INTRO = `You have ${MAX_DRAFTS} drafts waiting. Open one below, or discard one first.`;

const INVITES_PER_RUN = 25;

const MAX_RESULT_FAILURES = 200;

const RESULTS_PER_RUN = 3;

const GM_ONLY = "Only the Guild Master can use the surveys.";

const GONE = "That survey is gone. Open the list again with `/officer members survey`.";

const CLOSED = "That survey is closed. Thanks for looking.";

const MENU_ID = "survey";

const decodeQuestions = Schema.decodeUnknownSync(questionsSchema, strictFields);

const decodeAnswersOption = Schema.decodeUnknownOption(answersSchema);

function toCampaign(row: SurveyCampaignRow): Campaign {
  return {
    id: row.id, kind: row.kind, period: row.period, title: row.title, questions: decodeQuestions(JSON.parse(row.questions)), audience: row.audience, state: row.state,
    version: row.version, sentAt: row.sent_at, expiresAt: row.expires_at, closedAt: row.closed_at, resultsDeliveredAt: row.results_delivered_at,
  };
}

export function load(id: string): Effect.Effect<Campaign | null, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const row = yield* useSurvey(store => store.readCampaign(id));

    return row === null ? null : yield* trySync("survey.decodeCampaign", () => toCampaign(row));
  });
}

function parseCampaigns(rows: readonly SurveyCampaignRow[]): Effect.Effect<readonly Campaign[], D1Failed> {
  return trySync("survey.decodeCampaigns", () => rows.map(toCampaign));
}

export function isGm(memberId: string): Effect.Effect<boolean, D1Failed, SurveyStore> {
  return useSurvey(store => store.isGm(memberId));
}

function monthEnd(period: string): string {
  const [year, month] = period.split("-").map(Number);

  return new Date(Date.UTC(year ?? 0, month ?? 0, 1)).toISOString();
}

function monthName(period: string): string {
  return new Date(`${period}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function stamp(iso: string): string {
  return `<t:${Math.floor(Date.parse(iso) / 1_000)}:f>`;
}

export function monthlyDraft(period: string, now: string): Effect.Effect<Campaign, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const id = `m${period.replace("-", "")}`;

    yield* useSurvey(store => store.insertMonthlyDraftIfMissing({
      id, period, title: `${monthName(period)} survey`, questionsJson: JSON.stringify(DEFAULT_QUESTIONS), now,
    }));
    const campaign = yield* load(id);

    if (campaign === null) return yield* Effect.fail(new D1Failed({ operation: "survey.monthlyDraft", cause: new Error("The monthly survey draft is missing") }));

    return campaign;
  });
}

interface Person {
  readonly displayName: string;
  readonly id: string;
  readonly name: string;
}

export function recipients(audience: Audience): Effect.Effect<readonly Person[], D1Failed, SurveyStore> {
  return Effect.map(useSurvey(store => store.listRecipients(audience)), rows =>
    rows.map(row => ({ id: row.id, displayName: row.display_name, name: plain(row.display_name, 40) || row.id })));
}

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

  return Hex.encode(bytes.subarray(0, 4));
}

function sign(env: CardServicesEnv, action: string, campaignId: string, version: number, extra?: string): Promise<string> {
  return signCommandId(SCOPE, action, [campaignId, String(version), ...extra === undefined ? [] : [extra]].join("-"), env.FORM_SECRET);
}

function parseRef(reference: string): { readonly id: string; readonly version: number; readonly extra: string | undefined } | null {
  const match = /^([a-z0-9]{6,12})-(\d{1,4})(?:-([a-z0-9]{1,11}))?$/u.exec(reference);

  return match?.[1] === undefined || match[2] === undefined ? null : { id: match[1], version: Number(match[2]), extra: match[3] };
}

const button = (label: string, style: 1 | 2 | 3 | 4, customId: string): DiscordButtonComponent => ({ type: 2, style, label, custom_id: customId });

const row = (...buttons: readonly DiscordButtonComponent[]): DiscordActionRow => ({ type: 1, components: buttons });

function privateReply(payload: DiscordMessagePayload): Response {
  return commandReply((payload.content ?? "").slice(0, 1_950), payload.components);
}

function kindWord(question: Question): string {
  return Match.value(question.kind).pipe(
    Match.when("rating", () => "Rating 1-5"),
    Match.when("choice", () => "Choice"),
    Match.orElse(() => "Written"),
  );
}

function describe(campaign: Campaign): string {
  const closes = campaign.expiresAt === null || campaign.state === "draft" || campaign.state === "skipped"
    ? campaign.kind === "monthly" ? `Closes at the end of ${monthName(campaign.period)}.` : `Closes ${ON_DEMAND_DAYS} days after you send it.`
    : `${campaign.state === "open" ? "Closes" : "Closed"} ${stamp(campaign.expiresAt)}.`;

  const questions = campaign.questions.map((question, index) => `${index + 1}. ${kindWord(question)}: ${plain(question.text, 100)}${question.kind === "choice" ? ` (${question.options.map(option => plain(option, 30)).join(" / ")})` : ""}`);

  return [`**${plain(campaign.title, TITLE_MAX)}**`, `${campaign.kind === "monthly" ? "Monthly survey" : "Survey"}. Who gets it: ${audienceLabel(campaign.audience)}. ${closes}`, ...questions].join("\n");
}

export function responseCounts(id: string) {
  return useSurvey(store => store.responseCounts(id));
}

function card(env: CardServicesEnv, campaign: Campaign, intro = ""): Effect.Effect<DiscordMessagePayload, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const header = intro === "" ? "" : `${intro}\n\n`;
    const refresh = button("Refresh", 2, yield* tryD1("survey.sign", () => sign(env, "view", campaign.id, campaign.version)));

    if (campaign.state === "draft") {
      return {
        content: `${header}Nothing goes to members until you approve the recipient list.\n\n${describe(campaign)}`,
        allowed_mentions: { parse: [] },
        components: [
          row(button("Edit details", 2, yield* tryD1("survey.sign", () => sign(env, "edit", campaign.id, campaign.version, "d"))), button("Edit questions", 2, yield* tryD1("survey.sign", () => sign(env, "edit", campaign.id, campaign.version, "q")))),
          row(button("Preview recipients", 1, yield* tryD1("survey.sign", () => sign(env, "preview", campaign.id, campaign.version))), button(campaign.kind === "monthly" ? "Skip this month" : "Discard", 4, yield* tryD1("survey.sign", () => sign(env, "skip", campaign.id, campaign.version)))),
        ],
      };
    }

    if (campaign.state === "skipped") {
      return { content: `${header}Skipped. Nothing was sent.\n\n${describe(campaign)}`, allowed_mentions: { parse: [] }, components: [row(button("Bring it back", 2, yield* tryD1("survey.sign", () => sign(env, "restore", campaign.id, campaign.version))))] };
    }

    if (campaign.state === "open") {
      const counts = yield* responseCounts(campaign.id);

      const progress = counts === null || counts.invited === 0 ? "No confirmed deliveries yet." : `${counts.answered} of ${counts.invited} answered so far.`;

      return { content: `${header}Open. ${progress}\n\n${describe(campaign)}`, allowed_mentions: { parse: [] }, components: [row(refresh)] };
    }

    return {
      content: `${header}${campaign.resultsDeliveredAt === null ? "Closed. The results post to the survey results forum soon." : "Closed. The results are in the survey results forum."}\n\n${describe(campaign)}`,
      allowed_mentions: { parse: [] },
      components: [row(refresh)],
    };
  });
}

function namePages(people: readonly Person[]): string[] {
  const pages: string[] = [];
  let names = "";

  for (const person of [...people].sort((left, right) => left.name.localeCompare(right.name))) {
    if (names.length + person.name.length + 2 > 1_350) {
      pages.push(names);
      names = "";
    }

    names += names === "" ? person.name : `, ${person.name}`;
  }

  return [...pages, names];
}

export function previewCard(env: CardServicesEnv, campaign: Campaign, intro = "", cursor?: string, direct = false, suppliedPeople?: readonly Person[]): Effect.Effect<DiscordMessagePayload, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const people = suppliedPeople ?? (yield* recipients(campaign.audience));
    const when = campaign.kind === "monthly" ? stamp(monthEnd(campaign.period)) : `${ON_DEMAND_DAYS} days after approval`;
    const back = button("Back to the draft", 2, yield* tryD1("survey.sign", () => sign(env, "view", campaign.id, campaign.version)));
    const header = intro === "" ? "" : `${intro}\n\n`;

    if (people.length === 0) return { content: `${header}**${plain(campaign.title, TITLE_MAX)}**: nobody is eligible for ${audienceLabel(campaign.audience)}. Change who gets it, or skip it.`, allowed_mentions: { parse: [] }, components: [row(back)] };
    const reference = yield* tryD1("survey.digest", () => digest(JSON.stringify([campaign.audience, people])));
    const pages = namePages(people);
    const changed = cursor !== undefined && cursor.slice(0, 8) !== reference;
    const page = cursor === undefined || changed ? 0 : Number.parseInt(cursor.slice(8), 36);
    const next = page + 1;

    const control = next < pages.length
      ? button("Next page", 1, yield* tryD1("survey.sign", () => sign(env, "pg", campaign.id, campaign.version, reference + next.toString(36))))
      : button(`Send to ${people.length}`, 3, yield* tryD1("survey.sign", () => sign(env, "send", campaign.id, campaign.version, reference)));

    return {
      content: [
        `${header}**${plain(campaign.title, TITLE_MAX)}**: ${audienceLabel(campaign.audience)}, **${people.length}** member${people.length === 1 ? "" : "s"} get it.`,
        changed ? "The list changed. Check it again from the first page." : "",
        pages.length > 1 ? `Page ${next} of ${pages.length}` : "",
        pages[page],
        `Each member gets a DM with Answer and Surveys off buttons. It closes ${when}.`,
        direct ? next < pages.length ? 'Reply to this message with “next page” to see the rest.' : 'Reply to this message with “send it” or press Send to approve this list.' : "Nothing is sent until you press Send.",
      ].filter(Boolean).join("\n\n"),
      allowed_mentions: { parse: [] },
      components: [row(control, back)],
    };
  });
}

function staleReply(env: CardServicesEnv, campaignId: string): Effect.Effect<Response, D1Failed> {
  return tryD1("survey.staleReply", () => sign(env, "view", campaignId, 0).then(customId => commandReply("That card is out of date: the survey changed since it was shown.", [row(button("Show the current card", 1, customId))])));
}

export function listOnDemand(page: number): Effect.Effect<{ readonly campaigns: readonly Campaign[]; readonly nextPage: number | null }, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const raw = yield* useSurvey(store => store.listOnDemandPage((page - 1) * 5));
    const rows = yield* parseCampaigns(raw);

    return { campaigns: rows.slice(0, 5), nextPage: rows.length > 5 ? page + 1 : null };
  });
}

function menu(env: CardServicesEnv, now: string, intro = "", page = 0): Effect.Effect<Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const monthly = yield* monthlyDraft(surveyPeriod(now), now);
    const offset = page * MENU_PAGE_SIZE;
    const active = yield* useSurvey(store => store.listActiveOnDemand(offset));
    const others = yield* parseCampaigns(active.campaigns);
    const remaining = Math.max(0, active.total - (offset + others.length));
    const states = { draft: "draft", open: "sent", closed: "closed", skipped: "skipped" } as const;

    const lines = [
      ...intro === "" ? [] : [intro, ""],
      "**Surveys.** Start a new one any time, or open this month's draft. Nothing goes to members until you approve the recipient list.",
      `• ${plain(monthly.title, TITLE_MAX)}: ${states[monthly.state]}`,
      ...others.map(campaign => `• ${plain(campaign.title, TITLE_MAX)}: ${states[campaign.state]}`),
      ...others.length === 0 && page > 0 ? ["No active surveys on this page."] : [],
      ...remaining > 0 ? [`${remaining} more active survey${remaining === 1 ? "" : "s"} on later pages.`] : [],
    ];

    const buttons = [
      row(button("New survey", 3, yield* tryD1("survey.sign", () => sign(env, "new", MENU_ID, 0))), button(`This month: ${states[monthly.state]}`, 1, yield* tryD1("survey.sign", () => sign(env, "view", monthly.id, monthly.version)))),
    ];

    if (others.length > 0) {
      const otherButtons = yield* tryD1("survey.signMenu", () => Promise.all(others.map(async campaign => button(`${campaign.state === "draft" ? "Draft" : "Sent"}: ${plain(campaign.title, 50)}`, 2, await sign(env, "view", campaign.id, campaign.version)))));
      buttons.push(row(...otherButtons));
    }

    if (page > 0 || remaining > 0) {
      const nav: DiscordButtonComponent[] = [];

      if (page > 0) {
        const prevPage = Math.min(page - 1, Math.max(0, Math.ceil(active.total / MENU_PAGE_SIZE) - 1));
        nav.push(button("Previous", 2, yield* tryD1("survey.sign", () => sign(env, "view", MENU_ID, prevPage))));
      }

      if (remaining > 0) nav.push(button("Next", 2, yield* tryD1("survey.sign", () => sign(env, "view", MENU_ID, page + 1))));
      buttons.push(row(...nav));
    }

    return commandReply(lines.join("\n").slice(0, 1_950), buttons);
  });
}

export function createDraft(gmId: string, now: string): Effect.Effect<Campaign | null, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const id = `s${crypto.randomUUID().replaceAll("-", "").slice(0, 7)}`;

    yield* useSurvey(store => store.insertOnDemandDraft({
      id, period: surveyPeriod(now), questionsJson: JSON.stringify(DEFAULT_QUESTIONS), gmId, now, maxDrafts: MAX_DRAFTS,
    }));
    const [draft] = yield* parseCampaigns(yield* useSurvey(store => store.listUntouchedOnDemandDraft()));

    return draft ?? null;
  });
}

function newSurvey(env: CardServicesEnv, gmId: string, now: string): Effect.Effect<Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const draft = yield* createDraft(gmId, now);

    if (draft === null) return yield* menu(env, now, MAX_DRAFTS_MENU_INTRO);

    return privateReply(yield* card(env, draft, "New survey. It starts with the questions of the monthly survey. Edit what you need."));
  });
}

function draftAt(ref: { readonly id: string; readonly version: number }): Effect.Effect<DraftLookup, D1Failed, SurveyStore> {
  return Effect.map(load(ref.id), campaign => {
    if (campaign === null) return { ok: false, reason: "gone", campaign };

    if (campaign.state !== "draft") return { ok: false, reason: "state", campaign };

    return campaign.version === ref.version ? { ok: true, campaign } : { ok: false, reason: "stale", campaign };
  });
}

function currentDraft(env: CardServicesEnv, ref: { readonly id: string; readonly version: number }): Effect.Effect<Campaign | Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const found = yield* draftAt(ref);

    if (found.ok) return found.campaign;

    if (found.campaign === null) return commandReply(GONE);

    return found.reason === "state" ? privateReply(yield* card(env, found.campaign, "That survey is not a draft anymore.")) : yield* staleReply(env, found.campaign.id);
  });
}

async function detailsModal(env: CardServicesEnv, campaign: Campaign): Promise<Response> {
  return Response.json({ type: 9, data: {
    custom_id: await sign(env, "edit", campaign.id, campaign.version, "d"),
    title: "Edit survey details",
    components: [
      { type: 18, label: "Title", description: `Members see this at the top of the invite. Up to ${TITLE_MAX} characters.`, component: { type: 4, custom_id: "title", style: 1, required: true, min_length: 1, max_length: TITLE_MAX, value: campaign.title } },
      { type: 18, label: "Who gets it", description: "Everyone eligible by default. You see the names before anything is sent.", component: { type: 3, custom_id: "audience", required: true, min_values: 1, max_values: 1, options: AUDIENCES.map(audience => ({ label: audienceLabel(audience), value: audience, default: audience === campaign.audience })) } },
    ],
  } });
}

const QUESTION_HINTS = ["rating: Our raid time is well used", "choice: Which night suits you? | Tue | Wed | Thu", "written: What one change would help most?", "rating: I know what to prepare", "written: Anything else?"];

async function questionsModal(env: CardServicesEnv, campaign: Campaign): Promise<Response> {
  return Response.json({ type: 9, data: {
    custom_id: await sign(env, "edit", campaign.id, campaign.version, "q"),
    title: "Edit survey questions",
    components: QUESTION_HINTS.map((hint, index) => {
      const field = { type: 4, custom_id: `q${index}`, style: 1, required: index === 0, max_length: 400, placeholder: hint };
      const existing = campaign.questions[index];

      return {
        type: 18,
        label: `Question ${index + 1}`,
        description: index === 0 ? "rating: score 1-5. choice: pick one, split options with |. written: free text." : "Optional. Leave empty to drop this question.",
        component: existing === undefined ? field : { ...field, value: formatQuestionLine(existing) },
      };
    }),
  } });
}

export function updateDraft(draft: Campaign, patch: DraftPatch, now: string): Effect.Effect<Campaign | null, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const saved = yield* useSurvey(store => store.updateDraft({
      id: draft.id, version: draft.version, title: patch.title ?? draft.title, audience: patch.audience ?? draft.audience,
      questionsJson: JSON.stringify(patch.questions ?? draft.questions), now,
    }));

    return saved ? yield* load(draft.id) : null;
  });
}

function saveEdit(env: CardServicesEnv, input: CommandComponentInput, ref: { readonly id: string; readonly version: number; readonly extra: string | undefined }, now: string): Effect.Effect<Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const campaign = yield* currentDraft(env, ref);

    if (campaign instanceof Response) return campaign;
    const again = (text: string, extra: "d" | "q"): Effect.Effect<Response, D1Failed> => tryD1("survey.sign", () => sign(env, "edit", campaign.id, campaign.version, extra).then(customId => privateReply({ content: text, components: [row(button(extra === "d" ? "Edit details" : "Edit questions", 1, customId))] })));
    let patch: DraftPatch;

    if (ref.extra === "d") {
      const title = cleanTitle(input.values.get("title") ?? "");
      const audience = parseAudience(input.selected?.get("audience")?.[0]);

      if (title === null || audience === null) return yield* again(`Give it a title of 1 to ${TITLE_MAX} characters and pick who gets it. Nothing was saved.`, "d");
      patch = { title, audience };
    } else {
      const lines = [0, 1, 2, 3, 4].map(index => input.values.get(`q${index}`) ?? "");
      const parsed = parseQuestionLines(lines);

      if (!parsed.ok) return yield* again(`${parsed.error}\nNothing was saved. What you sent:\n${lines.flatMap(line => line.trim() === "" ? [] : [`> ${plain(line, 150)}`]).join("\n")}`.slice(0, 1_950), "q");
      patch = { questions: parsed.value };
    }

    const fresh = yield* updateDraft(campaign, patch, now);

    return fresh === null ? yield* staleReply(env, campaign.id) : privateReply(yield* card(env, fresh, "Saved."));
  });
}

function sendNow(
  env: SurveyEnv,
  gmId: string,
  ref: { readonly id: string; readonly version: number; readonly extra: string | undefined },
  now: string,
  direct: boolean,
): Effect.Effect<Response, D1Failed, SurveySendStores> {
  return Effect.gen(function* () {
    const campaign = yield* currentDraft(env, ref);

    if (campaign instanceof Response) return campaign;

    if (campaign.kind === "monthly" && campaign.period !== surveyPeriod(now)) return commandReply("That month is over. Start a new survey instead.");
    const people = yield* recipients(campaign.audience);

    if (people.length === 0 || (yield* tryD1("survey.digest", () => digest(JSON.stringify([campaign.audience, people])))) !== ref.extra) {
      return privateReply(yield* previewCard(env, campaign, "The list is not the one you looked at. Here is the current one. Nothing was sent.", undefined, direct, people));
    }

    const expiresAt = campaign.kind === "monthly" ? monthEnd(campaign.period) : new Date(Date.parse(now) + ON_DEMAND_DAYS * 86_400_000).toISOString();
    const roster = JSON.stringify(people.map(person => [person.id, person.displayName]));

    const approved = yield* useSurvey(store => store.approveAndFreeze({
      id: campaign.id, version: campaign.version, gmId, audience: campaign.audience, rosterJson: roster, now, expiresAt,
    }));

    const fresh = yield* load(campaign.id);

    if (!approved || fresh === null) return privateReply(yield* card(env, fresh ?? campaign, "That survey was already sent, or changed. Nothing new was sent."));
    let note = `Approved for ${people.length} member${people.length === 1 ? "" : "s"}.`;

    const queued = yield* sendPendingInvites(env, now).pipe(Effect.catch(() => Effect.succeed(-1)));

    if (queued < 0) note += " Some invites go out on the next tick.";
    else if (queued < people.length) note += " The rest of the invites go out over the next few minutes.";

    return direct ? commandReply(note) : privateReply(yield* card(env, fresh, note));
  });
}

export function moveSurvey(ref: { readonly id: string; readonly version: number }, from: "draft" | "skipped", to: "draft" | "skipped", now: string): Effect.Effect<MoveResult, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const campaign = yield* load(ref.id);

    if (campaign === null) return { ok: false, reason: "gone", campaign };

    if (campaign.state !== from) return { ok: false, reason: "state", campaign };

    if (campaign.version !== ref.version) return { ok: false, reason: "stale", campaign };

    if (to === "draft" && campaign.kind === "monthly" && campaign.period !== surveyPeriod(now)) return { ok: false, reason: "over", campaign };
    const changed = yield* useSurvey(store => store.transitionState({ id: campaign.id, version: campaign.version, from, to, now, maxDrafts: MAX_DRAFTS }));

    if (changed) {
      const fresh = yield* load(campaign.id);

      return fresh === null ? { ok: false, reason: "gone", campaign: null } : { ok: true, campaign: fresh };
    }

    const current = yield* load(campaign.id);

    if (current === null) return { ok: false, reason: "gone", campaign: null };

    if (current.state !== from) return { ok: false, reason: "state", campaign: current };

    if (current.version !== ref.version) return { ok: false, reason: "stale", campaign: current };

    return { ok: false, reason: "capacity", campaign: current };
  });
}

function changeState(env: CardServicesEnv, ref: { readonly id: string; readonly version: number }, from: "draft" | "skipped", to: "draft" | "skipped", intro: string, now: string): Effect.Effect<Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const moved = yield* moveSurvey(ref, from, to, now);

    if (moved.ok) return privateReply(yield* card(env, moved.campaign, intro));

    if (moved.campaign === null) return commandReply(GONE);

    if (moved.reason === "over") return commandReply("That month is over. Start a new survey instead.");

    if (moved.reason === "capacity") return yield* menu(env, now, MAX_DRAFTS_MENU_INTRO);

    if (moved.reason === "state") return privateReply(yield* card(env, moved.campaign, `That survey is ${moved.campaign.state === "open" ? "already sent" : `not ${from === "draft" ? "a draft" : "skipped"}`}.`));

    return yield* staleReply(env, moved.campaign.id);
  });
}

const RATING_LABELS = ["1 · Strongly disagree", "2", "3 · Neutral", "4", "5 · Strongly agree"] as const;

function fieldText(question: Question, number: number): { readonly label: string; readonly description: string } {
  const hint = Match.value(question.kind).pipe(
    Match.when("rating", () => "Rate it from 1 to 5."),
    Match.when("choice", () => "Pick one."),
    Match.orElse(() => "Optional."),
  );

  return question.text.length <= 45 ? { label: question.text, description: hint } : { label: `Question ${number}`, description: question.text };
}

async function answerModal(env: CardServicesEnv, campaign: Campaign, prior: readonly Answer[] | null): Promise<Response> {
  const title = plain(campaign.title, TITLE_MAX);

  return Response.json({ type: 9, data: {
    custom_id: await sign(env, "open", campaign.id, 0),
    title: title.length > 45 ? `${title.slice(0, 44)}…` : title,
    components: campaign.questions.map((question, index) => {
      const field = `q${index}`;
      const before = prior?.[index];
      const text = fieldText(question, index + 1);

      if (question.kind === "written") {
        const input = { type: 4, custom_id: field, style: 2, required: false, max_length: 500, placeholder: "Anonymous. Shown only when 3 or more people answer." };

        return { type: 18, ...text, component: Predicate.isString(before) && before.length >= 1 ? { ...input, value: before } : input };
      }

      const options = question.kind === "rating"
        ? RATING_LABELS.map((label, position) => ({ label, value: String(position + 1), default: before === position + 1 }))
        : question.options.map((label, position) => ({ label: plain(label, 30), value: String(position), default: before === position }));

      return { type: 18, ...text, component: { type: 3, custom_id: field, required: true, min_values: 1, max_values: 1, options } };
    }),
  } });
}

function answer(
  env: CardServicesEnv,
  input: CommandComponentInput,
  ref: { readonly id: string },
  now: string,
): Effect.Effect<Response, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const campaign = yield* load(ref.id);

    if (campaign === null || campaign.state !== "open" || campaign.expiresAt === null || campaign.expiresAt <= now) return commandReply(CLOSED);

    const optout = yield* useSurvey(store => store.readRecipientOptOut(campaign.id, input.actorId));

    if (optout === null) return commandReply("This survey was not sent to you.");

    if (optout === 1) return commandReply("You turned surveys off, so this one is closed to you. Turn them back on with `/me settings surveys:On`.");

    if (input.type === 3) {
      const stored = yield* useSurvey(store => store.readAnswer(campaign.id, input.actorId));
      const prior = stored === null ? Option.none() : yield* trySync("survey.decodeAnswer", () => decodeAnswersOption(JSON.parse(stored)));

      return yield* tryD1("survey.answerModal", () => answerModal(env, campaign, Option.isSome(prior) && answersFit(campaign.questions, prior.value) ? prior.value : null));
    }

    const parsed = parseAnswers(campaign.questions, { values: input.values, selected: input.selected });

    if (!parsed.ok) return privateReply({ content: `${parsed.error} Nothing was saved.`, components: [row(button("Answer the survey", 1, yield* tryD1("survey.sign", () => sign(env, "open", campaign.id, 0))))] });

    const saved = yield* useSurvey(store => store.saveAnswer({
      campaignId: campaign.id, memberId: input.actorId, answersJson: JSON.stringify(parsed.value), now,
    }));

    if (!saved) return commandReply(CLOSED);

    return commandReply(`Thanks, got it. Your answers are anonymous. Press the Answer button again to change them until ${stamp(campaign.expiresAt)}.`);
  });
}

function surveysOff(memberId: string): Effect.Effect<Response, never, MemberCommandStore> {
  return Effect.map(runProfileSettings({ memberId, source: "discord", surveys: "off" }), result =>
    Match.value(result).pipe(
      Match.discriminator("kind")("unavailable_evidence", "unknown_commit", current => commandReply(current.decision.message)),
      Match.discriminatorsExhaustive("kind")({
        applied: () => commandReply("Done. No more surveys from the bot. You can turn them back on any time with `/me settings surveys:On`."),
        refused: () => commandReply("I can't find you on the member list, so nothing changed."),
        invalid: () => commandReply("The survey setting is invalid. Nothing was changed."),
      }),
    ));
}

export function handleSurveyCommand(input: CommandInput, ctx: Pick<CommandContext, "now"> & { readonly env: CardServicesEnv }): Effect.Effect<Response | null, D1Failed, SurveyStore> {
  if (input.name !== "survey") return Effect.succeed(null);

  return Effect.gen(function* () {
    if (!(yield* isGm(input.actorId))) return commandReply(GM_ONLY);

    return yield* menu(ctx.env, ctx.now, "");
  });
}

export function handleSurveyAction(input: CommandComponentInput, verified: VerifiedSurveyCommand, ctx: { readonly env: SurveyEnv; readonly now: string; readonly directPreview?: boolean }): Effect.Effect<Response | null, D1Failed, SurveySendStores> {
  const { env, now } = ctx;
  const ref = parseRef(verified.reference);

  if (ref === null) return Effect.succeed(commandReply(CLOSED));

  if (verified.action !== "open" && input.type === 5 && verified.action !== "edit") return Effect.succeed(null);

  if (verified.action === "open") return answer(env, input, ref, now);

  return Effect.gen(function* () {
    if (!(yield* isGm(input.actorId))) return commandReply(GM_ONLY);

    if (verified.action === "new") return yield* newSurvey(env, input.actorId, now);

    if (verified.action === "view") {
      if (ref.id === MENU_ID) return yield* menu(env, now, "", ref.version);
      const campaign = yield* load(ref.id);

      return campaign === null ? commandReply(GONE) : privateReply(yield* card(env, campaign, ""));
    }

    if (verified.action === "edit") {
      if (ref.extra !== "d" && ref.extra !== "q") return null;

      if (input.type === 5) return yield* saveEdit(env, input, ref, now);
      const campaign = yield* currentDraft(env, ref);

      return campaign instanceof Response ? campaign : yield* tryD1("survey.editModal", () => ref.extra === "d" ? detailsModal(env, campaign) : questionsModal(env, campaign));
    }

    if (verified.action === "pg" || verified.action === "preview") {
      const campaign = yield* currentDraft(env, ref);

      return campaign instanceof Response ? campaign : privateReply(yield* previewCard(env, campaign, "", ref.extra, ctx.directPreview));
    }

    if (verified.action === "send") return yield* sendNow(env, input.actorId, ref, now, ctx.directPreview ?? false);

    if (verified.action === "skip") return yield* changeState(env, ref, "draft", "skipped", "Skipped. Nothing was sent.", now);

    if (verified.action === "restore") return yield* changeState(env, ref, "skipped", "draft", "Back as a draft.", now);

    return null;
  });
}

export async function prepareSurveyComponent(input: CommandComponentInput, ctx: { readonly env: SurveyEnv; readonly now: string; readonly directPreview?: boolean }): Promise<Effect.Effect<Response | null, D1Failed, SurveyComponentStores>> {
  if (!input.customId.startsWith(`tiger-team:command:${SCOPE}:`)) return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified === null || verified.scope !== SCOPE) return Effect.succeed(null);

  if (verified.action === "off") return surveysOff(input.actorId);

  return handleSurveyAction(input, verified, ctx);
}

function inviteMessage(env: CardServicesEnv, campaign: Campaign, expiresAt: string): Promise<DiscordMessagePayload> {
  const count = campaign.questions.length;

  return Promise.all([sign(env, "open", campaign.id, 0), signCommandId(SCOPE, "off", `${campaign.id}-0`, env.FORM_SECRET)]).then(([open, off]) => ({
    content: [
      `**${plain(campaign.title, TITLE_MAX)}**`,
      `A quick survey from the GM: ${count} question${count === 1 ? "" : "s"}, about a minute. Answers are anonymous. The GM and officers only see totals, and written answers only show once at least ${MINIMUM_WRITTEN_RESPONDENTS} people have answered.`,
      `Open until ${stamp(expiresAt)}. You can change your answers any time before then.`,
      "Not into surveys? Press Surveys off. You can turn them back on any time with `/me settings surveys:On`.",
    ].join("\n\n"),
    allowed_mentions: { parse: [] },
    components: [row(button("Answer the survey", 1, open), button("Surveys off", 2, off))],
  }));
}

function sendPendingInvites(env: SurveyEnv, now: string): Effect.Effect<number, D1Failed, SurveySendStores> {
  return Effect.gen(function* () {
    const pending = yield* useSurvey(store => store.listPendingInvites(now, INVITES_PER_RUN));

    const messages = new Map<string, DiscordMessagePayload | null>();
    let queued = 0;

    for (const item of pending) {
      yield* Effect.gen(function* () {
        if (!messages.has(item.campaign_id)) {
          const campaign = yield* load(item.campaign_id);
          const payload = campaign?.expiresAt == null ? null : yield* tryD1("survey.inviteMessage", () => inviteMessage(env, campaign, campaign.expiresAt ?? ""));

          messages.set(item.campaign_id, payload);
        }

        const message = messages.get(item.campaign_id);

        if (message === null || message === undefined) return;
        yield* queueDirectMessage(env, { jobId: `survey-invite:${item.campaign_id}:${item.member_id}`, userId: item.member_id, fallbackChannelId: null }, message, now);
        yield* useSurvey(store => store.markInvited(item.campaign_id, item.member_id, now));
        queued += 1;
      }).pipe(Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "survey_invite", outcome: "retry_next_tick" })); })));
    }

    return queued;
  });
}

function closeDue(now: string): Effect.Effect<void, D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    yield* useSurvey(store => store.closeExpiredOpen(now));
    yield* useSurvey(store => store.skipPastMonthlyDrafts(surveyPeriod(now)));
  });
}

function pagesOf(campaign: Campaign): Effect.Effect<string[], D1Failed, SurveyStore> {
  return Effect.gen(function* () {
    const invited = yield* responseCounts(campaign.id);
    const rows = yield* useSurvey(store => store.listCampaignAnswers(campaign.id));

    const answers = yield* trySync("survey.decodeAnswers", () => rows.flatMap(item => {
      const parsed = decodeAnswersOption(JSON.parse(item));

      return Option.isSome(parsed) && answersFit(campaign.questions, parsed.value) ? [parsed.value] : [];
    }));

    return resultPages({ title: campaign.title, kind: campaign.kind, sentAt: campaign.sentAt ?? campaign.period, closedAt: campaign.closedAt ?? campaign.expiresAt ?? campaign.period, invited: invited?.invited ?? 0, questions: campaign.questions, answers });
  });
}

function deliverResults(
  env: SurveyEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, SurveyStore | SurveyForumStores> {
  return Effect.gen(function* () {
    const due = yield* useSurvey(store => store.listDueResults(MAX_RESULT_FAILURES, RESULTS_PER_RUN));

    for (const id of due) {
      const campaign = yield* load(id);

      if (campaign === null) continue;

      yield* Effect.gen(function* () {
        const pages = yield* pagesOf(campaign);

        if (yield* publishSurveyResults(env, transport, now, campaign.id, campaign.title, pages)) {
          yield* useSurvey(store => store.markResultsDelivered(campaign.id, now));
        }
      }).pipe(
        Effect.catch(error => {
          if (error.cause instanceof SurveyForumPendingError) return Effect.void;
          const code = failureCode(error.cause);

          return Effect.flatMap(useSurvey(store => store.incrementResultsAttempts(campaign.id)), () => Effect.sync(() => {
            console.warn(JSON.stringify({ event: "survey_results", outcome: "failed", error: code }));
          }));
        }),
      );
    }
  });
}

export function runSurveys(env: SurveyEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, SurveyRunStores> {
  return Effect.gen(function* () {
    let failure: D1Failed | undefined;

    const steps: readonly Effect.Effect<void, D1Failed, SurveyRunStores>[] = [
      Effect.asVoid(sendPendingInvites(env, now)),
      closeDue(now),
      deliverResults(env, now, transport),
    ];

    for (const step of steps) {
      yield* step.pipe(Effect.catch(error => Effect.sync(() => { failure ??= error; })));
    }

    if (failure !== undefined) return yield* Effect.fail(failure);
  });
}
