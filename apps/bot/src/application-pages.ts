import * as Match from "effect/Match";
import { renderPage } from "@tiger/ui";
import { escapeHtml } from "@tiger/ui/escape-html";
import { renderApplyReview, renderApplyScreen, renderApplySent } from "@tiger/ui/apply";
import type { ApplyFeedback, ApplyNavigation, ApplyOptionsField, ApplyRecovery, ApplyReviewAction, ApplyScreenInput } from "@tiger/ui/apply-types";
import { AGE_RANGE, answerLabel, applicantDecisionText, applicationCopy, OTHER_CHOICE, questionNumber, questions, questionTitle, type Question } from "@tiger/core/application";
import type { ApplicationDraft, ApplicationRecord } from "./stores/application-store.ts";

type MutableInput<T> = { -readonly [Key in keyof T]: T[Key] };

const chrome = { title: applicationCopy.title, name: "Tiger Team", back: applicationCopy.back };

const newlineHint = { key: "Shift + Enter", text: applicationCopy["hint.newline"].replace("Shift + Enter", "").trim() };

const enterHint = { key: "Enter", text: applicationCopy["hint.enter"].replace("Enter", "").trim() };

const lootPolicyLinks = [
  { url: "/loot-system", label: applicationCopy["review.lootLink"] },
  { url: "/loot-system/rules", label: applicationCopy["review.lootRulesLink"] },
] as const;

function navigation(previousUrl?: string): ApplyNavigation {
  const input: MutableInput<ApplyNavigation> = {
    label: "Question navigation",
    previousLabel: "Previous question",
    nextLabel: "Next question",
  };

  if (previousUrl) input.previousUrl = previousUrl;

  return input;
}

function formFields(draft: ApplicationDraft, csrf: string) {
  return [{ name: "_csrf", value: csrf }, { name: "_revision", value: String(draft.revision) }];
}

export function cookieRequiredPage(): string {
  return renderPage({
    id: "apply-cookies",
    title: "Cookies needed",
    name: chrome.name,
    back: chrome.back,
    bodyHtml: `<p>${escapeHtml(applicationCopy["error.cookies"])}</p><p><a class="apply" href="/apply">Start again</a></p>`,
  });
}

export interface QuestionPageFeedback {
  readonly error?: string | undefined;
  readonly notice?: string | undefined;
  readonly answer?: string | undefined;
  readonly stopAge?: boolean;
  readonly recoveryKey?: string | undefined;
  readonly recoveryEnabled?: boolean;
  readonly remainingMs?: number | undefined;
}

function questionField(question: Question): ApplyScreenInput["field"] {
  return Match.value(question).pipe(
    Match.withReturnType<ApplyScreenInput["field"]>(),
    Match.when({ kind: "text" }, current => ({
      kind: "text",
      name: "answer",
      maxWords: current.maxWords,
      characterCap: current.maxChars,
      placeholder: "Type your answer here",
      lineBreakHint: newlineHint,
    })),
    Match.when({ kind: "number" }, current => ({ kind: "line", name: "answer", inputType: "number", characterCap: current.maxChars, placeholder: "Your age", range: AGE_RANGE })),
    Match.when({ kind: "line" }, current => ({ kind: "line", name: "answer", inputType: "text", characterCap: current.maxChars, placeholder: "Type your answer here" })),
    Match.when({ kind: "name" }, current => ({ kind: "line", name: "answer", inputType: "text", characterCap: current.maxChars, placeholder: "First Last" })),
    Match.orElse(current => {
      const field: MutableInput<ApplyOptionsField> = { kind: "options", name: "answer", options: current.choices, compact: current.key === "position" || current.key === "class" };

      if (current.other === true) field.other = { value: OTHER_CHOICE, name: "answer_other", label: applicationCopy["source.other"], characterCap: current.maxChars };

      return field;
    }),
  );
}

export function questionPage(draft: ApplicationDraft, question: Question, csrf: string, state: QuestionPageFeedback = {}): string {
  let feedback: ApplyFeedback | undefined;

  if (state.stopAge) {
    feedback = { kind: "stop", message: applicationCopy["stop.age"] };
  } else if (question.key === "schedule" && draft.answers.schedule && draft.answers.schedule !== "both" && draft.answers.position !== "reserve") {
    feedback = {
      kind: "error",
      message: state.error ?? applicationCopy["stop.schedule"],
      action: { url: `/apply/q/${questionNumber("schedule")}`, label: applicationCopy["reserve.change"], submit: { name: "action", value: "reserve" } },
    };
  } else if (state.error) {
    feedback = { kind: "error", message: state.error };
  } else if (state.notice) {
    feedback = { kind: "notice", message: state.notice };
  }

  let recovery: ApplyRecovery | undefined;

  if (state.recoveryKey) {
    const value: MutableInput<ApplyRecovery> = {
      key: state.recoveryKey,
      revision: String(draft.revision),
      answers: draft.answers,
    };

    if (state.recoveryEnabled !== undefined) value.enabled = state.recoveryEnabled;
    recovery = value;
  }

  const expiry = state.remainingMs === undefined
    ? undefined
    : {
        warning: applicationCopy["review.expiry"],
        delayMs: Math.max(0, state.remainingMs - 900_000),
        save: { url: `/apply/q/${question.number}?save=1`, label: applicationCopy["review.save"] },
      };

  const input: MutableInput<ApplyScreenInput> = {
    chrome,
    screen: question.number,
    total: questions.length,
    progressLabel: applicationCopy.progress.replace("{current}", String(question.number)).replace("{total}", String(questions.length)),
    question: questionTitle(question, draft.followup),
    questionKey: question.key,
    help: question.help,
    field: questionField(question),
    answer: state.answer ?? draft.answers[question.key] ?? "",
    action: { url: `/apply/q/${question.number}`, label: applicationCopy.continue, submit: { name: "action", value: "continue" } },
    hiddenFields: formFields(draft, csrf),
    navigation: navigation(question.number > 1 && !state.stopAge ? `/apply/q/${question.number}?back=1` : undefined),
    enterHint,
    enhancement: {
      recoveryLabel: applicationCopy["recovery.action"],
    },
  };

  if (expiry !== undefined) input.expiry = expiry;

  if (recovery !== undefined) input.recovery = recovery;

  if (feedback) input.feedback = feedback;

  if (question.number === 1) {
    input.intro = {
      title: applicationCopy.title,
      body: applicationCopy.intro,
      links: [
        { url: "/team", label: "The team" },
        { url: "/raiding", label: "How we raid" },
        ...lootPolicyLinks,
      ],
    };
  }

  return renderApplyScreen(input);
}

export function reviewPage(
  draft: ApplicationDraft,
  csrf: string,
  remainingMs: number,
  error?: string,
  notice?: string,
  recoveryKey?: string,
): string {
  const answers = questions.map((question) => {
    const answer = draft.answers[question.key] ?? "";

    return { question: questionTitle(question, draft.followup), answer: answerLabel(question, answer) };
  });

  const links = questions.map((question) => ({ url: `/apply/q/${question.number}`, label: applicationCopy["review.edit"].replace("{number}", String(question.number)) }));

  const recovery: ApplyRecovery | undefined = recoveryKey
    ? { key: recoveryKey, revision: String(draft.revision), answers: draft.answers }
    : undefined;

  const action: MutableInput<ApplyReviewAction> = {
    chrome,
    url: "/apply/review",
    label: applicationCopy["discord.continue"],
    submit: { name: "action", value: "continue" },
    question: applicationCopy["review.question"],
    help: `${applicationCopy["review.help"]} Check that your answer to question ${questionNumber("capability")} describes the position you selected. ${applicationCopy["review.return"]}`,
    progressLabel: "Review application",
    consentLabel: applicationCopy["review.consent"],
    lootPolicyAgreementLabel: applicationCopy["review.lootAgreement"],
    lootPolicyLinks,
    addonExplanation: applicationCopy["review.addonExplanation"],
    addonAgreementLabel: applicationCopy["review.addonAgreement"],
    navigation: navigation("/apply/review?back=1"),
    hiddenFields: formFields(draft, csrf),
    expiry: {
      warning: applicationCopy["review.expiry"],
      delayMs: Math.max(0, remainingMs - 900_000),
      save: { url: "/apply/review?save=1", label: applicationCopy["review.save"] },
    },
  };

  if (error) action.error = error;

  if (recovery !== undefined) action.recovery = recovery;

  if (notice !== undefined) action.notice = notice;

  return renderApplyReview(answers, links, applicationCopy["review.confirm"], action);
}

function withAccount(text: string, application: Pick<ApplicationRecord, "discord_username">): string {
  return text.replace("{account}", `"${application.discord_username}"`);
}

export function receiptPage(
  application: ApplicationRecord,
  guildId: string,
  inviteUrl: string | undefined,
  duplicate: boolean,
  statusUrl?: string,
  later = false,
): string {
  const base = {
    chrome: { ...chrome, title: later ? applicationCopy["status.title"] : applicationCopy["sent.title"] },
    body: duplicate ? applicationCopy.duplicate : later ? applicationCopy["status.body"] : applicationCopy["sent.body"],
    status: applicationCopy["sent.status"],
    steps: [
      { title: applicationCopy["sent.step.1.title"], body: applicationCopy["sent.step.1.body"] },
      { title: applicationCopy["sent.step.2.title"], body: applicationCopy["sent.step.2.body"] },
      { title: applicationCopy["sent.step.3.title"], body: applicationCopy["sent.step.3.body"] },
    ] as const,
  };

  const copy = statusUrl === undefined ? base : { ...base, statusLink: { text: applicationCopy["status.save"], url: statusUrl } };

  if (application.status === "unclaimed") {
    return renderApplySent({ ...copy, kind: "outcome", message: withAccount(applicationCopy["status.lapsed"], application), link: { url: "/apply", label: applicationCopy["status.apply"] } });
  }

  if (application.status === "declined" && !application.thread_id) {
    return renderApplySent({ ...copy, kind: "outcome", message: applicantDecisionText("declined", application.decision_message) });
  }

  if (application.status === "accepted" && !application.thread_id && !application.joined_at) {
    const message = `${applicantDecisionText("accepted", application.decision_message, application.acceptance?.rank)}\n\n${withAccount(applicationCopy["status.accepted.join"], application)}`;

    return inviteUrl
      ? renderApplySent({ ...copy, kind: "outcome", message, link: { url: inviteUrl, label: applicationCopy["sent.invite"] } })
      : renderApplySent({ ...copy, kind: "outcome", message });
  }

  if (application.thread_id) {
    return renderApplySent({ ...copy, kind: "thread", link: { url: `https://discord.com/channels/${guildId}/${application.thread_id}`, label: applicationCopy["sent.thread"] } });
  }

  if (!application.joined_at && inviteUrl) {
    return renderApplySent({ ...copy, kind: "join", message: withAccount(applicationCopy["sent.join"], application), link: { url: inviteUrl, label: applicationCopy["sent.invite"] } });
  }

  return renderApplySent({ ...copy, kind: "pending", message: applicationCopy["sent.pending"] });
}

export function statusCanChange(application: ApplicationRecord): boolean {
  return application.thread_id === null && (application.status === "open" || application.status === "awaiting_join");
}
