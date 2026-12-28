import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEnhancementScript } from "../src/apply-script.ts";
import {
  renderApplyReview,
  renderApplyScreen,
  renderApplySent,
} from "../src/apply.ts";
import type {
  ApplyFeedback,
  ApplyHiddenField,
  ApplyLink,
  ApplyReviewAction,
  ApplyReviewAnswer,
  ApplyScreenInput,
  ApplySentState,
} from "../src/apply-types.ts";

const chrome = {
  title: "Apply",
  name: "Tiger Team",
  back: "Back",
};

const sentSteps = [
  { title: "We read it.", body: "A person reads your answers." },
  { title: "We message you.", body: "We open a private Discord thread." },
  { title: "You talk it through.", body: "Questions and the decision happen there." },
] as const;

const hiddenFields: readonly ApplyHiddenField[] = [
  { name: "csrf", value: "csrf-token" },
  { name: "draft", value: "draft-id" },
];

const textField = {
  kind: "text" as const,
  name: "feedback",
  maxWords: 120,
  characterCap: 1000,
  placeholder: "Type your answer here",
  lineBreakHint: { text: "Shift + Enter makes a line break", key: "Shift + Enter" },
  rows: 4,
};

const textAction = {
  url: "/apply/answer",
  label: "Continue",
  submit: { name: "step", value: "next" },
};

const textNavigation = {
  label: "Application",
  previousLabel: "Previous question",
  nextLabel: "Next question",
  previousUrl: "/apply/previous",
};

const optionsField = {
  kind: "options" as const,
  name: "role",
  options: [
    { value: "tank", label: "Tank" },
    { value: "healer", label: "Healer" },
    { value: "ranged", label: "Ranged damage" },
  ],
};

const screenInput: ApplyScreenInput = {
  chrome,
  screen: 15,
  total: 15,
  progressLabel: "Question 15 of 15",
  question: "How would you respond to feedback?",
  help: "Explain what you would do and when you would raise a concern.",
  field: textField,
  answer: "I would listen, check the facts, and raise a concern at the right time.",
  action: textAction,
  hiddenFields,
  navigation: textNavigation,
  enterHint: { text: "Press Enter to continue", key: "Enter" },
};

const reviewAnswers: readonly ApplyReviewAnswer[] = [
  { question: "Which role do you want?", answer: "Healer" },
  { question: "What would you change?", answer: "I would explain the change and its result." },
];

const editLinks: readonly ApplyLink[] = [
  { url: "/apply/edit/role", label: "Edit role" },
  { url: "/apply/edit/change", label: "Edit answer" },
];

const reviewAction: ApplyReviewAction = {
  ...textAction,
  url: "/apply/discord",
  label: "Continue with Discord",
  chrome,
  question: "Is this the application you want us to read?",
  help: "Check your answers and change anything that does not reflect what you can offer.",
  progressLabel: "Review",
  consentLabel: "Tiger Team may contact me on Discord about this application.",
  lootPolicyAgreementLabel: "I have read and understand the Tiger Team loot system, and I agree to use it.",
  lootPolicyLinks: [
    { url: "/loot-system", label: "How the loot system works" },
    { url: "/loot-system/rules", label: "Read the full loot rules" },
  ],
  addonExplanation: "Every member uses the Tiger Team addon in raids.",
  addonAgreementLabel: "I will install the Tiger Team addon and use it in every raid.",
  navigation: {
    label: "Application review",
    previousLabel: "Previous question",
    nextLabel: "Continue to Discord",
    previousUrl: "/apply/previous",
  },
  hiddenFields,
  confirmed: false,
};

function openingTag(html: string, element: string, marker: string): string {
  for (const match of html.matchAll(new RegExp(`<${element}\\b[^>]*>`, "g"))) {
    const tag = match[0];

    if (marker === "" || tag.includes(marker)) return tag;
  }

  throw new Error(`Missing <${element}> with ${marker}`);
}

test("renderApplyScreen renders dynamic progress, text limits, stored answer, and POST controls", () => {
  const html = renderApplyScreen(screenInput);

  const bar = openingTag(html, "div", 'class="bar"');
  assert.match(bar, /role="progressbar"/);
  assert.match(bar, /aria-label="Question 15 of 15"/);
  assert.match(bar, /aria-valuemax="15"/);
  assert.match(bar, /aria-valuenow="15"/);
  const fill = openingTag(html, "div", "data-fill");
  assert.match(fill, /style="width: 100%"/);
  assert.match(html, /<div class="num" aria-hidden="true">Question 15 of 15<\/div>/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/);

  const form = openingTag(html, "form", 'id="apply-form"');
  assert.match(form, /method="post"/i);
  assert.match(form, /action="\/apply\/answer"/);
  const textarea = openingTag(html, "textarea", 'id="apply-answer"');
  assert.match(textarea, /name="feedback"/);
  assert.match(textarea, /rows="4"/);
  assert.match(textarea, /required(?:\s|=|>)/);
  assert.doesNotMatch(textarea, /maxlength=/);
  assert.ok(html.includes(`${screenInput.answer}</textarea>`));

  const lineBreak = openingTag(html, "p", 'id="apply-line-break"');
  assert.match(lineBreak, /data-enhancement/);
  assert.match(lineBreak, /hidden(?:\s|=|>)/);
  const enterHint = openingTag(html, "span", "data-enhancement");
  assert.match(enterHint, /hidden(?:\s|=|>)/);

  const csrf = openingTag(html, "input", 'name="csrf"');
  assert.match(csrf, /type="hidden"/);
  assert.match(csrf, /value="csrf-token"/);
  const draft = openingTag(html, "input", 'name="draft"');
  assert.match(draft, /type="hidden"/);
  assert.match(draft, /value="draft-id"/);
  const continueButton = openingTag(html, "button", "data-continue");
  assert.match(continueButton, /type="submit"/);
  assert.match(continueButton, /name="step"/);
  assert.match(continueButton, /value="next"/);
  assert.match(html, /Continue/);

  const previous = openingTag(html, "button", "data-prev");
  assert.match(previous, /form="apply-form"/);
  assert.match(previous, /formaction="\/apply\/previous"/);
  assert.match(previous, /formnovalidate(?:\s|=|>)/);
  const next = openingTag(html, "button", "data-next");
  assert.match(next, /form="apply-form"/);
  assert.match(next, /name="step"/);
  assert.match(next, /value="next"/);
  assert.match(next, /aria-disabled="true"/);
  assert.match(next, /disabled(?:\s|=|>)/);
});

test("renderApplyScreen renders native options and restores the selected value", () => {
  const input: ApplyScreenInput = {
    ...screenInput,
    screen: 1,
    total: 15,
    progressLabel: "Question 1 of 15",
    question: "Which role are you asking us to consider?",
    field: optionsField,
    answer: "healer",
    action: { url: "/apply/answer", label: "Continue" },
  };

  const html = renderApplyScreen(input);

  assert.match(html, /Question 1 of 15/);
  assert.doesNotMatch(html, /<textarea\b/);
  const selected = openingTag(html, "input", 'value="healer"');
  assert.match(selected, /type="radio"/);
  assert.match(selected, /name="role"/);
  assert.match(selected, /checked(?:\s|=|>)/);
  const next = openingTag(html, "button", "data-next");
  assert.match(next, /aria-disabled="false"/);
  assert.ok(html.includes('value="tank"'));
  assert.ok(html.includes('value="ranged"'));
  assert.match(html, /Tank/);
  assert.match(html, /Healer/);
  assert.match(html, /Ranged damage/);
});

test("renderApplyScreen renders a one-line number field with its range and stored answer", () => {
  const html = renderApplyScreen({
    ...screenInput,
    screen: 5,
    total: 17,
    progressLabel: "Question 5 of 17",
    question: "How old are you?",
    field: { kind: "line", name: "answer", inputType: "number", characterCap: 3, placeholder: "Your age", range: { min: 1, max: 99 } },
    answer: "34",
    action: { url: "/apply/q/5", label: "Continue" },
  });

  assert.doesNotMatch(html, /<textarea\b/);
  const input = openingTag(html, "input", 'id="apply-answer"');
  assert.match(input, /type="number"/);
  assert.match(input, /inputmode="numeric"/);
  assert.match(input, /min="1"/);
  assert.match(input, /max="99"/);
  assert.match(input, /value="34"/);
  assert.match(input, /class="line"/);
});

test("the first screen has one page heading and a nested question heading", () => {
  const html = renderApplyScreen({
    ...screenInput,
    screen: 1,
    total: 15,
    progressLabel: "Question 1 of 15",
    question: "Which role are you asking us to consider?",
    field: optionsField,
    answer: "",
    intro: {
      title: "Apply to Tiger Team",
      body: "Tell us what you can offer.",
      links: [{ url: "/roles", label: "Open roles" }],
    },
  });

  assert.equal([...html.matchAll(/<h1\b/gu)].length, 1);
  assert.match(html, /<h1 class="q big" id="t-apply">Apply to <span class="guild">Tiger Team<\/span><\/h1>/u);
  assert.match(html, /<h2 class="q" id="q1">Which role are you asking us to consider\?<\/h2>/u);
});

test("renderApplyScreen associates an error and places it after the field", () => {
  const feedback: ApplyFeedback = {
    kind: "error",
    message: "Please explain this answer in full sentences.",
  };

  const html = renderApplyScreen({ ...screenInput, feedback });

  const textarea = openingTag(html, "textarea", 'id="apply-answer"');
  assert.match(textarea, /aria-describedby="[^"]*apply-error[^"]*"/);
  assert.match(html, /Please explain this answer in full sentences\./);
  assert.doesNotMatch(html, /id="apply-stop"[^>]*>[^<]/);
  const field = html.indexOf('class="field"');
  const errorAt = html.indexOf('id="apply-error"');
  const actions = html.indexOf('class="actions"');
  assert.ok(field >= 0 && errorAt > field && actions > errorAt);
});

test("renderApplyScreen renders a stop with only its explicit action and disables terminal navigation", () => {
  const stopAction = {
    url: "/apply/change-to-reserve",
    label: "Change to Reserve",
    submit: { name: "choice", value: "reserve" },
  };

  const feedback: ApplyFeedback = {
    kind: "stop",
    message: "This posting needs both raid nights.",
    action: stopAction,
  };

  const html = renderApplyScreen({
    ...screenInput,
    feedback,
    action: { url: "/apply/answer", label: "Continue", submit: { name: "step", value: "next" } },
  });

  const form = openingTag(html, "form", 'id="apply-form"');
  assert.doesNotMatch(form, /data-continue/);
  const stop = openingTag(html, "div", 'id="apply-stop"');
  assert.match(stop, /class="stop"/);
  assert.match(html, /This posting needs both raid nights\./);
  const explicitAction = openingTag(html, "button", 'formaction="/apply/change-to-reserve"');
  assert.match(explicitAction, /formnovalidate(?:\s|=|>)/);
  assert.match(explicitAction, /name="choice"/);
  assert.match(explicitAction, /value="reserve"/);
  assert.match(html, /Change to Reserve/);
  const next = openingTag(html, "button", "data-next");
  assert.match(next, /aria-disabled="true"/);
  assert.match(next, /disabled(?:\s|=|>)/);
  const field = html.indexOf('class="field"');
  const stopAt = html.indexOf('id="apply-stop"');
  assert.ok(field >= 0 && stopAt > field);
  assert.doesNotMatch(html, /class="actions"/);
});

test("renderApplyScreen escapes caller copy and rejects unsafe action URLs", () => {
  const hostile = `<svg onload="pwn()">&"`;
  const hostileHtml = "&lt;svg onload=&quot;pwn()&quot;&gt;&amp;&quot;";

  const input: ApplyScreenInput = {
    ...screenInput,
    chrome: { title: hostile, name: hostile, back: hostile },
    progressLabel: hostile,
    question: hostile,
    help: hostile,
    field: {
      ...textField,
      placeholder: hostile,
      lineBreakHint: { text: hostile, key: hostile },
    },
    answer: hostile,
    action: {
      url: "/apply/answer?next=1&mode=quick",
      label: hostile,
      submit: { name: "intent", value: hostile },
    },
    hiddenFields: [{ name: "csrf", value: hostile }],
    navigation: {
      ...textNavigation,
      label: hostile,
      previousLabel: hostile,
      nextLabel: hostile,
      previousUrl: "/apply/previous?next=1&mode=quick",
    },
    enterHint: { text: hostile, key: hostile },
  };

  const html = renderApplyScreen(input);

  assert.ok(html.includes(hostileHtml));
  assert.doesNotMatch(html, /<svg onload=/);
  assert.ok(html.includes(`${hostileHtml}</textarea>`));
  const form = openingTag(html, "form", 'id="apply-form"');
  assert.match(form, /action="\/apply\/answer\?next=1&amp;mode=quick"/);
  const textarea = openingTag(html, "textarea", 'id="apply-answer"');
  assert.ok(textarea.includes(`placeholder="${hostileHtml}"`));
  const csrf = openingTag(html, "input", 'name="csrf"');
  assert.ok(csrf.includes(`value="${hostileHtml}"`));
  const previous = openingTag(html, "button", "data-prev");
  assert.match(previous, /formaction="\/apply\/previous\?next=1&amp;mode=quick"/);

  const unsafeUrls = [
    "javascript:alert(1)",
    "data:text/html,<svg>",
    "//evil.example/apply",
    "/apply\\evil",
    "/apply/answer\nX-Header: injected",
  ];

  for (const url of unsafeUrls) {
    assert.throws(
      () => renderApplyScreen({ ...input, action: { ...input.action, url } }),
      /unsafe|url|scheme/i,
      url,
    );
  }
});

test("renderApplyReview renders answers and three required confirmations", () => {
  const html = renderApplyReview(reviewAnswers, editLinks, "I confirm these answers", reviewAction);

  const form = openingTag(html, "form", 'id="apply-form"');
  assert.match(form, /method="post"/i);
  assert.match(form, /action="\/apply\/discord"/);
  assert.match(html, /Is this the application you want us to read\?/);
  assert.match(html, /Which role do you want\?/);
  assert.match(html, /Healer/);
  assert.match(html, /What would you change\?/);
  assert.match(html, /I would explain the change and its result\./);
  const firstEdit = openingTag(html, "a", 'href="/apply/edit/role"');
  const secondEdit = openingTag(html, "a", 'href="/apply/edit/change"');
  assert.ok(html.includes(`${firstEdit}Edit role</a>`));
  assert.ok(html.includes(`${secondEdit}Edit answer</a>`));

  const checkbox = openingTag(html, "input", 'name="confirm"');
  assert.match(checkbox, /type="checkbox"/);
  assert.match(checkbox, /value="yes"/);
  assert.match(checkbox, /required(?:\s|=|>)/);
  assert.doesNotMatch(checkbox, /checked/);
  assert.match(html, /I confirm these answers/);
  const lootPolicy = openingTag(html, "input", 'name="loot_policy"');
  assert.match(lootPolicy, /type="checkbox"/);
  assert.match(lootPolicy, /value="yes"/);
  assert.match(lootPolicy, /required(?:\s|=|>)/);
  assert.doesNotMatch(lootPolicy, /checked/);
  assert.match(html, /I have read and understand the Tiger Team loot system, and I agree to use it\./);

  for (const [url, label] of [["/loot-system", "How the loot system works"], ["/loot-system/rules", "Read the full loot rules"]]) {
    const lootPolicyLink = openingTag(html, "a", `href="${url}"`);
    assert.match(lootPolicyLink, /target="_blank"/);
    assert.match(lootPolicyLink, /rel="noopener noreferrer"/);
    assert.ok(html.includes(`${lootPolicyLink}${label}</a>`));
  }

  const addon = openingTag(html, "input", 'name="addon"');
  assert.match(addon, /type="checkbox"/);
  assert.match(addon, /value="yes"/);
  assert.match(addon, /required(?:\s|=|>)/);
  assert.doesNotMatch(addon, /checked/);
  assert.match(html, /Every member uses the (?:<span class="guild">)?Tiger Team(?:<\/span>)? addon in raids\./);
  assert.match(html, /I will install the Tiger Team addon and use it in every raid\./);

  const consent = openingTag(html, "input", 'name="consent"');
  assert.match(consent, /type="checkbox"/);
  assert.match(consent, /value="yes"/);
  assert.match(consent, /required(?:\s|=|>)/);
  assert.doesNotMatch(consent, /checked/);
  assert.match(html, /Tiger Team may contact me on Discord about this application\./);
  const continueButton = openingTag(html, "button", 'class="ok"');
  assert.match(continueButton, /type="submit"/);
  assert.match(continueButton, /name="step"/);
  assert.match(continueButton, /value="next"/);
  const csrf = openingTag(html, "input", 'name="csrf"');
  assert.match(csrf, /type="hidden"/);
});

test("renderApplyReview renders expiry warning and a distinct POST Save action without validation", () => {
  const action: ApplyReviewAction = {
    ...reviewAction,
    confirmed: true,
    expiry: {
      warning: "Your draft will expire soon.",
      save: {
        url: "/apply/save",
        label: "Save my answers",
      },
    },
  };

  const html = renderApplyReview(reviewAnswers, editLinks, "I confirm these answers", action);

  const checkbox = openingTag(html, "input", 'name="confirm"');
  assert.match(checkbox, /checked(?:\s|=|>)/);
  assert.match(html, /Your draft will expire soon\./);
  assert.match(html, /class="warn"/);
  const save = openingTag(html, "button", 'name="save"');
  assert.match(save, /type="submit"/);
  assert.match(save, /formaction="\/apply\/save"/);
  assert.match(save, /formnovalidate(?:\s|=|>)/);
  assert.match(save, /class="link"/);
  const form = openingTag(html, "form", 'id="apply-form"');
  assert.match(form, /action="\/apply\/discord"/);
});

test("renderApplyReview associates and places a review error below the confirmation field", () => {
  const action: ApplyReviewAction = {
    ...reviewAction,
    error: "Please confirm these answers before you continue.",
  };

  const html = renderApplyReview(reviewAnswers, editLinks, "I confirm these answers", action);

  const checkbox = openingTag(html, "input", 'name="confirm"');
  assert.match(checkbox, /aria-describedby="[^"]*apply-error[^"]*"/);
  const error = openingTag(html, "p", 'id="apply-error"');
  assert.match(error, /class="err"/);
  assert.match(html, /Please confirm these answers before you continue\./);
  const field = html.indexOf('class="field"');
  const errorAt = html.indexOf('id="apply-error"');
  const actions = html.indexOf('class="actions"');
  assert.ok(field >= 0 && errorAt > field && actions > errorAt);
});

test("renderApplyReview escapes caller text and attributes", () => {
  const hostile = `<img src="x" onerror="pwn()">&"`;
  const hostileHtml = "&lt;img src=&quot;x&quot; onerror=&quot;pwn()&quot;&gt;&amp;&quot;";

  const html = renderApplyReview(
    [{ question: hostile, answer: hostile }],
    [{ url: "/apply/edit?step=1&mode=quick", label: hostile }],
    hostile,
    {
      ...reviewAction,
      question: hostile,
      help: hostile,
      label: hostile,
      error: hostile,
    },
  );

  assert.ok(html.includes(hostileHtml));
  assert.doesNotMatch(html, /<img src=/);
  const edit = openingTag(html, "a", 'href="/apply/edit?step=1&amp;mode=quick"');
  assert.ok(html.slice(html.indexOf(edit)).includes(`${hostileHtml}</a>`));
});

test("renderApplyReview and renderApplySent reject unsafe link and action schemes", () => {
  const unsafeUrls = [
    "javascript:alert(1)",
    "data:text/html,<svg>",
    "//evil.example/apply",
    "/apply\\evil",
    "/apply/edit\r\nX-Header: injected",
  ];

  for (const url of unsafeUrls) {
    assert.throws(
      () => renderApplyReview(
        reviewAnswers,
        [{ url, label: "Edit role" }, { url: "/apply/edit/change", label: "Edit answer" }],
        "I confirm",
        reviewAction,
      ),
      /unsafe|url|scheme/i,
      `review edit ${url}`,
    );
    assert.throws(
      () => renderApplyReview(reviewAnswers, editLinks, "I confirm", { ...reviewAction, url }),
      /unsafe|url|scheme/i,
      `review action ${url}`,
    );
    assert.throws(
      () => renderApplyReview(reviewAnswers, editLinks, "I confirm", {
        ...reviewAction,
        lootPolicyLinks: [{ url, label: "Read the full loot rules" }],
      }),
      /unsafe|url|scheme/i,
      `loot policy link ${url}`,
    );

    const thread: ApplySentState = {
      kind: "thread",
      chrome,
      body: "Your application is saved.",
      status: "Thread ready.",
      steps: sentSteps,
      link: { url, label: "Open thread" },
    };

    assert.throws(() => renderApplySent(thread), /unsafe|url|scheme/i, `sent ${url}`);
  }
});

test("renderApplySent uses the complete stage shell and state-specific actions", () => {
  const pending: ApplySentState = {
    kind: "pending",
    chrome,
    body: "Your application is saved.",
    status: "Received.",
    steps: sentSteps,
    message: "We are setting up your private thread.",
  };

  const pendingHtml = renderApplySent(pending);
  const progress = openingTag(pendingHtml, "div", 'role="progressbar"');
  assert.match(progress, /aria-valuenow="1"/);
  assert.match(progress, /aria-valuemax="1"/);
  assert.match(pendingHtml, /<ol class="steps" role="list">/);
  assert.equal((pendingHtml.match(/<li>/g) ?? []).length, 3);

  for (const step of sentSteps) {
    assert.ok(pendingHtml.includes(step.title));
    assert.ok(pendingHtml.includes(step.body));
  }

  assert.match(pendingHtml, /<p class="dim">We are setting up your private thread\.<\/p>/);
  assert.match(pendingHtml, /<div class="actions"><span class="hint">Received\.<\/span><\/div>/);
  assert.doesNotMatch(pendingHtml, /class="ok"/);
  assert.doesNotMatch(pendingHtml, /class="stage-nav"/);

  const thread: ApplySentState = {
    kind: "thread",
    chrome,
    body: "Your application is saved.",
    status: "Thread ready.",
    steps: sentSteps,
    link: { url: "/discord/channels/thread-123", label: "Open your private thread" },
  };

  const threadHtml = renderApplySent(thread);
  const threadLink = openingTag(threadHtml, "a", 'class="ok" href="/discord/channels/thread-123"');
  assert.match(threadLink, /class="ok"/);
  assert.match(threadHtml.slice(threadHtml.indexOf(threadLink)), /Open your private thread<\/a>/);
  assert.match(threadHtml, /<div class="actions"><a class="ok" href="\/discord\/channels\/thread-123">Open your private thread<\/a><span class="hint">Thread ready\.<\/span><\/div>/);

  const join: ApplySentState = {
    kind: "join",
    chrome,
    body: "Your application is saved.",
    status: "Waiting for server membership.",
    steps: sentSteps,
    message: "Join the server so we can open your private thread.",
    link: { url: "https://discord.com/invite/tiger-team", label: "Join the server" },
  };

  const joinHtml = renderApplySent(join);
  assert.match(joinHtml, /<p class="dim">Join the server so we can open your private thread\.<\/p>/);
  assert.match(joinHtml, /<a class="ok" href="https:\/\/discord.com\/invite\/tiger-team">Join the server<\/a>/);
  assert.match(joinHtml, /<span class="hint">Waiting for server membership\.<\/span>/);
});

test("renderApplySent escapes receipt copy and link labels", () => {
  const hostile = `<img src=x onerror="alert(1)"> & '`;

  const html = renderApplySent({
    kind: "thread",
    chrome: { title: hostile, name: "Tiger Team", back: "Back" },
    body: hostile,
    status: hostile,
    steps: [
      { title: hostile, body: hostile },
      { title: hostile, body: hostile },
      { title: hostile, body: hostile },
    ],
    link: { url: "/discord/thread", label: hostile },
  });

  const escaped = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;";
  assert.ok(html.includes(escaped));
  assert.doesNotMatch(html, /<img src=/);
});

test("the page script carries no comments", () => {
  assert.doesNotMatch(applyEnhancementScript, /\/\*|(?:^|[\s;{}])\/\/\s/mu);
});
