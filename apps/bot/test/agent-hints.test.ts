import assert from "node:assert/strict";
import { test } from "node:test";
import { BOT_ID, fixtureId } from "../corpus/world.ts";
import { ACK_HINT } from "../src/agent-request.ts";
import { ACK_SCORE, ackCandidate, ackOf, dedupeParagraphs, dropUnkeptPromises, enabledHints, type HintAi, type UtilityInput } from "../src/agent-hints.ts";
import { runPure } from "./run-effect.ts";
import { Stack } from "./agent-live/stack.ts";
import type { BotRunRequest, BotRunState, PiBotService } from "@tiger/core/pi-bot";

const MEMBER = fixtureId("member.m07");

const GATEWAY = "default";

function vector(text: string): number[] {
  const slots = Array.from({ length: 256 }, () => 0);

  for (const word of text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []) {
    let hash = 0;

    for (const char of word) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 256;
    slots[hash] = (slots[hash] ?? 0) + 1;
  }

  return slots;
}

interface FakeAi extends HintAi {
  readonly calls: { readonly model: string; readonly input: UtilityInput }[];
}

function fakeAi(options: { readonly sentiment?: "POSITIVE" | "NEGATIVE"; readonly guard?: string; readonly fail?: boolean; readonly sentimentFails?: boolean } = {}): FakeAi {
  const calls: { model: string; input: UtilityInput }[] = [];

  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });

      if (options.fail === true) throw new Error("model down");

      if (model.includes("bge")) return { data: [input.text ?? []].flat().map(vector) };

      if (model.includes("distilbert") && options.sentimentFails === true) throw new Error("sentiment model down");

      if (model.includes("distilbert")) return [{ label: options.sentiment ?? "POSITIVE", score: 0.99 }, { label: options.sentiment === "NEGATIVE" ? "POSITIVE" : "NEGATIVE", score: 0.01 }];

      return { response: options.guard ?? "safe" };
    },
  };
}

test("the hints setting is `ack` or `off`, and an unset setting runs the default", () => {
  assert.deepEqual([...enabledHints("ack")], ["ack"]);
  assert.deepEqual([...enabledHints("off")], []);
  assert.deepEqual([...enabledHints("guard, nonsense")], []);
  assert.deepEqual([...enabledHints(undefined)], ["ack"], "the ack hint is the only one that raised the pass rate");
});

test("similar raid paragraphs keep different days and times", () => {
  const text = "Wednesday: the raid starts at 8 pm and ends at 10 pm.\n\nSunday: the raid starts at 8 pm and ends at 10 pm.";

  const code = "  ```lua\n\nlocal x = a + b\n\nlocal x = a + b\n\n```";

  assert.equal(dedupeParagraphs(code).text, code);
  assert.equal(dedupeParagraphs(text).text, text);
  assert.equal(dedupeParagraphs(text.replace("Sunday", "Wednesday").replace("8 pm", "7 pm")).removed, 0);
});

test("signup instructions do not promise a bot reaction", () => {
  const text = "React to the signup card and you will be added to the raid thread.";

  assert.equal(dropUnkeptPromises(text, { react: false, gif: false }).text, text);
});

test("paragraphs that differ only in letter case and final punctuation repeat", () => {
  const first = "We raid on Wednesday and Sunday at 8 pm Central.";

  assert.deepEqual(dedupeParagraphs(`${first}\n\n${first.toLowerCase().replace(".", "!")}`), { text: first, removed: 1 });
});

test("a changed word, a link or inline code keeps both paragraphs", () => {
  for (const [first, second] of [
    ["The tank is pulling adds in the left room.", "The tank is busy pulling adds in the left room."],
    ["See the updated guide at https://example.test/A", "See the updated guide at https://example.test/a"],
    ["Use the exact command `/run Foo()` here.", "Use the exact command `/run foo()` here."],
  ]) {
    const text = `${first}\n\n${second}`;

    assert.deepEqual(dedupeParagraphs(text), { text, removed: 0 });
  }
});

test("a paragraph with an extra word stays in the reply", () => {
  const first = "Chaotic neutral, Rowan's ruling is final. Alder can appeal, but the judge is standing in poison asking for mana.";
  const second = "Chaotic neutral, Rowan's ruling is final. Alder can appeal, but the judge is busy standing in poison asking for mana.";
  const result = dedupeParagraphs(`${first}\n\n${second}`);

  assert.equal(result.removed, 0);
  assert.equal(result.text, `${first}\n\n${second}`);
  assert.equal(dedupeParagraphs(`${first}\n\n${first.replace("final.", "final, sorry.")}`).removed, 0);
  assert.deepEqual(dedupeParagraphs("One thing about the raid.\n\nAnother thing about loot rules, entirely."), { text: "One thing about the raid.\n\nAnother thing about loot rules, entirely.", removed: 0 }, "different paragraphs stay");
  assert.equal(dedupeParagraphs("Hi there.\n\nHi there.").removed, 0, "a short line is not a repeat");
});

test("a sentence that announces an action the bot did not take is removed (the production reply \"Reaction's on the way\")", () => {
  const text = "Vibe check: passed, with a warning. Reaction's on the way. The vibe is healthy, if a bit chaotic.";

  assert.deepEqual(dropUnkeptPromises(text, { react: false, gif: false }), { text: "Vibe check: passed, with a warning. The vibe is healthy, if a bit chaotic.", removed: 1 });
  assert.equal(dropUnkeptPromises(text, { react: true, gif: false }).removed, 0, "a queued reaction keeps its line");
  assert.equal(dropUnkeptPromises("The GIF is coming right up. Sit tight.", { react: false, gif: false }).text, "Sit tight.");
  assert.equal(dropUnkeptPromises("I'll remind you before the raid. See you there.", { react: false, gif: false }).text, "See you there.");
  assert.equal(dropUnkeptPromises("Nobody reacts to that. Fair.", { react: false, gif: false }).removed, 0, "an ordinary sentence stays");
});

test("only a few plain words can be an ack", () => {
  for (const text of ["Checks out", "lol", "vibe check for sure", "thanks!"]) assert.ok(ackCandidate(text), text);

  for (const text of ["what time is raid?", "https://example.com", "this is a longer message with many more words", "", "raid at 8", "see <@700000000000000001>"]) assert.ok(!ackCandidate(text), text);
});

test("an ack is confident when it is close to an ack and far from a request, and never when it reads negative", async () => {
  const sure = await runPure(ackOf(fakeAi(), GATEWAY, "checks out"));
  assert.ok(sure !== null && sure.confident && sure.score >= ACK_SCORE, JSON.stringify(sure));
  assert.equal(sure.emoji, "✅");

  const request = await runPure(ackOf(fakeAi(), GATEWAY, "what time is raid"));
  assert.ok(request !== null && !request.confident, "a request is not an ack");

  const rude = await runPure(ackOf(fakeAi({ sentiment: "NEGATIVE" }), GATEWAY, "good bot"));
  assert.ok(rude !== null && !rude.confident, "a negative message is not an ack");
  assert.equal(await runPure(ackOf(fakeAi({ fail: true }), GATEWAY, "lol")), null, "a failed model gives no ack");

  const unread = await runPure(ackOf(fakeAi({ sentimentFails: true }), GATEWAY, "checks out"));
  assert.ok(unread !== null && !unread.confident, "a message that the sentiment model could not read gives no hint");
});

function pi(texts: { readonly draft: string; readonly onPoll?: () => void }) {
  const started: BotRunRequest[] = [];

  const service: PiBotService = {
    async startBot(input) { started.push(input);

 return { status: "accepted" }; },
    async pollBot(): Promise<BotRunState> { texts.onPoll?.();

 return { status: "done", text: texts.draft }; },
    async completeBotTool() { return { status: "accepted" }; },
    async abortBot() { return true; },
  };

  return { service, started };
}

function setup(texts: { readonly draft: string; readonly onPoll?: () => void }, ai: FakeAi, hints?: string) {
  const run = pi(texts);
  const stack = new Stack({ service: run.service, gateway: { stats: new Map() } }, 3);
  Object.assign(stack.env, { AI: { ...stack.env.AI, run: ai.run.bind(ai) } });

  if (hints !== undefined) Object.assign(stack.env, { BOT_AGENT_HINTS: hints });

  return { stack, started: run.started, ai };
}

const hintRows = (stack: Stack, id: string) => stack.database.prepare("SELECT kind, verdict, action FROM agent_hints WHERE request_id = ? AND kind != 'route' ORDER BY kind").all(id).map(row => ({ ...row }));

test("a plain ack still runs Sonnet: the prompt carries a hint, Sonnet's text is delivered, and the answer slot is taken", async t => {
  const { stack, started } = setup({ draft: "Checks out indeed." }, fakeAi(), "ack");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "Checks out");

  assert.equal(started.length, 1, "the model runs");
  assert.ok(JSON.stringify(started[0]).includes(JSON.stringify(ACK_HINT).slice(1, -1)), "the prompt has the hint");
  assert.equal(reply.text, "Checks out indeed.");
  assert.equal(Number(stack.database.prepare("SELECT COUNT(*) AS n FROM ai_reservations").get()?.["n"]), 1, "the answer slot");
  assert.deepEqual(hintRows(stack, reply.messageId), [{ kind: "ack", verdict: "ack", action: "hint" }]);
});

test("Sonnet may answer an ack with only a reaction: the member gets the reaction and no message", async t => {
  const { stack } = setup({ draft: "", onPoll: () => stack.database.prepare("INSERT OR IGNORE INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at) SELECT 'k-' || message_id, message_id, 'c1', 'react', channel_id, requester_id, message_id, '{\"emoji\":\"✅\"}', created_at FROM bot_requests").run() }, fakeAi(), "ack");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "Checks out");
  const message = stack.sim.messages.find(item => item.id === reply.messageId);

  assert.deepEqual(message?.reactions, ["✅"]);
  assert.equal(stack.sim.messages.filter(item => item.author === BOT_ID).length, 0, "no text");
  assert.equal(stack.database.prepare("SELECT conversation_text FROM bot_requests WHERE message_id = ?").get(reply.messageId)?.["conversation_text"], "(reacted with ✅)");
});

test("a failed sentiment model gives no hint, and the model still runs the normal path", async t => {
  const { stack, started } = setup({ draft: "Plain answer here, fine." }, fakeAi({ sentimentFails: true }), "ack");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "Checks out");

  assert.equal(started.length, 1);
  assert.ok(!JSON.stringify(started[0]).includes("Hint from a small classifier"), "no hint");
  assert.equal(reply.text, "Plain answer here, fine.");
});

test("the words of the other members in the prompt are private words of the run, so a web search cannot carry them out", async t => {
  const { stack } = setup({ draft: "Fine." }, fakeAi(), "off");
  t.after(() => stack.close());
  const channel = fixtureId("channel.general");
  stack.sim.say(channel, fixtureId("member.m13"), "Zorptastic wibblefrotz raid plan");

  const reply = await stack.mention(channel, MEMBER, "what do you think of that plan");
  const saved = stack.database.prepare("SELECT words FROM agent_run_words WHERE request_id = ? AND kind = 'private'").all(reply.messageId).map(row => String(row["words"])).join(" ");

  assert.match(saved, /zorptastic/u);
  assert.match(saved, /wibblefrotz/u);
});

test("an ack that answers a question of the bot, or that comes with a picture, goes to the model", async t => {
  const { stack, started } = setup({ draft: "Noted." }, fakeAi(), "ack");
  t.after(() => stack.close());
  const channel = fixtureId("channel.general");

  const first = await stack.mention(channel, MEMBER, "when is raid");
  stack.database.prepare("UPDATE bot_requests SET conversation_text = 'Sunday. Want me to remind you?' WHERE message_id = ?").run(first.messageId);
  started.length = 0;
  await stack.mention(channel, MEMBER, "ok");
  assert.equal(started.length, 1, "an ok after a question is an answer");

  const picture = await stack.mention(channel, MEMBER, "lol", { attachments: [{ url: "https://cdn.discordapp.com/attachments/1/1/meme.png", content_type: "image/png", size: 1_000, filename: "meme.png" }] });
  assert.equal(picture.finalPosts, 1);
  assert.equal(started.length, 2, "a picture goes to the model");
});

test("a failed hint model changes nothing: the message goes to the model and the draft is delivered", async t => {
  const { stack, started } = setup({ draft: "Plain answer here, fine." }, fakeAi({ fail: true }), "ack");
  t.after(() => stack.close());
  const channel = fixtureId("channel.general");

  const reply = await stack.mention(channel, MEMBER, "Checks out");

  assert.equal(reply.text, "Plain answer here, fine.");
  assert.equal(started.length, 1);
});

test("with the hints off no hint model is called", async t => {
  const ai = fakeAi();
  const { stack } = setup({ draft: "Just the answer here, plain." }, ai, "off");
  t.after(() => stack.close());
  const channel = fixtureId("channel.general");

  await stack.mention(channel, MEMBER, "Checks out");

  assert.equal(ai.calls.length, 0);
});

test("a paragraph the model wrote twice is sent once", async t => {
  const once = "Chaotic neutral, the ruling is final. The appeal can wait until the judge stops standing in fire.";
  const { stack } = setup({ draft: `${once}\n\n${once.toUpperCase()}` }, fakeAi(), "off");
  t.after(() => stack.close());
  const channel = fixtureId("channel.general");

  const reply = await stack.mention(channel, MEMBER, "judge this");

  assert.equal(reply.text, once);
  assert.deepEqual(hintRows(stack, reply.messageId), [{ kind: "dedupe", verdict: "duplicate_paragraph", action: "note" }]);
});

test("a reply that promises a reaction the bot did not make loses that sentence", async t => {
  const { stack } = setup({ draft: "Vibe check: passed, with a warning. Reaction's on the way. The vibe is healthy, if a bit chaotic." }, fakeAi(), "off");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "how is the vibe in here today");

  assert.equal(reply.text, "Vibe check: passed, with a warning. The vibe is healthy, if a bit chaotic.");
  assert.deepEqual(hintRows(stack, reply.messageId), [{ kind: "promise", verdict: "unkept_promise", action: "note" }]);
});

const OTHER_MEMBER = fixtureId("member.m13");

const OTHER_CHANNEL = fixtureId("channel.raid");

interface ReminderSeed {
  readonly id: string;
  readonly callId: string;
  readonly status?: "open" | "cancelled" | "sent" | "failed";
  readonly memberId?: string;
  readonly requestId?: string;
  readonly channelId?: string;
  readonly body?: string;
}

function seedReminder(stack: Stack, seed: ReminderSeed) {
  stack.database.prepare(`INSERT OR IGNORE INTO member_reminders
    (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at)
    SELECT ?, COALESCE(?, requester_id), COALESCE(?, message_id), ?, COALESCE(?, channel_id), message_id, ?, '2099-01-01T00:00:00Z', 'UTC', ?, created_at
    FROM bot_requests`).run(
    seed.id,
    seed.memberId ?? null,
    seed.requestId ?? null,
    seed.callId,
    seed.channelId ?? null,
    seed.body ?? "raid",
    seed.status ?? "open",
  );
}

for (const status of ["open", "cancelled", "sent", "failed"] as const) {
  test(`a reply replaces a reminder promise with a count only while it is open (${status})`, async t => {
    const draft = "I'll remind you before the raid. See you there.";

    const { stack } = setup({
      draft,
      onPoll: () => seedReminder(stack, { id: "rem-test", callId: "call", status }),
    }, fakeAi(), "off");

    t.after(() => stack.close());

    const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "remind me before the raid");

    assert.equal(reply.text, status === "open" ? "I saved 1 reminder. See you there." : "See you there.");
  });
}

test("a reply with only an unsupported reminder promise does not repeat it", async t => {
  const { stack } = setup({ draft: "I'll remind you before the raid." }, fakeAi(), "off");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "remind me before the raid");

  assert.equal(reply.text, "I couldn't confirm that action.");
});

test("line breaks act as sentence boundaries while preserving ordinary lines and formatting", () => {
  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nI will remind you before the raid.", { react: false, gif: false }),
    { text: "Raid starts at 8", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nI will remind you before the raid.", { react: false, gif: false, reminderCount: 1 }),
    { text: "Raid starts at 8\nI saved 1 reminder.", removed: 1 },
  );

  assert.equal(
    dropUnkeptPromises("Raid starts at 8\n\nI'll remind you.\n\nBring flasks.", { react: false, gif: false }).text,
    "Raid starts at 8\n\nBring flasks.",
  );

  assert.equal(
    dropUnkeptPromises("I'll remind you.\n\n  - Bring flasks\n  - Bring food", { react: false, gif: false }).text,
    "  - Bring flasks\n  - Bring food",
  );

  assert.equal(
    dropUnkeptPromises("  - Bring flasks\n\nI'll remind you.", { react: false, gif: false }).text,
    "  - Bring flasks",
  );

  assert.equal(
    dropUnkeptPromises("Line 1\r\nI'll remind you.\r\nLine 2", { react: false, gif: false }).text,
    "Line 1\r\nLine 2",
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nReaction's on the way.", { react: false, gif: false }),
    { text: "Raid starts at 8", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nReaction's on the way.", { react: true, gif: false }),
    { text: "Raid starts at 8\nReaction's on the way.", removed: 0 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nThe GIF is coming right up.", { react: false, gif: false }),
    { text: "Raid starts at 8", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8\nThe GIF is coming right up.", { react: false, gif: true }),
    { text: "Raid starts at 8\nThe GIF is coming right up.", removed: 0 },
  );
});

test("the saved count replaces an incorrect draft count only once", () => {
  const effects = { react: false, gif: false, reminderCount: 1 };

  assert.equal(dropUnkeptPromises("I saved 2 reminders. I'll remind you about food.", effects).text, "I saved 1 reminder.");
  assert.equal(dropUnkeptPromises("I saved 1 reminder. I saved 1 reminder.", effects).text, "I saved 1 reminder.");
  assert.equal(dropUnkeptPromises("Raid starts at 8\nI saved 2 reminders.", { ...effects, reminderCount: 0 }).text, "Raid starts at 8");
});

test("action promises collapse to one factual confirmation without duplicating or inventing promises", () => {
  assert.deepEqual(
    dropUnkeptPromises("I'll remind you about flasks. I'll remind you about food.", { react: false, gif: false, reminderCount: 1 }),
    { text: "I saved 1 reminder.", removed: 2 },
  );

  assert.deepEqual(
    dropUnkeptPromises("I'll remind you about flasks.\nI'll ping you about food.", { react: false, gif: false, reminderCount: 2 }),
    { text: "I saved 2 reminders.", removed: 2 },
  );

  assert.deepEqual(
    dropUnkeptPromises("I saved 1 reminder. I'll remind you about food.", { react: false, gif: false, reminderCount: 1 }),
    { text: "I saved 1 reminder.", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("I'll remind you about food.\nI saved 1 reminder.", { react: false, gif: false, reminderCount: 1 }),
    { text: "I saved 1 reminder.", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Raid starts at 8. Bring flasks.", { react: false, gif: false, reminderCount: 2 }),
    { text: "Raid starts at 8. Bring flasks.", removed: 0 },
  );

  assert.deepEqual(
    dropUnkeptPromises("Reaction's on the way. See you.", { react: false, gif: false, reminderCount: 1 }),
    { text: "See you.", removed: 1 },
  );

  assert.deepEqual(
    dropUnkeptPromises("I'll drop a reaction and I'll remind you.", { react: false, gif: false, reminderCount: 1 }),
    { text: "I saved 1 reminder.", removed: 1 },
  );

  for (const reminderCount of [0, -1, 1.5, Number.NaN]) {
    assert.deepEqual(
      dropUnkeptPromises("I'll remind you.", { react: false, gif: false, reminderCount }),
      { text: "", removed: 1 },
    );
  }
});

for (const reminderCount of [0, 1]) {
  test(`a posted reply checks a promise split across lines with ${reminderCount} open reminders`, async t => {
    const { stack } = setup({
      draft: "Raid starts at 8. I will\nremind you before the raid.",
      onPoll: () => {
        if (reminderCount) seedReminder(stack, { id: "rem-test", callId: "call" });
      },
    }, fakeAi(), "off");

    t.after(() => stack.close());
    const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "when is raid and remind me");

    assert.equal(reply.finalPosts, 1);
    assert.equal(reply.text, reminderCount ? "Raid starts at 8. I saved 1 reminder." : "Raid starts at 8.");
  });
}

test("wrapped action phrases keep surrounding lines and indentation", () => {
  const draft = "Raid starts at 8\r\nI\r\nwill remind\r\n  you before the raid.\r\n  - Bring food";

  assert.equal(dropUnkeptPromises(draft, { react: false, gif: false }).text, "Raid starts at 8\r\n  - Bring food");
});

test("a posted reply keeps an unpunctuated line before a dropped reminder promise", async t => {
  const { stack } = setup({ draft: "Raid starts at 8\nI will remind you before the raid." }, fakeAi(), "off");
  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "when is raid and remind me");

  assert.equal(reply.finalPosts, 1);
  assert.equal(reply.text, "Raid starts at 8");
});

test("one open reminder never authorizes an unrelated failed reminder promise and copies no private text", async t => {
  const ai = fakeAi();
  let aiCallsAtPoll = 0;

  const { stack, started } = setup({
    draft: "Raid starts at 8.\nI'll remind you about private-flask-note.\nI'll DM you about food.",
    onPoll: () => {
      aiCallsAtPoll = ai.calls.length;
      seedReminder(stack, { id: "rem-flasks", callId: "call-1", status: "open", body: "private-flask-note" });
      seedReminder(stack, { id: "rem-food", callId: "call-2", status: "failed", body: "food" });
    },
  }, ai, "off");

  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "remind me about flasks and food");

  assert.equal(reply.finalPosts, 1);
  assert.equal(reply.text, "Raid starts at 8.\nI saved 1 reminder.");
  assert.equal(ai.calls.length, aiCallsAtPoll);
  assert.equal(started.length, 1);
  assert.equal(Number(stack.database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"]), 2);
});

test("a posted reply counts only open reminders for the same caller, request, and channel", async t => {
  const { stack } = setup({
    draft: "I'll remind you about flasks.\nI'll remind you about food.",
    onPoll: () => {
      seedReminder(stack, { id: "rem-own-1", callId: "call-1", status: "open", body: "secret-one" });
      seedReminder(stack, { id: "rem-own-2", callId: "call-2", status: "open", body: "secret-two" });
      seedReminder(stack, { id: "rem-other-member", callId: "call-3", status: "open", memberId: OTHER_MEMBER, body: "other-member" });
      seedReminder(stack, { id: "rem-other-request", callId: "call-4", status: "open", requestId: "999999", body: "other-request" });
      seedReminder(stack, { id: "rem-other-channel", callId: "call-5", status: "open", channelId: OTHER_CHANNEL, body: "other-channel" });
      seedReminder(stack, { id: "rem-cancelled", callId: "call-6", status: "cancelled", body: "cancelled" });
    },
  }, fakeAi(), "off");

  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "remind me about flasks and food");

  assert.equal(reply.text, "I saved 2 reminders.");
  assert.equal(Number(stack.database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"]), 6);
});

test("open reminders for another caller, request, or channel do not confirm the reply", async t => {
  const { stack } = setup({
    draft: "I'll remind you before the raid.",
    onPoll: () => {
      seedReminder(stack, { id: "rem-other-member", callId: "call-1", status: "open", memberId: OTHER_MEMBER });
      seedReminder(stack, { id: "rem-other-request", callId: "call-2", status: "open", requestId: "999999" });
      seedReminder(stack, { id: "rem-other-channel", callId: "call-3", status: "open", channelId: OTHER_CHANNEL });
    },
  }, fakeAi(), "off");

  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "remind me before the raid");

  assert.equal(reply.text, "I couldn't confirm that action.");
});

test("a posted reply keeps queued reaction and GIF promises across line breaks and drops unqueued ones", async t => {
  const draft = "Nice one.\nReaction's on the way.\nThe GIF is coming right up.";

  const { stack } = setup({
    draft,
    onPoll: () => {
      stack.database.prepare("INSERT OR IGNORE INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at) SELECT 'r-' || message_id, message_id, 'c1', 'react', channel_id, requester_id, message_id, '{\"emoji\":\"🎉\"}', created_at FROM bot_requests").run();
    },
  }, fakeAi(), "off");

  t.after(() => stack.close());

  const reply = await stack.mention(fixtureId("channel.general"), MEMBER, "celebrate");

  assert.equal(reply.text, "Nice one.\nReaction's on the way.");
});
