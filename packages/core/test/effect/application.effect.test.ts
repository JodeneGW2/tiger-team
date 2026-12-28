import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  acceptedRank,
  ADDON_REQUIRED_TEXT,
  FALLBACK_FOLLOWUP,
  applicantDecisionText,
  type Answers,
  type ApplicationAi,
  type ModelConfig,
  answerLabel,
  applicationCopy,
  characterName,
  choiceAnswer,
  isUnderAge,
  questionNumber,
  firstIncomplete,
  generateFollowup,
  questions,
  summarizeApplication,
  validateAnswer,
  wordCount,
} from "../../src/application.ts";

const decodeMessages = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Struct({ content: Schema.String })) }));

const decodeAnswers = Schema.decodeUnknownSync(Schema.Struct({ answers: Schema.Record(Schema.String, Schema.String) }));

const TEXT_MODEL = "@cf/test/text";

interface AiCall {
  readonly model: string;
  readonly input: Parameters<ApplicationAi["run"]>[1];
}

type DraftReply = ReturnType<typeof summaryPayload> | { readonly summary: number };

interface FakeAi {
  readonly config: ModelConfig;
  readonly calls: AiCall[];
}

function fakeAi(draft: DraftReply): FakeAi {
  const calls: AiCall[] = [];

  const ai: ApplicationAi = {
    async run(model, input) {
      calls.push({ model, input });

      return { response: draft };
    },
  };

  return { config: { ai, gateway: "test-gateway", textModel: TEXT_MODEL }, calls };
}


function words(prefix: string, count: number): string {
  const result: string[] = [];

  for (let index = 1; index <= count; index += 1) result.push(`${prefix}${index}`);

  return result.join(" ");
}

function completeAnswers(): Answers {
  return {
    position: "reserve",
    history: `history-evidence ${words("history", 79)}`,
    followup: words("followup", 40),
    age: "34",
    timezone: "Central",
    schedule: "varies",
    availability: words("availability", 30),
    teams: "yes",
    class: "warrior",
    role: "tank",
    character: "Test Raider",
    experience: words("experience", 30),
    capability: words("capability", 50),
    preparation: words("preparation", 40),
    conduct: words("conduct", 50),
    loot: words("loot", 60),
    feedback: `feedback-evidence ${words("feedback", 39)}`,
    source: "other:A raid leader's stream",
  };
}

function summaryPayload(answers: Answers) {
  return {
    summary: "The answers describe concrete preparation and shared raid decisions.",
    strengths: [
      { text: "The response gives a concrete feedback example.", question: questionNumber("feedback"), extract: "feedback-evidence", kind: "fact" },
      { text: "Invented quote.", question: questionNumber("feedback"), extract: "not in the answer", kind: "fact" },
    ],
    concerns: [
      { text: "Their part in the event needs clarification.", question: questionNumber("conduct"), extract: answers.conduct?.split(" ")[0], kind: "inference" },
    ],
    questions: ["What cover limits should the officer confirm?"],
  };
}

it("counts Unicode words and characters after answer normalization", () => {
  assert.equal(wordCount("  café\r\n東京 😀 !!!\rnext  "), 3);
  const question = questions[questionNumber("followup") - 1];
  assert.ok(question);
  const base = words("word", 40);
  const atCap = `${"😀".repeat(1_000 - base.length)}${base}`;
  const overCap = `${"😀".repeat(1_001 - base.length)}${base}`;
  assert.equal(validateAnswer(question, atCap), null);
  assert.equal(validateAnswer(question, overCap), applicationCopy["error.long"].replace("{max}", "120").replace("{characters}", "1000"));
});
 
it("accepts one-word text answers but rejects trim-empty answers", () => {
  const question = questions[questionNumber("followup") - 1];
  assert.ok(question);
  assert.equal(validateAnswer(question, "answer"), null);
  assert.equal(validateAnswer(question, " \t\r\n "), applicationCopy["error.required"]);
});

it("offers seven postings in application order and rejects unknown positions", () => {
  const positionQuestion = questions[0];
  assert.ok(positionQuestion);
  assert.deepEqual(
    positionQuestion.choices.map((choice) => choice.value),
    [
      "raid-lead",
      "loot-and-gear-officer",
      "tank",
      "healer",
      "melee-dps",
      "ranged-dps",
      "reserve",
    ],
  );
  assert.equal(validateAnswer(positionQuestion, "not-a-posting"), applicationCopy["error.required"]);
  assert.equal(validateAnswer(positionQuestion, "loot-and-gear-officer"), null);
  assert.equal(validateAnswer(positionQuestion, "tank-lead"), applicationCopy["error.required"]);
  assert.deepEqual(acceptedRank("tank-lead"), { rank: "officer", duties: ["tank_lead"] });
});

it("firstIncomplete applies age, schedule, and follow-up gates in order", () => {
  const answers = completeAnswers();
  const missingHistory: Answers = { ...answers };
  delete missingHistory.history;
  const missingFollowup: Answers = { ...answers };
  delete missingFollowup.followup;
  assert.equal(firstIncomplete({}, false), 1);
  assert.equal(firstIncomplete(missingHistory, true), questionNumber("history"));
  assert.equal(firstIncomplete(missingFollowup, false), questionNumber("followup"));
  assert.equal(firstIncomplete({ ...answers, age: "16" }, true), questionNumber("age"), "under 18 stops at the age question");
  assert.equal(firstIncomplete({ ...answers, age: "yes" }, true), questionNumber("age"), "the earlier yes answer is not an age");
  assert.equal(firstIncomplete({ ...answers, age: "340" }, true), questionNumber("age"), "an age out of range is a typing error");
  assert.equal(firstIncomplete({ ...answers, position: "tank", schedule: "wednesday" }, true), questionNumber("schedule"));
  assert.ok(questionNumber("schedule") < questionNumber("history"), "the eligibility questions come before the long answers");
  assert.equal(firstIncomplete(answers, true), questions.length + 1, "a complete application goes to the review screen");
});

it("a character name is a first and last name of 2 to 12 letters each", () => {
  const question = questions[questionNumber("character") - 1];

  assert.ok(question);
  assert.deepEqual(characterName("Nix Daemon"), { first: "Nix", last: "Daemon" });
  assert.deepEqual(characterName("  Zoë   Hartmann "), { first: "Zoë", last: "Hartmann" });
  assert.equal(validateAnswer(question, "Nix Daemon"), null);

  for (const wrong of ["Nix", "N Daemon", "Nix Daemon Three", "Nix D4emon", "Averyveryverylongname Daemon"]) {
    assert.equal(validateAnswer(question, wrong), applicationCopy["error.character"], wrong);
  }
});

it("age is a whole number of years, and under 18 is a valid answer that stops the flow", () => {
  const age = questions[questionNumber("age") - 1];

  assert.ok(age);
  assert.equal(validateAnswer(age, "34"), null);
  assert.equal(validateAnswer(age, "16"), null, "the answer is valid; the flow stops on it");
  assert.equal(isUnderAge("16"), true);
  assert.equal(isUnderAge("18"), false);

  for (const typo of ["yes", "3.5", "-4", "0", "340", "thirty"]) {
    assert.equal(validateAnswer(age, typo), applicationCopy["error.age"], typo);
    assert.equal(isUnderAge(typo), false, `${typo} is a typing error, not a stop`);
  }
});

const FOLLOWUP = "How did you check whether the change improved the result you described in that raid?";

it.live("the text model never receives the age or Discord identity", () => Effect.gen(function* () {
  const answers = completeAnswers();
  const { config, calls } = fakeAi(summaryPayload(answers));

  yield* summarizeApplication(answers, FOLLOWUP, config);

  const text = calls.find(call => call.model === TEXT_MODEL);
  const input = decodeMessages(text?.input);
  const sent = decodeAnswers(JSON.parse(input.messages[1]?.content ?? ""));

  const { age: _age, character: _character, source: _source, ...allowed } = answers;
  assert.deepEqual(sent.answers, allowed);
  assert.equal(JSON.stringify(text?.input).includes("discord_user"), false);
  assert.equal(JSON.stringify(text?.input).includes("rubric_levels"), false, "the draft reads no scores");
  assert.equal(calls.length, 1, "one text call");
}));

it.live("the text model reads the guild profile and the fairness rules", () => Effect.gen(function* () {
  const answers = completeAnswers();
  const { config, calls } = fakeAi(summaryPayload(answers));

  yield* summarizeApplication(answers, FOLLOWUP, config);

  const text = JSON.stringify(calls[0]?.input);

  assert.ok(text.includes("experienced raiders who want real progression on a limited schedule"));
  assert.ok(text.includes("never judge whether an applicant has a career, a family, or free time"));
}));

it.live("quotes must be word for word", () => Effect.gen(function* () {
  const answers = completeAnswers();
  const summary = yield* summarizeApplication(answers, FOLLOWUP, fakeAi(summaryPayload(answers)).config);

  assert.ok(summary);
  assert.deepEqual(summary.strengths.map(item => item.extract), ["feedback-evidence"], "the invented quote is dropped");
  assert.equal(summary.concerns.length, 1);
  assert.equal("scores" in summary || "overall" in summary || "effort" in summary, false, "no scores");
  assert.equal(summary.summary, "The answers describe concrete preparation and shared raid decisions.");
}));

it.live("a draft in JSON text is parsed, and an unusable one is no draft", () => Effect.gen(function* () {
  const answers = completeAnswers();

  assert.equal(yield* summarizeApplication(answers, FOLLOWUP, fakeAi({ summary: 3 }).config), null, "an unusable draft is no draft");

  const { config } = fakeAi(summaryPayload(answers));
  const asText: ModelConfig = { ...config, ai: { run: async () => ({ response: JSON.stringify(summaryPayload(answers)) }) } };

  assert.ok(yield* summarizeApplication(answers, FOLLOWUP, asText));
}));

it.live("the follow-up comes from the text model, and falls back without config or with an unusable question", () => Effect.gen(function* () {
  const good = "What did you notice on the next pull that told you the new spread marks had worked?";
  let calls = 0;

  const ai: ApplicationAi = {
    async run() {
      calls += 1;

      return { response: good };
    },
  };

  const config: ModelConfig = { ai, gateway: "g", textModel: TEXT_MODEL };

  assert.deepEqual(yield* generateFollowup("I moved the raid spread marks.", config), { question: good, source: "generated" });
  assert.deepEqual(yield* generateFollowup("history", undefined), { question: FALLBACK_FOLLOWUP, source: "fallback" });
  assert.equal(calls, 1);

  const unusable: ModelConfig = { ...config, ai: { run: async () => ({ response: "Tell me more." }) } };

  assert.deepEqual(yield* generateFollowup("I moved the raid spread marks.", unusable), { question: FALLBACK_FOLLOWUP, source: "fallback" });
}));

it("the two-teams question follows availability and takes one of three choices, and no answer stops the form", () => {
  const question = questions[questionNumber("teams") - 1];

  assert.ok(question);
  assert.equal(question.number, questionNumber("availability") + 1);
  assert.equal(question.kind, "radio");
  assert.deepEqual(question.choices.map(choice => choice.value), ["yes", "prefer", "no"]);
  assert.match(question.title, /two crews, Onyx and Amber/u);
  assert.match(question.title, /friends/u);

  for (const value of ["yes", "prefer", "no"]) assert.equal(validateAnswer(question, value), null);
  assert.notEqual(validateAnswer(question, "maybe"), null);
  assert.equal(firstIncomplete({ ...completeAnswers(), teams: "no" }, true), questions.length + 1, "a No answer still reaches the review");
});

it("the source question takes a listed choice or a short Other text", () => {
  const question = questions[questionNumber("source") - 1];
  assert.ok(question);
  assert.equal(question.number, questions.length, "the source question is last");
  assert.equal(choiceAnswer(question, "reddit", "ignored"), "reddit");
  assert.equal(choiceAnswer(question, "other", "  A friend's stream "), "other:A friend's stream");
  assert.equal(validateAnswer(question, "reddit"), null);
  assert.equal(validateAnswer(question, "other:A friend's stream"), null);
  assert.equal(validateAnswer(question, choiceAnswer(question, "other", "")), applicationCopy["error.required"]);
  assert.equal(validateAnswer(question, "other"), applicationCopy["error.required"]);
  assert.notEqual(validateAnswer(question, `other:${"x".repeat(61)}`), null);
  assert.equal(validateAnswer(question, "myspace"), applicationCopy["error.required"]);
  assert.equal(answerLabel(question, "reddit"), "Reddit");
  assert.equal(answerLabel(question, "other:A friend's stream"), "Other: A friend's stream");
  const position = questions[questionNumber("position") - 1];
  assert.ok(position);
  assert.equal(choiceAnswer(position, "other", "text"), "other", "only the source question has an Other text");
});

it.live("an application sent before the source question still gets a summary, and no model reads the source", () => Effect.gen(function* () {
  const answers = completeAnswers();
  delete answers.source;
  const summary = yield* summarizeApplication(answers, FOLLOWUP, fakeAi(summaryPayload(answers)).config);

  assert.ok(summary);
  const ai = fakeAi(summaryPayload(completeAnswers()));
  yield* summarizeApplication(completeAnswers(), FOLLOWUP, ai.config);
  assert.ok(ai.calls.length > 0);
  assert.ok(ai.calls.every(call => !JSON.stringify(call).includes("raid leader's stream")));
}));

it("an accepted applicant reads that the addon is mandatory, with its link", () => {
  const trial = applicantDecisionText("accepted", "Welcome aboard.");
  const raider = applicantDecisionText("accepted", null, "raider");

  assert.equal(trial, `Your application was accepted for a trial.\n${ADDON_REQUIRED_TEXT}\nWelcome aboard.`);
  assert.equal(raider, `Your application was accepted. Your rank is Raider.\n${ADDON_REQUIRED_TEXT}`);
  assert.match(ADDON_REQUIRED_TEXT, /mandatory/);
  assert.ok(ADDON_REQUIRED_TEXT.includes("https://tigerteam.gg/addon"));
  assert.equal(applicantDecisionText("declined", null).includes("addon"), false, "a decline has no addon line");
});
