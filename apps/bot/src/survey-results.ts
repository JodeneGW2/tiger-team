import { paginate } from "./discord-format.ts";
import * as Predicate from "effect/Predicate";
import { plain } from "./capabilities/plain.ts";
import { ANSWER_MAX, MINIMUM_WRITTEN_RESPONDENTS, TITLE_MAX, type Answer, type Question } from "./capabilities/survey-model.ts";

export const PAGE_MAX = 1_850;

export interface SurveyResult {
  readonly title: string;
  readonly kind: "monthly" | "on_demand";
  readonly sentAt: string;
  readonly closedAt: string;
  readonly invited: number;
  readonly questions: readonly Question[];
  readonly answers: readonly (readonly Answer[])[];
}

function numbers(answers: SurveyResult["answers"], index: number): number[] {
  return answers.flatMap(set => {
    const answer = set[index];

    return Predicate.isNumber(answer) && Number.isFinite(answer) ? [answer] : [];
  });
}

function ratingBody(values: readonly number[]): string {
  if (values.length === 0) return "No answers.";
  const average = Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
  const spread = [5, 4, 3, 2, 1].map(score => `${score}: ${values.filter(value => value === score).length}`).join(" · ");

  return `Average ${average} from ${values.length} answer${values.length === 1 ? "" : "s"}. ${spread}`;
}

function choiceBody(options: readonly string[], values: readonly number[]): string[] {
  if (values.length === 0) return ["No answers."];

  return options.map((option, index) => {
    const count = values.filter(value => value === index).length;

    return `• ${plain(option, 100)}: ${count} (${Math.round((count / values.length) * 100)}%)`;
  });
}

function writtenLines(answers: SurveyResult["answers"], index: number): string[] {
  return answers.flatMap(set => {
    const answer = set[index];
    const line = Predicate.isString(answer) ? plain(answer, ANSWER_MAX) : "";

    return line === "" ? [] : [`> ${line}`];
  }).sort((left, right) => left.localeCompare(right));
}

function questionUnits(question: Question, number: number, result: SurveyResult, index: number): string[] {
  const heading = `**${number}. ${plain(question.text, 100)}**`;

  if (question.kind === "rating") return [`${heading}\n${ratingBody(numbers(result.answers, index))}`];

  if (question.kind === "choice") {
    const [first = "", ...rest] = choiceBody(question.options, numbers(result.answers, index));

    return [`${heading}\n${first}`, ...rest];
  }

  const lines = writtenLines(result.answers, index);

  if (lines.length === 0) return [`${heading}\nNo written answers.`];

  if (result.answers.length < MINIMUM_WRITTEN_RESPONDENTS) return [`${heading}\n${lines.length} written answer${lines.length === 1 ? "" : "s"} hidden: fewer than ${MINIMUM_WRITTEN_RESPONDENTS} people answered, so they could give someone away.`];
  const [first = "", ...rest] = lines;

  return [`${heading}\n${first}`, ...rest];
}

export function resultPages(result: SurveyResult): string[] {
  const answered = result.answers.length;
  const kind = result.kind === "monthly" ? "Monthly survey" : "Survey";

  const header = [
    `**${plain(result.title, TITLE_MAX) || "Survey"}**`,
    `${kind}, sent ${result.sentAt.slice(0, 10)}, closed ${result.closedAt.slice(0, 10)}. ${answered} of ${result.invited} answered. Answers are anonymous.`,
  ].join("\n");

  return paginate([header, ...result.questions.flatMap((question, index) => questionUnits(question, index + 1, result, index))], PAGE_MAX);
}
