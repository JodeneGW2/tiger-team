import assert from "node:assert/strict";
import { test } from "node:test";
import { formatQuestionLine, parseAnswers, parseQuestionLine, parseQuestionLines, type Answer, type Question } from "../src/capabilities/survey-model.ts";
import { paginate } from "../src/discord-format.ts";
import { PAGE_MAX, resultPages } from "../src/survey-results.ts";

test("a question line is a kind, a colon and the question, and a choice splits its options with a bar", () => {
  assert.deepEqual(parseQuestionLine("Rating: Raid time works"), { ok: true, value: { kind: "rating", text: "Raid time works" } });
  assert.deepEqual(parseQuestionLine("choice: Best night? | Tue | Wed | Tue"), { ok: false, error: "Each option must be different" });
  assert.deepEqual(parseQuestionLine("choice: Best night? | Tue | Wed"), { ok: true, value: { kind: "choice", text: "Best night?", options: ["Tue", "Wed"] } });
  assert.deepEqual(parseQuestionLine("written: Anything else?"), { ok: true, value: { kind: "written", text: "Anything else?" } });
  assert.equal(parseQuestionLine("rating: a | b").ok, false);
  assert.equal(parseQuestionLine("poll: a").ok, false);
  assert.equal(parseQuestionLine("rating:   ").ok, false);
  assert.equal(parseQuestionLine(`choice: Q | ${"x".repeat(31)} | b`).ok, false);
  assert.equal(parseQuestionLine("choice: Q | a | b | c | d | e | f").ok, false);
});

test("a question that is saved reads back as the same question", () => {
  for (const line of ["rating: Raid time works", "written: Anything else?", "choice: Best night? | Tue | Wed"]) {
    const parsed = parseQuestionLine(line);

    assert.ok(parsed.ok);
    assert.equal(formatQuestionLine(parsed.value), line);
  }
});

test("a mention or a mark in a question is removed before it is saved", () => {
  const parsed = parseQuestionLine("rating: @everyone <@123> *bold* [x](y)");

  assert.ok(parsed.ok);
  assert.doesNotMatch(parsed.value.text, /[@<>*[\]]/u);
});

test("the question form lists every problem and needs one question", () => {
  const parsed = parseQuestionLines(["rating: Fine", "nope", "", "choice: Q | a", "written: ok"]);

  assert.deepEqual(parsed, { ok: false, error: "Question 2: Start with rating:, choice: or written:.\nQuestion 4: A choice needs 2 to 5 options after the question, split with |." });
  assert.deepEqual(parseQuestionLines(["", "  "]), { ok: false, error: "Add at least one question." });
  assert.deepEqual(parseQuestionLines(["rating: One", "", "written: Two"]), { ok: true, value: [{ kind: "rating", text: "One" }, { kind: "written", text: "Two" }] });
});

const QUESTIONS: readonly Question[] = [{ kind: "rating", text: "Time" }, { kind: "choice", text: "Night", options: ["Tue", "Wed"] }, { kind: "written", text: "More" }];

const form = (values: Record<string, string>, selected: Record<string, string[]>) => ({ values: new Map(Object.entries(values)), selected: new Map(Object.entries(selected)) });

test("a form becomes one answer for each question, and a missing or out of range pick is refused", () => {
  assert.deepEqual(parseAnswers(QUESTIONS, form({ q2: "  Start on time " }, { q0: ["4"], q1: ["1"] })), { ok: true, value: [4, 1, "Start on time"] });
  assert.deepEqual(parseAnswers(QUESTIONS, form({}, { q0: ["4"], q1: ["0"] })), { ok: true, value: [4, 0, ""] });
  assert.equal(parseAnswers(QUESTIONS, form({}, { q0: ["0"], q1: ["0"] })).ok, false);
  assert.equal(parseAnswers(QUESTIONS, form({}, { q0: ["3"], q1: ["2"] })).ok, false);
  assert.equal(parseAnswers(QUESTIONS, form({}, { q0: ["3"] })).ok, false);
  assert.equal(parseAnswers(QUESTIONS, form({}, { q0: ["3", "4"], q1: ["0"] })).ok, false);
  assert.equal(parseAnswers(QUESTIONS, form({ q2: "x".repeat(501) }, { q0: ["3"], q1: ["0"] })).ok, false);
});

const base = { title: "December 2026 survey", kind: "monthly", sentAt: "2026-12-20T17:00:00.000Z", closedAt: "2027-01-01T00:05:00.000Z", invited: 10, questions: QUESTIONS } as const;

test("results hide written answers when fewer than 3 people answered, and show the numbers", () => {
  const few = resultPages({ ...base, answers: [[4, 0, "Start on time"], [5, 1, "More notes"]] }).join("\n");

  assert.match(few, /2 of 10 answered/u);
  assert.match(few, /Average 4\.5 from 2 answers\. 5: 1 · 4: 1 · 3: 0 · 2: 0 · 1: 0/u);
  assert.match(few, /• Tue: 1 \(50%\)\n• Wed: 1 \(50%\)/u);
  assert.match(few, /2 written answers hidden: fewer than 3 people answered/u);
  assert.doesNotMatch(few, /Start on time|More notes/u);
  assert.match(resultPages({ ...base, answers: [] }).join("\n"), /0 of 10 answered[\s\S]*No answers\.[\s\S]*No answers\.[\s\S]*No written answers\./u);
});

test("results show written answers from 3 people, sorted, without marks or mentions", () => {
  const text = resultPages({ ...base, answers: [[4, 0, "Start on time @everyone"], [5, 1, "<@123> *More* notes"], [3, 1, ""]] }).join("\n");

  assert.match(text, /> 123 More notes\n> Start on time everyone/u);
  assert.doesNotMatch(text.split("\n").filter(line => line.startsWith(">")).join("\n"), /[@<*]/u);
});

test("a long result is split into pages of at most 1850 characters and nothing is cut", () => {
  const answers: Answer[][] = Array.from({ length: 45 }, (_, member) => [1 + (member % 5), member % 2, `${String(member).padStart(2, "0")} ${"word ".repeat(99)}`.trim()]);
  const pages = resultPages({ ...base, invited: 45, answers });
  const text = pages.join("\n");

  assert.ok(pages.length > 10);
  assert.ok(pages.every(page => page.length <= PAGE_MAX && page.trim() !== ""));

  for (let member = 0; member < 45; member += 1) assert.ok(text.includes(`> ${String(member).padStart(2, "0")} word`), `answer ${member} is shown whole`);
  assert.equal(text.split("word word word").length - 1, 45 * 33, "every word is still there");
});

test("a unit longer than a page is split, never cut, and a heading is never left alone at the end of a page", () => {
  const long = "x".repeat(PAGE_MAX * 2 + 10);

  assert.equal(paginate([long], PAGE_MAX).join(""), long);
  assert.deepEqual(paginate(["a", "b"], 3), ["a\nb"]);
  assert.deepEqual(paginate(["aa", "bb"], 3), ["aa", "bb"]);
  const pages = resultPages({ ...base, answers: [[4, 0, "a"], [4, 0, "b"], [4, 0, "c"]], questions: [...QUESTIONS, ...QUESTIONS] });

  for (const page of pages) assert.doesNotMatch(page, /\*\*\d\. [^\n]+\*\*$/u);
});
