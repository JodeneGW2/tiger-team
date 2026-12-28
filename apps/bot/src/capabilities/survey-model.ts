import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { plain } from "./plain.ts";

export const TITLE_MAX = 80;

export const QUESTION_MAX = 100;

export const OPTION_MAX = 30;

export const MAX_OPTIONS = 5;

export const MAX_QUESTIONS = 5;

export const ANSWER_MAX = 500;

export const MINIMUM_WRITTEN_RESPONDENTS = 3;

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(QUESTION_MAX));

export const questionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("rating"), text }),
  Schema.Struct({ kind: Schema.Literal("written"), text }),
  Schema.Struct({ kind: Schema.Literal("choice"), text, options: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(OPTION_MAX))).check(Schema.isMinLength(2), Schema.isMaxLength(MAX_OPTIONS)) }),
]);

export type Question = typeof questionSchema.Type;

export const questionsSchema = Schema.Array(questionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_QUESTIONS));

export type Answer = number | string;

export const answersSchema = Schema.Array(Schema.Union([Schema.Int, Schema.String]));

export const AUDIENCES = ["all", "gm", "officer", "raider", "founding", "trial", "reserve", "member", "onyx", "amber"] as const;

export type Audience = (typeof AUDIENCES)[number];

const AUDIENCE_LABELS: Readonly<Record<Audience, string>> = {
  all: "All eligible members",
  gm: "Guild Master",
  officer: "Officers",
  raider: "Raiders",
  founding: "Founding Members",
  trial: "Trials",
  reserve: "Reserves",
  member: "Members",
  onyx: "Onyx crew",
  amber: "Amber crew",
};

export function audienceLabel(audience: Audience): string {
  return AUDIENCE_LABELS[audience];
}

export function parseAudience(value: string | undefined): Audience | null {
  return AUDIENCES.find(audience => audience === value) ?? null;
}

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

function fail(error: string) {
  return { ok: false, error } as const;
}

export const DEFAULT_QUESTIONS: readonly Question[] = [
  { kind: "rating", text: "Our raid time is well used" },
  { kind: "rating", text: "I know what to prepare" },
  { kind: "rating", text: "Decisions and loot are fair" },
  { kind: "written", text: "What one change would help most?" },
];

export function cleanTitle(text: string): string | null {
  const title = plain(text, 1_000);

  return title === "" || title.length > TITLE_MAX ? null : title;
}

export function checkQuestion(kind: Question["kind"], text: string, options: readonly string[]): Parsed<Question> {
  const question = plain(text, 1_000);

  if (question === "") return fail("Write the question");

  if (question.length > QUESTION_MAX) return fail(`Keep the question to ${QUESTION_MAX} characters`);

  if (kind !== "choice") return options.length > 0 ? fail("Only a choice question has options") : { ok: true, value: { kind, text: question } };

  const cleaned = options.flatMap(option => {
    const clean = plain(option, 1_000);

    return clean === "" ? [] : [clean];
  });

  if (cleaned.length < 2 || cleaned.length > MAX_OPTIONS) return fail(`A choice needs 2 to ${MAX_OPTIONS} options after the question, split with |`);

  if (cleaned.some(option => option.length > OPTION_MAX)) return fail(`Keep each option to ${OPTION_MAX} characters`);

  if (new Set(cleaned.map(option => option.toLowerCase())).size !== cleaned.length) return fail("Each option must be different");

  return { ok: true, value: { kind, text: question, options: cleaned } };
}

export function parseQuestionLine(line: string): Parsed<Question> {
  const match = /^(rating|choice|written)\s*:\s*(.*)$/isu.exec(line.trim());
  const kind = match?.[1]?.toLowerCase();
  const [question = "", ...options] = (match?.[2] ?? "").split("|");

  if (kind !== "rating" && kind !== "choice" && kind !== "written") return fail("Start with rating:, choice: or written:");

  if (plain(question, 1_000) === "") return fail("Write the question after the colon");

  if (kind !== "choice" && options.length > 0) return fail("Only a choice question uses | to split its options");

  return checkQuestion(kind, question, options);
}

export function formatQuestionLine(question: Question): string {
  return question.kind === "choice" ? `choice: ${[question.text, ...question.options].join(" | ")}` : `${question.kind}: ${question.text}`;
}

export function parseQuestionLines(lines: readonly string[]): Parsed<readonly Question[]> {
  const questions: Question[] = [];
  const errors: string[] = [];

  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const parsed = parseQuestionLine(line);

    if (parsed.ok) questions.push(parsed.value);
    else errors.push(`Question ${index + 1}: ${parsed.error}.`);
  }

  if (errors.length > 0) return fail(errors.join("\n"));

  return questions.length === 0 ? fail("Add at least one question.") : { ok: true, value: questions };
}

export interface FormValues {
  readonly values: ReadonlyMap<string, string>;
  readonly selected: ReadonlyMap<string, readonly string[]> | undefined;
}

export function parseAnswers(questions: readonly Question[], form: FormValues): Parsed<readonly Answer[]> {
  const answers: Answer[] = [];

  for (const [index, question] of questions.entries()) {
    const field = `q${index}`;
    const chosen = form.selected?.get(field);
    const number = chosen?.length === 1 ? Number(chosen[0]) : Number.NaN;

    if (question.kind === "rating") {
      if (!Number.isInteger(number) || number < 1 || number > 5) return fail(`Pick a rating from 1 to 5 for question ${index + 1}.`);
      answers.push(number);
    } else if (question.kind === "choice") {
      if (!Number.isInteger(number) || number < 0 || number >= question.options.length) return fail(`Pick an option for question ${index + 1}.`);
      answers.push(number);
    } else {
      const written = (form.values.get(field) ?? "").trim();

      if (written.length > ANSWER_MAX) return fail(`Keep your answer to question ${index + 1} to ${ANSWER_MAX} characters.`);
      answers.push(written);
    }
  }

  return { ok: true, value: answers };
}

function answerFits(question: Question, value: Answer | undefined): boolean {
  if (question.kind === "written") return Predicate.isString(value);

  if (!Predicate.isNumber(value) || !Number.isSafeInteger(value)) return false;

  return question.kind === "rating" ? value >= 1 && value <= 5 : value >= 0 && value <= question.options.length - 1;
}

export function answersFit(questions: readonly Question[], answers: readonly Answer[]): boolean {
  return answers.length === questions.length && questions.every((question, index) => answerFits(question, answers[index]));
}
