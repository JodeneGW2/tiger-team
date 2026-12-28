import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OTHER_CHOICE, questionNumber, questions, type Question, type QuestionKey } from "@tiger/core/application";
import type { ApplicationStatus } from "../stores/application-store.ts";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { RequestTime, defineContract, implement, strictFields, type Operation } from "./contract.ts";
import { CalendarDate, strictParameters } from "./effect-parameters.ts";

export const MINIMUM_GROUP = 3;

const FEWER_THAN = `fewer than ${MINIMUM_GROUP}`;

export const TOTAL_WITHHELD = "not shown while a small group is hidden";

function showCount(count: number): number | typeof FEWER_THAN {
  return count > 0 && count < MINIMUM_GROUP ? FEWER_THAN : count;
}

const DEFAULT_QUESTION = "source";

const SOURCE_NUMBER = questionNumber("source");

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

const STATUS_FILTERS = ["submitted", "open", "awaiting_join", "accepted", "declined", "archived", "unclaimed"] as const;

const DESCRIPTION = `Counts about the guild applications, for officers only. Returns numbers, never a name, a Discord id, a character or the text of an answer. For a choice question (position, schedule, teams, class, role, source) it counts each choice; teams is whether the applicant is okay with raiding with the other crew some weeks. For question ${SOURCE_NUMBER}, how the applicant found us, hand-typed answers are sorted into Discord, Reddit, a friend or guild member, Wowhead or Icy Veins, YouTube or Twitch, or Other. Buckets of fewer than 3 people are merged or hidden. It also gives counts by status (open, accepted, declined, archived, unclaimed) and the funnel, with separate numbers for people who opened the form and people who submitted. Use it for how applicants found us, how many applied, and how many were accepted.`;

export const APPLICATION_STATS_INVALID_MESSAGE = "Give an optional question (a key or a number), an optional since date as YYYY-MM-DD, and an optional status.";

const QuestionReference = Schema.Union([
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxCodePoints(40)),
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })),
]).annotate({
  description: `The question to count: its key (source, position, schedule, teams, class, role) or its number (${SOURCE_NUMBER}). Default: source, question ${SOURCE_NUMBER}, how the applicant found the guild.`,
});

const SinceDate = CalendarDate.annotate({ description: "Only applications sent on or after this day, YYYY-MM-DD. Default: all that are stored." });

const StatusFilterSchema = Schema.Literals(STATUS_FILTERS).annotate({
  description: "Only applications in this state. submitted means all of them. Default: all.",
});

export const ApplicationStatsInput = Schema.Struct({
  question: Schema.optionalKey(QuestionReference),
  since: Schema.optionalKey(SinceDate),
  status: Schema.optionalKey(StatusFilterSchema),
});

export type ApplicationStatsInput = typeof ApplicationStatsInput.Type;

type StatusFilter = (typeof STATUS_FILTERS)[number];

const SOURCE_KEYWORDS: readonly (readonly [string, RegExp])[] = [
  ["Discord", /\bdiscord\b/u],
  ["Reddit", /\breddit\b|\br\/\w+/u],
  ["A friend or guild member", /\bfriends?\b|\bguildies\b|\bguild ?mates?\b|\bguild member\b|\bcoworker\b|\bbrother\b|\bsister\b|\bword of mouth\b|\breferr?ed\b|\binvited\b/u],
  ["Wowhead or Icy Veins", /\bwowhead\b|\bicy[- ]?veins\b/u],
  ["YouTube or Twitch", /\byou ?tube\b|\byt\b|\btwitch\b|\bstream(?:er|ing)?\b|\bvideo\b/u],
];

const SOURCE_CHOICE_BUCKETS = new Map([
  ["guilds-forever", "Guilds Forever"],
  ["forever-community", "Forever community sites"],
  ["blizzard-forums", "Blizzard forums"],
  ["reddit", "Reddit"],
  ["discord", "Discord"],
  ["friend", "A friend or guild member"],
]);

const OTHER_BUCKET = "Other";

export function sourceBucket(answer: string): string {
  const known = SOURCE_CHOICE_BUCKETS.get(answer);

  if (known !== undefined) return known;
  const text = answer.startsWith(`${OTHER_CHOICE}:`) ? answer.slice(OTHER_CHOICE.length + 1) : answer;
  const lowered = text.toLowerCase();

  return SOURCE_KEYWORDS.find(([, pattern]) => pattern.test(lowered))?.[0] ?? OTHER_BUCKET;
}

function choiceBucket(question: Question, answer: string): string {
  return question.choices.find(choice => choice.value === answer)?.label ?? OTHER_BUCKET;
}

export function pickQuestion(reference: string | number | undefined): Question | null {
  if (reference === undefined) return questions.find(question => question.key === DEFAULT_QUESTION) ?? null;
  const text = String(reference).trim().toLowerCase();
  const number = /^q?#?(\d{1,2})$/u.exec(text);

  if (number?.[1] !== undefined) return questions.find(question => question.number === Number(number[1])) ?? null;

  return questions.find(question => question.key === text) ?? null;
}

function isCountable(question: Question): boolean {
  return question.kind === "radio";
}

interface RankedBucket {
  readonly rank: number | null;
  readonly label: string;
  readonly count: number | typeof FEWER_THAN;
}

interface Suppressed {
  readonly buckets: readonly RankedBucket[];
  readonly merged: number;
  readonly breakdown: boolean;
}

export function suppressSmall(counts: ReadonlyMap<string, number>, otherLabel: string = OTHER_BUCKET): Suppressed {
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);

  if (total < MINIMUM_GROUP) return { buckets: [], merged: 0, breakdown: false };
  const big: [string, number][] = [];
  let other = counts.get(otherLabel) ?? 0;
  let merged = 0;

  for (const [label, count] of counts) {
    if (label === otherLabel) continue;

    if (count >= MINIMUM_GROUP) big.push([label, count]);
    else {
      other += count;
      merged += 1;
    }
  }

  if (other >= MINIMUM_GROUP) big.push([otherLabel, other]);
  big.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const buckets: RankedBucket[] = big.map(([label, count], index) => ({ rank: index + 1, label, count }));

  if (other > 0 && other < MINIMUM_GROUP) buckets.push({ rank: null, label: otherLabel, count: FEWER_THAN });

  return { buckets, merged, breakdown: true };
}

export const APPLICATION_STATUSES = ["open", "awaiting_join", "accepted", "declined", "unclaimed"] as const satisfies readonly ApplicationStatus[];

const STATUS_ORDER = [...APPLICATION_STATUSES, "archived"] as const;

type StatusGroup = (typeof STATUS_ORDER)[number];

export interface ApplicationStatsRecord {
  readonly status: ApplicationStatus;
  readonly archived: boolean;
  readonly answer: string | null;
}

function statusGroup(application: Pick<ApplicationStatsRecord, "status" | "archived">): StatusGroup {
  return application.archived ? "archived" : application.status;
}

function matchesStatus(application: ApplicationStatsRecord, wanted: StatusFilter | undefined): boolean {
  return wanted === undefined || wanted === "submitted" || statusGroup(application) === wanted;
}

function statusCounts(applications: readonly ApplicationStatsRecord[]) {
  const entries = STATUS_ORDER.map(status => [status, showCount(applications.filter(application => statusGroup(application) === status).length)] as const);
  const hidden = entries.some(([, count]) => count === FEWER_THAN);

  return { submitted: hidden && applications.length >= MINIMUM_GROUP ? TOTAL_WITHHELD : showCount(applications.length), ...Object.fromEntries(entries) } as const;
}

export interface ApplicationFunnelTotals {
  readonly submitted: number;
  readonly drafts: number;
}

export interface ApplicationReads {
  readonly applications: (from: string, question: QuestionKey) => Operation<readonly ApplicationStatsRecord[]>;
  readonly funnel: (from: string) => Operation<ApplicationFunnelTotals>;
}

export class ApplicationStatsAccess extends Context.Service<ApplicationStatsAccess, {
  readonly officerReads: () => Operation<ApplicationReads | null>;
}>()("tiger/capabilities/ApplicationStatsAccess") {}

export type ApplicationStatsServices = ApplicationStatsAccess | RequestTime;

function funnelNumbers({ submitted: submittedCount, drafts: draftCount }: { submitted: number; drafts: number }) {
  const opened = draftCount + submittedCount;

  const sumHidden = showCount(submittedCount) === FEWER_THAN || showCount(draftCount) === FEWER_THAN;

  return { opened_form: sumHidden ? TOTAL_WITHHELD : showCount(opened), submitted: showCount(submittedCount), opened_but_not_submitted: showCount(draftCount) } as const;
}

export const FUNNEL_LABELS = {
  opened_form: "Opened the apply form (page visits that made a draft, plus every submitted application; one person can count twice)",
  submitted: "Submitted an application (finished and sent, people who actually applied)",
  opened_but_not_submitted: "Opened the form and have not submitted (drafts still in the system)",
} as const;

const Count = Schema.Union([Schema.Int, Schema.Literal(FEWER_THAN)]);

const Total = Schema.Union([Count, Schema.Literal(TOTAL_WITHHELD)]);

export const ApplicationStatsOutput = Schema.Struct({
  basis: Schema.String,
  question: Schema.Struct({ number: Schema.Int, key: Schema.String, title: Schema.String }),
  since: Schema.NullOr(Schema.String), status_filter: Schema.String, applications_counted: Total,
  answers: Schema.Array(Schema.Struct({ rank: Schema.NullOr(Schema.Int), label: Schema.String, count: Count })),
  answers_note: Schema.NullOr(Schema.String), statuses: Schema.Record(Schema.String, Total),
  funnel: Schema.Struct({
    labels: Schema.Struct({ opened_form: Schema.String, submitted: Schema.String, opened_but_not_submitted: Schema.String }),
    numbers: Schema.Struct({ opened_form: Total, submitted: Count, opened_but_not_submitted: Count }),
  }),
});

export type ApplicationStatsOutput = typeof ApplicationStatsOutput.Type;

export const ApplicationStatsRefusal = Schema.Struct({ error: Schema.String });

export type ApplicationStatsRefusal = typeof ApplicationStatsRefusal.Type;

function buildApplicationStats(
  applications: readonly ApplicationStatsRecord[],
  totals: ApplicationFunnelTotals,
  question: Question,
  since: string | undefined,
  status: StatusFilter | undefined,
): ApplicationStatsOutput {
  const funnel = funnelNumbers(totals);
  const counted = applications.filter(application => matchesStatus(application, status));
  const tally = new Map<string, number>();
  let unanswered = 0;

  for (const application of counted) {
    const answer = application.answer?.trim();

    if (answer === undefined || answer === "") {
      unanswered += 1;
      continue;
    }

    const label = question.key === DEFAULT_QUESTION ? sourceBucket(answer) : choiceBucket(question, answer);

    tally.set(label, (tally.get(label) ?? 0) + 1);
  }

  const result = suppressSmall(tally);
  const answered = counted.length - unanswered;
  const countedHidden = result.buckets.some(bucket => bucket.count === FEWER_THAN) || (unanswered > 0 && unanswered < MINIMUM_GROUP);

  const note = !result.breakdown && answered > 0
    ? `Fewer than ${MINIMUM_GROUP} applications match, so there is no breakdown. A small group could point at a person.`
    : result.buckets.some(bucket => bucket.count === FEWER_THAN) || result.merged > 0
      ? `Groups of fewer than ${MINIMUM_GROUP} people are merged into Other or shown as "${FEWER_THAN}", so nobody can be picked out.`
      : null;

  return {
    basis: "Counts from the applications still stored: decided applications are removed 90 days after the decision, so older ones are missing. Every submitted application is counted, eligible or not, unless a status is given.",
    question: { number: question.number, key: question.key, title: question.title },
    since: since ?? null,
    status_filter: status ?? "submitted",
    applications_counted: counted.length < MINIMUM_GROUP ? FEWER_THAN : countedHidden ? TOTAL_WITHHELD : counted.length,
    answers: result.breakdown ? result.buckets : [],
    answers_note: note,
    statuses: statusCounts(applications),
    funnel: { labels: FUNNEL_LABELS, numbers: funnel },
  };
}

const APPLICATION_STATS_PARAMETERS = strictParameters(ApplicationStatsInput);

export const applicationStatsContract = defineContract({
  name: "application_stats" satisfies AgentToolName,
  description: DESCRIPTION,
  access: AGENT_TOOLS.application_stats,
  parameters: APPLICATION_STATS_PARAMETERS,
  chat: { arguments: "required", invalid: APPLICATION_STATS_INVALID_MESSAGE } as const satisfies Chat,
  decodeOptions: strictFields,
  input: ApplicationStatsInput,
  output: ApplicationStatsOutput,
  failure: ApplicationStatsRefusal,
  annotations: READ,
});

export const applicationStats = implement(applicationStatsContract, values => Effect.gen(function*() {
  const access = yield* ApplicationStatsAccess;
  const { now } = yield* RequestTime;
  const reads = yield* access.officerReads();

  if (reads === null) return yield* Effect.fail({ error: "Only current officers and the GM can read application counts." });
  const question = pickQuestion(values.question);

  if (question === null) return yield* Effect.fail({ error: `That question is not on the application. Questions run from 1 to ${questions.length}.` });

  if (!isCountable(question)) return yield* Effect.fail({ error: `Question ${question.number} (${question.key}) is an open answer, and a count of it could point at a person. Only choice questions and question ${SOURCE_NUMBER} are counted.` });

  if (values.since !== undefined && values.since > now.slice(0, 10)) return yield* Effect.fail({ error: "The since date is in the future." });

  const from = values.since === undefined ? "0000-01-01T00:00:00Z" : `${values.since}T00:00:00Z`;

  const [applications, totals] = yield* Effect.all(
    [reads.applications(from, question.key), reads.funnel(from)],
    { concurrency: "unbounded" },
  );

  return buildApplicationStats(applications, totals, question, values.since, values.status);
}));
