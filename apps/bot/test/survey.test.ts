import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { handleSurveyCommand, prepareSurveyComponent, runSurveys, surveyTotals, totalsText, type SurveyEnv } from "../src/survey.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

const GM = "300000000000000001";

const OFFICER = "300000000000000002";

const RAIDER = "300000000000000003";

const MEMBER = "300000000000000004";

const GONE = "300000000000000005";

const OFF = "300000000000000006";

const TRIAL = "300000000000000007";

const GUILD = "700000000000000001";

const FORUM = "300000000000000012";

const BOT = "100000000000000001";

const OFFICER_ROLE = "200000000000000002";

const ELIGIBLE = [GM, OFFICER, RAIDER, MEMBER, TRIAL];

const DEC_20 = "2026-12-20T17:01:00.000Z";

const DEC_21 = "2026-12-21T12:00:00.000Z";

const replyData = looseStruct({
  content: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  allowed_mentions: Schema.optional(looseStruct({ parse: Schema.Array(Schema.String) })),
  components: Schema.optional(Schema.Array(looseStruct({ components: Schema.optional(Schema.Array(looseStruct({ label: Schema.optional(Schema.String), custom_id: Schema.optional(Schema.String), value: Schema.optional(Schema.String), options: Schema.optional(Schema.Array(looseStruct({ default: Schema.optional(Schema.Boolean) }))) }))), component: Schema.optional(looseStruct({ custom_id: Schema.optional(Schema.String), value: Schema.optional(Schema.String) })) }))),
});

const reply = looseStruct({
  type: Schema.Finite,
  data: replyData,
});

const decodeReply = Schema.decodeUnknownSync(reply);

const decodeReplyData = Schema.decodeUnknownSync(replyData);

const decodeIdRow = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const decodeCampaignStateRow = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, version: Schema.Finite, expires_at: Schema.NullOr(Schema.String) }));

const decodePayloadRow = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.String }));

const decodeInvitePayload = Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String, message: Schema.Unknown }));

const decodeMessageWrapper = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Unknown }));

const decodeOnDemandRow = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, expires_at: Schema.String }));

const decodeString = Schema.decodeUnknownSync(Schema.String);

type Body = typeof reply.Type;

function fixture(extra: Partial<SurveyEnv> = {}) {
  const opened = openMigratedDatabase();
  const sent: string[] = [];
  const env: WithDb<SurveyEnv> = { DB: opened.d1, JOBS: { async send(input) { sent.push(input.id); } }, DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, ...extra };
  const insert = opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew, left_at, survey_optout) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z', ?, ?, ?)");

  insert.run(GM, "Gina", "gm", null, null, 0);
  insert.run(OFFICER, "Omar", "officer", "onyx", null, 0);
  insert.run(RAIDER, "Rae", "raider", "onyx", null, 0);
  insert.run(MEMBER, "Mel", "member", "amber", null, 0);
  insert.run(GONE, "Gone", "raider", null, "2026-11-01T00:00:00Z", 0);
  insert.run(OFF, "Opt", "raider", null, null, 1);
  insert.run(TRIAL, "Tess", "trial", null, null, 0);

  return { ...opened, env, sent };
}

type Fixture = ReturnType<typeof fixture>;

async function body(response: Response | null): Promise<Body> {
  assert.ok(response, "a response");

  return decodeReply(await response.json());
}

function buttonId(parsed: Body, label: string): string {
  const found = (parsed.data.components ?? []).flatMap(row => row.components ?? []).find(candidate => candidate.label === label);

  assert.ok(found?.custom_id, `a button named ${label} in ${JSON.stringify(parsed.data.components)}`);

  return found.custom_id;
}

function labels(parsed: Body): string[] {
  return (parsed.data.components ?? []).flatMap(row => row.components ?? []).flatMap(item => item.label === undefined ? [] : [item.label]);
}

function component(f: Fixture, actor: string, customId: string, options: { readonly type?: 3 | 5; readonly values?: Record<string, string>; readonly selected?: Record<string, string[]>; readonly now?: string | undefined } = {}) {
  const input: CommandComponentInput = {
    id: "1", type: options.type ?? 3, actorId: actor, token: "t", channelId: null, customId, values: new Map(Object.entries(options.values ?? {})), selectedValues: [],
    selected: new Map(Object.entries(options.selected ?? {})), messageId: null,
  };

  return runPrepared(f.env, prepareSurveyComponent(input, { env: f.env, now: options.now ?? DEC_21 }));
}

const press = async (f: Fixture, actor: string, customId: string, now?: string): Promise<Body> => body(await component(f, actor, customId, { now }));

const submit = async (f: Fixture, actor: string, customId: string, values: Record<string, string>, selected: Record<string, string[]> = {}, now?: string): Promise<Body> => body(await component(f, actor, customId, { type: 5, values, selected, now }));

function command(f: Fixture, actor: string, now = DEC_21): Promise<Response | null> {
  const input: CommandInput = { id: "1", actorId: actor, token: "t", channelId: null, name: "survey", path: ["survey"], values: new Map(), users: {} };

  return run(f.env, handleSurveyCommand(input, { env: f.env, now }));
}

async function openDraft(f: Fixture): Promise<Body> {
  const menu = await body(await command(f, GM));

  return press(f, GM, buttonId(menu, "This month: draft"));
}

const jobIds = (f: Fixture, prefix: string): string[] => f.database.prepare("SELECT id FROM jobs WHERE id LIKE ? ORDER BY id").all(`${prefix}%`).map(item => decodeIdRow(item).id);

async function previewAndSend(f: Fixture, card: Body, now?: string): Promise<Body> {
  const preview = await press(f, GM, buttonId(card, "Preview recipients"), now);

  return press(f, GM, buttonId(preview, `Send to ${ELIGIBLE.length}`), now);
}

const state = (f: Fixture, id = "m202612") => decodeCampaignStateRow({ ...f.database.prepare("SELECT state, version, expires_at FROM survey_campaigns WHERE id = ?").get(id) });

test("only the GM opens the survey controls, and opening them sends nothing", async () => {
  const f = fixture();

  for (const actor of [OFFICER, RAIDER, "300000000000000099"]) assert.match((await body(await command(f, actor))).data.content ?? "", /Only the Guild Master/u);
  assert.equal(await run(f.env, handleSurveyCommand({ id: "1", actorId: GM, token: "t", channelId: null, name: "other", path: [], values: new Map(), users: {} }, { env: f.env, now: DEC_21 })), null);
  const menu = await body(await command(f, GM));

  assert.match(menu.data.content ?? "", /December 2026 survey: draft/u);
  assert.deepEqual(labels(menu), ["New survey", "This month: draft"]);
  assert.deepEqual({ ...f.database.prepare("SELECT COUNT(*) AS jobs FROM jobs").get(), ...f.database.prepare("SELECT COUNT(*) AS recipients FROM survey_recipients").get() }, { jobs: 0, recipients: 0 });
  f.database.close();
});

test("no date makes the bot remind the GM, make a draft or send a survey", async () => {
  const f = fixture();

  for (const now of ["2026-12-01T00:00:00.000Z", "2026-12-19T23:00:00.000Z", "2026-12-20T16:59:00.000Z", DEC_20, "2026-12-20T17:06:00.000Z", "2026-12-22T09:00:00.000Z", "2026-12-30T12:00:00.000Z"]) await run(f.env, runSurveys(f.env, now, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(f, ""), []);
  assert.equal(f.database.prepare("SELECT 1 FROM survey_campaigns").get(), undefined, "a tick makes no draft");
  assert.equal(f.database.prepare("SELECT 1 FROM survey_recipients").get(), undefined);
  f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(GM);
  await run(f.env, runSurveys(f.env, DEC_20, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(f, ""), [], "no GM means no reminder");
  assert.equal(f.database.prepare("SELECT 1 FROM survey_campaigns").get(), undefined, "no draft without a GM");
  f.database.prepare("UPDATE members SET rank = 'gm' WHERE id IN (?, ?)").run(GM, OFFICER);
  await run(f.env, runSurveys(f.env, DEC_20, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(f, ""), [], "two GMs get nothing either");
  assert.equal(f.database.prepare("SELECT 1 FROM survey_campaigns").get(), undefined, "no draft with two GMs");
  f.database.close();
});

test("a draft the GM asks for stays unsent and unannounced until the GM sends it", async () => {
  const f = fixture();

  assert.match((await body(await command(f, GM))).data.content ?? "", /December 2026 survey: draft/u);
  await run(f.env, runSurveys(f.env, DEC_20, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await run(f.env, runSurveys(f.env, "2026-12-22T09:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(f, ""), []);
  assert.deepEqual(state(f), { state: "draft", version: 1, expires_at: null });
  f.database.close();
});

test("the GM edits the details and questions through forms, and an old card cannot change the new draft", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const editDetails = buttonId(card, "Edit details");
  const editQuestions = buttonId(card, "Edit questions");
  const modal = await body(await component(f, GM, editDetails));

  assert.equal(modal.type, 9);
  assert.deepEqual(modal.data.components?.map(row => row.component?.custom_id), ["title", "audience"]);
  assert.equal(modal.data.components?.[0]?.component?.value, "December 2026 survey");
  const saved = await submit(f, GM, editDetails, { title: "Raid night check" }, { audience: ["raider"] });

  assert.match(saved.data.content ?? "", /Saved\.[\s\S]*\*\*Raid night check\*\*[\s\S]*Who gets it: Raiders/u);
  assert.deepEqual(state(f), { state: "draft", version: 2, expires_at: null });

  const stale = await press(f, GM, buttonId(card, "Preview recipients"));

  assert.match(stale.data.content ?? "", /out of date/u);
  assert.deepEqual(labels(stale), ["Show the current card"]);
  assert.match((await submit(f, GM, editQuestions, { q0: "rating: Late change" })).data.content ?? "", /out of date/u);

  const fresh = await press(f, GM, buttonId(stale, "Show the current card"));
  const questionForm = await body(await component(f, GM, buttonId(fresh, "Edit questions")));

  assert.equal(questionForm.type, 9);
  assert.equal(questionForm.data.components?.length, 5);
  assert.equal(questionForm.data.components?.[0]?.component?.value, "rating: Our raid time is well used");
  assert.equal(questionForm.data.components?.[4]?.component?.value, undefined);

  const bad = await submit(f, GM, buttonId(fresh, "Edit questions"), { q0: "rating: Fine", q1: "choice: Night? | Tue", q2: "ask: nope", q3: "written: " + "x".repeat(101) });

  assert.match(bad.data.content ?? "", /Question 2: A choice needs 2 to 5 options[\s\S]*Question 3: Start with rating:[\s\S]*Question 4: Keep the question to 100 characters[\s\S]*Nothing was saved/u);
  assert.deepEqual(state(f), { state: "draft", version: 2, expires_at: null });

  const good = await submit(f, GM, buttonId(fresh, "Edit questions"), { q0: "rating: Raid time works", q1: "choice: Best night? | Tue | Wed", q2: "written: Anything else?", q3: "", q4: "" });

  assert.match(good.data.content ?? "", /1\. Rating 1-5: Raid time works\n2\. Choice: Best night\? \(Tue \/ Wed\)\n3\. Written: Anything else\?/u);
  assert.deepEqual(state(f), { state: "draft", version: 3, expires_at: null });
  f.database.close();
});

test("a text of the GM cannot ping", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const saved = await submit(f, GM, buttonId(card, "Edit details"), { title: "@everyone <@&200000000000000002> hi" }, { audience: ["all"] });

  assert.doesNotMatch(saved.data.content ?? "", /[@<>]/u);
  assert.deepEqual(saved.data.allowed_mentions?.parse, []);
  f.database.close();
});

test("a send needs the preview of the current list: a changed list sends nothing", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const preview = await press(f, GM, buttonId(card, "Preview recipients"));

  assert.match(preview.data.content ?? "", /\*\*5\*\* members get it/u);
  assert.match(preview.data.content ?? "", /Gina, Mel, Omar, Rae, Tess/u);
  assert.doesNotMatch(preview.data.content ?? "", /Gone|Opt/u);
  assert.deepEqual(jobIds(f, "survey"), []);

  f.database.prepare("UPDATE members SET survey_optout = 0 WHERE id = ?").run(OFF);
  const changed = await press(f, GM, buttonId(preview, "Send to 5"));

  assert.match(changed.data.content ?? "", /not the one you looked at[\s\S]*Nothing was sent[\s\S]*\*\*6\*\* members/u);
  assert.deepEqual(state(f), { state: "draft", version: 1, expires_at: null });
  assert.deepEqual(jobIds(f, "survey"), []);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_recipients").get()?.["n"], 0);
  f.database.close();
});

test("a confirmed send saves the list, queues one invite each, and a second press sends nothing more", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const preview = await press(f, GM, buttonId(card, "Preview recipients"));
  const sendId = buttonId(preview, "Send to 5");
  const sent = await press(f, GM, sendId);

  assert.match(sent.data.content ?? "", /Approved for 5 members\.[\s\S]*No confirmed deliveries yet/u);
  assert.deepEqual(state(f), { state: "open", version: 2, expires_at: "2027-01-01T00:00:00.000Z" });
  assert.deepEqual(jobIds(f, "survey-invite:").sort(), ELIGIBLE.map(id => `survey-invite:m202612:${id}`).sort());
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_recipients WHERE invited_at IS NOT NULL").get()?.["n"], 5);

  const again = await press(f, GM, sendId);

  assert.match(again.data.content ?? "", /not a draft anymore/u);
  await run(f.env, runSurveys(f.env, DEC_21, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(jobIds(f, "survey-invite:").length, 5);
  assert.equal(f.sent.length, 5);

  const invite = decodeInvitePayload(JSON.parse(decodePayloadRow(f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(`survey-invite:m202612:${MEMBER}`)).payload));
  const message = decodeReplyData(invite.message);

  assert.equal(invite.recipient_id, MEMBER);
  assert.match(message.content ?? "", /`\/me settings surveys:On`/u);
  assert.match(message.content ?? "", /anonymous/u);
  assert.deepEqual(labels({ type: 0, data: message }), ["Answer the survey", "Surveys off"]);
  assert.deepEqual(message.allowed_mentions?.parse, []);
  f.database.close();
});

test("an invite that failed to queue is finished on the next tick, once", async () => {
  let fail = true;
  const f = fixture({ JOBS: { async send() { if (fail) throw new Error("queue down"); } } });
  const card = await openDraft(f);
  const sent = await previewAndSend(f, card);

  assert.match(sent.data.content ?? "", /Approved for 5 members\./u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_recipients WHERE invited_at IS NULL").get()?.["n"], 5);
  fail = false;
  await run(f.env, runSurveys(f.env, "2026-12-21T12:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_recipients WHERE invited_at IS NULL").get()?.["n"], 0);
  assert.equal(jobIds(f, "survey-invite:").length, 5);
  f.database.close();
});

test("a rank or a crew can be the audience", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const crew = await submit(f, GM, buttonId(card, "Edit details"), { title: "Onyx" }, { audience: ["onyx"] });
  const preview = await press(f, GM, buttonId(crew, "Preview recipients"));

  assert.match(preview.data.content ?? "", /Onyx crew, \*\*2\*\* members get it\.\n\nOmar, Rae/u);
  f.database.close();
});

test("a member opens the form with the saved answers, answers, and changes the answers until the survey closes", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const questions = await submit(f, GM, buttonId(card, "Edit questions"), { q0: "rating: Raid time works", q1: "choice: Best night? | Tue | Wed", q2: "written: Anything else?" });

  await press(f, GM, buttonId(await press(f, GM, buttonId(questions, "Preview recipients")), "Send to 5"));
  const open = await signCommandId("survey", "open", "m202612-0", SECRET);
  const modal = await body(await component(f, MEMBER, open));

  assert.equal(modal.type, 9);
  assert.deepEqual(modal.data.components?.map(row => row.component?.custom_id), ["q0", "q1", "q2"]);
  assert.match(modal.data.title ?? "", /^December 2026 survey$/u);

  const missing = await submit(f, MEMBER, open, { q2: "ok" }, { q0: ["9"], q1: ["0"] });

  assert.match(missing.data.content ?? "", /Pick a rating from 1 to 5 for question 1\. Nothing was saved/u);
  assert.match((await submit(f, MEMBER, open, { q2: "Start on time" }, { q0: ["4"], q1: ["1"] })).data.content ?? "", /Thanks, got it\. Your answers are anonymous/u);
  await submit(f, RAIDER, open, { q2: "" }, { q0: ["5"], q1: ["0"] });
  await submit(f, MEMBER, open, { q2: "More boss notes" }, { q0: ["3"], q1: ["1"] });
  assert.deepEqual(f.database.prepare("SELECT member_id, answers FROM survey_answers ORDER BY member_id").all().map(item => ({ ...item })), [{ member_id: RAIDER, answers: '[5,0,""]' }, { member_id: MEMBER, answers: '[3,1,"More boss notes"]' }]);

  const again = await body(await component(f, MEMBER, open));

  assert.equal(again.data.components?.[2]?.component?.value, "More boss notes");
  f.database.close();
});

test("a member who left, turned surveys off, or was not sent the survey cannot answer", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const open = await signCommandId("survey", "open", "m202612-0", SECRET);

  await previewAndSend(f, card);

  for (const actor of [GONE, OFF, "300000000000000099"]) assert.match((await submit(f, actor, open, {}, { q0: ["4"], q1: ["4"], q2: ["4"] })).data.content ?? "", /not sent to you|turned surveys off|closed to you/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_answers").get()?.["n"], 0);

  const offMessage = decodeMessageWrapper(JSON.parse(decodePayloadRow(f.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(`survey-invite:m202612:${MEMBER}`)).payload)).message;
  const surveysOff = buttonId({ type: 0, data: decodeReplyData(offMessage) }, "Surveys off");

  assert.match((await press(f, MEMBER, surveysOff)).data.content ?? "", /No more surveys[\s\S]*`\/me settings surveys:On`/u);
  assert.deepEqual({ ...f.database.prepare("SELECT survey_optout, survey_optin FROM members WHERE id = ?").get(MEMBER) }, { survey_optout: 1, survey_optin: 0 });
  assert.match((await submit(f, MEMBER, open, {}, { q0: ["4"], q1: ["4"], q2: ["4"] })).data.content ?? "", /turned surveys off/u);
  assert.match((await press(f, "300000000000000099", surveysOff)).data.content ?? "", /can't find you/u);
  f.database.close();
});

test("the survey controls refuse everyone but the GM, and a form saves nothing for them", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const ids = ["Edit details", "Edit questions", "Preview recipients", "Skip this month"].map(label => buttonId(card, label));

  for (const customId of ids) assert.match((await press(f, OFFICER, customId)).data.content ?? "", /Only the Guild Master/u);
  assert.match((await submit(f, OFFICER, ids[0] ?? "", { title: "Mine" }, { audience: ["all"] })).data.content ?? "", /Only the Guild Master/u);
  assert.match((await press(f, OFFICER, buttonId(await press(f, GM, ids[2] ?? ""), "Send to 5"))).data.content ?? "", /Only the Guild Master/u);
  assert.deepEqual(state(f), { state: "draft", version: 1, expires_at: null });
  f.database.close();
});

test("the GM can skip a monthly draft and bring it back, and a skipped draft cannot be sent", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const skipped = await press(f, GM, buttonId(card, "Skip this month"));

  assert.match(skipped.data.content ?? "", /Skipped\. Nothing was sent/u);
  assert.match((await press(f, GM, buttonId(card, "Preview recipients"))).data.content ?? "", /out of date|not a draft/u);
  await run(f.env, runSurveys(f.env, DEC_21, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(f, "survey-invite:"), []);
  const back = await press(f, GM, buttonId(skipped, "Bring it back"));

  assert.deepEqual(labels(back), ["Edit details", "Edit questions", "Preview recipients", "Skip this month"]);
  f.database.close();
});

test("a draft nobody sent never goes out, and the old month cannot be sent", async () => {
  const f = fixture();
  const card = await openDraft(f);

  await run(f.env, runSurveys(f.env, "2027-01-02T12:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(state(f), { state: "skipped", version: 2, expires_at: null });
  assert.deepEqual(jobIds(f, "survey-invite:"), []);
  assert.match((await press(f, GM, buttonId(card, "Preview recipients"), "2027-01-02T12:00:00.000Z")).data.content ?? "", /out of date|not a draft/u);
  f.database.close();
});

test("an on-demand survey starts any time, is not doubled by a second press, and closes 7 days after the send beside the monthly one", async () => {
  const f = fixture();
  const menu = await body(await command(f, GM));
  const first = await press(f, GM, buttonId(menu, "New survey"));
  const second = await press(f, GM, buttonId(menu, "New survey"));

  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_campaigns WHERE kind = 'on_demand'").get()?.["n"], 1);
  assert.match(first.data.content ?? "", /Quick survey[\s\S]*Closes 7 days after you send it/u);
  assert.match(second.data.content ?? "", /Quick survey/u);
  const sent = await previewAndSend(f, first);

  assert.match(sent.data.content ?? "", /Approved for 5 members/u);
  const row = decodeOnDemandRow(f.database.prepare("SELECT id, expires_at FROM survey_campaigns WHERE kind = 'on_demand'").get());

  assert.equal(row.expires_at, "2026-12-28T12:00:00.000Z");
  assert.deepEqual(jobIds(f, `survey-invite:${row.id}`).length, 5);
  const monthly = await openDraft(f);

  await previewAndSend(f, monthly);
  assert.equal(jobIds(f, "survey-invite:").length, 10, "a separate invite for each survey");
  const monthlyOpen = await signCommandId("survey", "open", "m202612-0", SECRET);
  const demandOpen = await signCommandId("survey", "open", `${row.id}-0`, SECRET);

  await submit(f, MEMBER, monthlyOpen, {}, { q0: ["1"], q1: ["1"], q2: ["1"] });
  await submit(f, MEMBER, demandOpen, {}, { q0: ["5"], q1: ["5"], q2: ["5"] });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_answers").get()?.["n"], 2);

  await run(f.env, runSurveys(f.env, "2026-12-28T12:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(f.database.prepare("SELECT kind, state FROM survey_campaigns ORDER BY kind").all().map(item => ({ ...item })), [{ kind: "monthly", state: "open" }, { kind: "on_demand", state: "closed" }]);
  assert.match((await submit(f, RAIDER, demandOpen, {}, { q0: ["5"], q1: ["5"], q2: ["5"] }, "2026-12-28T12:06:00.000Z")).data.content ?? "", /closed/u);
  f.database.close();
});

test("a sixth waiting draft is refused", async () => {
  const f = fixture();

  for (let index = 0; index < 5; index += 1) {
    const menu = await body(await command(f, GM));
    const draft = await press(f, GM, buttonId(menu, "New survey"));

    await submit(f, GM, buttonId(draft, "Edit details"), { title: `Draft ${index}` }, { audience: ["all"] });
  }

  const menu = await body(await command(f, GM));
  const refused = await press(f, GM, buttonId(menu, "New survey"));

  assert.match(refused.data.content ?? "", /You have 5 drafts waiting/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_campaigns WHERE kind = 'on_demand'").get()?.["n"], 5);
  f.database.close();
});

test("closing posts anonymous totals, and a survey counts as delivered only after the forum has every page", async () => {
  const f = fixture();
  const card = await openDraft(f);
  const questions = await submit(f, GM, buttonId(card, "Edit questions"), { q0: "rating: Raid time works", q1: "choice: Best night? | Tue | Wed", q2: "written: Anything else?" });

  await previewAndSend(f, questions);
  const open = await signCommandId("survey", "open", "m202612-0", SECRET);
  f.database.prepare("UPDATE jobs SET result_ref = 'dm:receipt' WHERE id = ?").run(`survey-invite:m202612:${MEMBER}`);
  const answers: [string, string, string, string][] = [[GM, "4", "0", "Start on time <@123>"], [OFFICER, "5", "1", "More boss notes"], [RAIDER, "3", "1", ""]];

  for (const [actor, rating, option, text] of answers) await submit(f, actor, open, { q2: text }, { q0: [rating], q1: [option] });
  await run(f.env, runSurveys(f.env, "2026-12-31T23:59:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(state(f), { state: "open", version: 3, expires_at: "2027-01-01T00:00:00.000Z" });

  await run(f.env, runSurveys(f.env, "2027-01-01T00:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual({ ...f.database.prepare("SELECT state, results_delivered_at, results_attempts FROM survey_campaigns WHERE id = 'm202612'").get() }, { state: "closed", results_delivered_at: null, results_attempts: 0 });
  assert.match((await submit(f, MEMBER, open, {}, { q0: ["1"], q1: ["1"] }, "2027-01-01T00:06:00.000Z")).data.content ?? "", /closed/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM survey_answers").get()?.["n"], 3);

  const posted: string[] = [];

  const discord: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "POST") posted.push(decodeString(JSON.parse(decodeString(init?.body)).message?.content ?? JSON.parse(decodeString(init?.body)).content));

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/channels/${FORUM}`) return Response.json({ id: FORUM, guild_id: GUILD, type: 15, flags: 0, permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: "1024" }, { id: OFFICER_ROLE, type: 0, allow: "1024", deny: "0" }, { id: BOT, type: 1, allow: "1024", deny: "0" }] });

    if (path.endsWith("/threads/active")) return Response.json({ threads: [] });

    if (path.endsWith("/threads/archived/public")) return Response.json({ threads: [], has_more: false });

    if (path === `/channels/${FORUM}/threads`) return Response.json({ id: "800000000000000001", guild_id: GUILD, parent_id: FORUM, owner_id: BOT, name: "x", type: 11, thread_metadata: { archived: false, locked: false, archive_timestamp: "2027-01-01T00:05:00.000Z" }, message: { id: "800000000000000001" } });

    return Response.json([]);
  };

  const withForum: WithDb<SurveyEnv> = { ...f.env, DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }) };

  await run(withForum, runSurveys(withForum, "2027-01-01T00:10:00.000Z", withDiscordGlobalLimit(discord, createDiscordGlobalLimit())));
  assert.equal(f.database.prepare("SELECT results_delivered_at FROM survey_campaigns WHERE id = 'm202612'").get()?.["results_delivered_at"], "2027-01-01T00:10:00.000Z");
  const page = posted.join("\n");

  assert.match(page, /\*\*December 2026 survey\*\*/u);
  assert.match(page, /Monthly survey, sent 2026-12-21, closed 2027-01-01\. 3 of 4 answered/u);
  assert.match(page, /Average 4 from 3 answers\. 5: 1 · 4: 1 · 3: 1 · 2: 0 · 1: 0/u);
  assert.match(page, /• Tue: 1 \(33%\)\n• Wed: 2 \(67%\)/u);
  assert.match(page, /> More boss notes\n> Start on time 123/u);
  assert.doesNotMatch(page, new RegExp(`${GM}|${OFFICER}|${RAIDER}|Gina|Omar|Rae|[<@]`, "u"));
  f.database.close();
});

test("a failed post is tried again on the next tick, and counted", async () => {
  const f = fixture({ DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM });

  await previewAndSend(f, await openDraft(f));
  await run(f.env, runSurveys(f.env, "2027-01-01T00:05:00.000Z", withDiscordGlobalLimit(async () => { throw new Error("Discord is down"); }, createDiscordGlobalLimit())));
  assert.deepEqual({ ...f.database.prepare("SELECT state, results_delivered_at, results_attempts FROM survey_campaigns WHERE id = 'm202612'").get() }, { state: "closed", results_delivered_at: null, results_attempts: 1 });
  f.database.close();
});

test("old monthly answers still count and small groups keep comments private", async () => {
  const f = fixture();
  const save = f.database.prepare("INSERT INTO survey_responses VALUES ('2026-09', ?, ?, 3, 5, ?, ?)");

  save.run(MEMBER, 4, "More boss notes", DEC_21);
  save.run(RAIDER, 5, null, DEC_21);
  assert.match(totalsText("2026-09", await run(f.env.DB, surveyTotals("2026-09"))), /2 answers\n\n\*\*Averages from 1 to 5\*\*\n• Our raid time is well used: 4\.5/u);
  assert.match(totalsText("2026-09", await run(f.env.DB, surveyTotals("2026-09"))), /1 comment\(s\) hidden: fewer than 3 people answered/u);
  f.database.close();
});

test("an old monthly invitation button says the survey is closed", async () => {
  const f = fixture();
  const old = await signCommandId("survey", "open", "2026_09", SECRET);

  assert.match((await press(f, MEMBER, old)).data.content ?? "", /closed/u);
  f.database.close();
});

test("every signed control fits Discord's 100 characters at the longest id and version", async () => {
  const widest = "s0123456";
  const sends = await signCommandId("survey", "send", `${widest}-9999-0123abcd`, SECRET);
  const previews = await signCommandId("survey", "preview", `${widest}-9999`, SECRET);
  const restores = await signCommandId("survey", "restore", `${widest}-9999`, SECRET);

  for (const customId of [sends, previews, restores]) assert.ok(customId.length <= 100, `${customId.length}`);
});

test("a failed draft update cannot leave recipients for a later approval", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  const draft = await openDraft(f);

  f.database.exec("CREATE TRIGGER stale BEFORE UPDATE OF state ON survey_campaigns WHEN NEW.state = 'open' BEGIN SELECT RAISE(IGNORE); END");
  assert.match((await previewAndSend(f, draft)).data.content ?? "", /Nothing new was sent/u);
  assert.equal(state(f).state, "draft");
  assert.deepEqual(f.database.prepare("SELECT member_id FROM survey_recipients").all(), []);
  assert.deepEqual(jobIds(f, "survey-invite:"), []);
  f.database.exec("DROP TRIGGER stale");
  f.database.prepare("UPDATE members SET survey_optout = 1 WHERE id = ?").run(TRIAL);
  const preview = await press(f, GM, buttonId(draft, "Preview recipients"));

  await press(f, GM, buttonId(preview, "Send to 4"));
  assert.equal(state(f).state, "open");
  assert.equal(f.database.prepare("SELECT 1 FROM survey_recipients WHERE member_id = ?").get(TRIAL), undefined);
  assert.equal(jobIds(f, "survey-invite:").length, 4);
});

test("the GM sees all recipient pages before Send and a roster change restarts the preview", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  const names = Array.from({ length: 46 }, (_, index) => `Recruit${index.toString().padStart(2, "0")}${"x".repeat(28)}`);

  for (const [index, name] of names.entries()) f.database.prepare("INSERT INTO members (id, display_name, joined_at) VALUES (?, ?, ?)").run(String(410000000000000000n + BigInt(index)), name, DEC_20);
  const first = await press(f, GM, buttonId(await openDraft(f), "Preview recipients"));

  assert.deepEqual(labels(first), ["Next page", "Back to the draft"]);
  const next = buttonId(first, "Next page");
  const last = await press(f, GM, next);

  assert.ok(buttonId(last, "Send to 51"));

  for (const name of names) assert.ok((first.data.content ?? "").concat(last.data.content ?? "").includes(name));
  f.database.prepare("UPDATE members SET survey_optout = 1 WHERE id = ?").run(TRIAL);
  const reset = await press(f, GM, next);

  assert.match(reset.data.content ?? "", /list changed[\s\S]*Page 1/u);
  assert.ok(!labels(reset).some(label => label.startsWith("Send")));
  assert.deepEqual(jobIds(f, "survey"), []);
});

test("a name change between the preview check and the approval batch prevents approval", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  const draft = await openDraft(f);
  const batch = f.d1.batch.bind(f.d1);

  f.d1.batch = statements => {
    f.database.prepare("UPDATE members SET display_name = 'New name' WHERE id = ?").run(TRIAL);

    return batch(statements);
  };

  assert.match((await previewAndSend(f, draft)).data.content ?? "", /Nothing new was sent/u);
  assert.equal(state(f).state, "draft");
  assert.deepEqual(jobIds(f, "survey-invite:"), []);
});

test("a long survey report shows complete comments and counts the rest", () => {
  const comments = Array.from({ length: 20 }, (_, index) => `${index} ${"word ".repeat(60)}end`);
  const text = totalsText("2026-09", { answers: 20, averages: [3, 4, 5], comments });
  const shown = text.split("\n").filter(line => line.startsWith("> "));

  assert.ok(text.length <= 1_950);
  assert.ok(shown.length > 0 && shown.every(line => line.endsWith("end")));
  assert.ok(text.endsWith(`+${comments.length - shown.length} more`));
});

test("restoring a skipped on-demand survey enforces the 5-draft limit and still allows monthly restore", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
  const insert = f.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at) VALUES (?, ?, '2026-12', ?, ?, 'all', ?, 2, ?, ?, ?)");

  for (let i = 1; i <= 5; i += 1) insert.run(`s000000${i}`, "on_demand", `Draft ${i}`, q, "draft", GM, `2026-12-1${i}T12:00:00.000Z`, DEC_20);
  insert.run("s0000006", "on_demand", "Skipped 6", q, "skipped", GM, "2026-12-16T12:00:00.000Z", DEC_20);
  insert.run("m202612", "monthly", "December 2026 survey", q, "skipped", "bot", "2026-12-01T12:00:00.000Z", DEC_20);

  const restoreSixth = await signCommandId("survey", "restore", "s0000006-2", SECRET);
  const refused = await press(f, GM, restoreSixth);

  assert.match(refused.data.content ?? "", /5 drafts waiting/u);
  assert.equal(f.database.prepare("SELECT state FROM survey_campaigns WHERE id = 's0000006'").get()?.["state"], "skipped");

  const restoreMonthly = await signCommandId("survey", "restore", "m202612-2", SECRET);
  const restored = await press(f, GM, restoreMonthly);

  assert.match(restored.data.content ?? "", /Back as a draft/u);
  assert.equal(f.database.prepare("SELECT state FROM survey_campaigns WHERE id = 'm202612'").get()?.["state"], "draft");
});

test("slash survey menu paginates 6+ active surveys, shows remaining count, handles empty final page, and checks GM access", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
  const insert = f.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at, sent_at, expires_at) VALUES (?, 'on_demand', '2026-12', ?, ?, 'all', ?, 2, ?, ?, ?, ?, ?)");

  for (let i = 1; i <= 6; i += 1) {
    const isOpen = i > 4;
    insert.run(`s000000${i}`, `Survey ${i}`, q, isOpen ? "open" : "draft", GM, `2026-12-1${i}T12:00:00.000Z`, DEC_20, isOpen ? DEC_20 : null, isOpen ? "2026-12-28T12:00:00.000Z" : null);
  }

  const page1 = await body(await command(f, GM));

  assert.match(page1.data.content ?? "", /Survey 6[\s\S]*Survey 5[\s\S]*Survey 4[\s\S]*Survey 3/u);
  assert.match(page1.data.content ?? "", /2 more/u);
  assert.ok(labels(page1).includes("New survey"));
  assert.ok(labels(page1).some(label => label.startsWith("This month:")));
  assert.ok(labels(page1).includes("Next"));
  assert.ok(!labels(page1).includes("Previous"));

  const nextId = buttonId(page1, "Next");
  assert.match((await press(f, OFFICER, nextId)).data.content ?? "", /Only the Guild Master/u);

  const page2 = await press(f, GM, nextId);
  assert.match(page2.data.content ?? "", /Survey 2[\s\S]*Survey 1/u);
  assert.ok(labels(page2).includes("New survey"));
  assert.ok(labels(page2).some(label => label.startsWith("This month:")));
  assert.ok(labels(page2).includes("Previous"));
  assert.ok(!labels(page2).includes("Next"));

  const prevId = buttonId(page2, "Previous");
  assert.match((await press(f, OFFICER, prevId)).data.content ?? "", /Only the Guild Master/u);
  const backToPage1 = await press(f, GM, prevId);
  assert.match(backToPage1.data.content ?? "", /Survey 6/u);

  f.database.prepare("UPDATE survey_campaigns SET state = 'skipped' WHERE id IN ('s0000001', 's0000002')").run();
  const emptyPage2 = await press(f, GM, nextId);
  assert.ok(labels(emptyPage2).includes("Previous"));
  assert.ok(!labels(emptyPage2).includes("Next"));
  assert.ok(labels(emptyPage2).includes("New survey"));
  assert.match((await press(f, GM, buttonId(emptyPage2, "Previous"))).data.content ?? "", /Survey 6/u);
});
