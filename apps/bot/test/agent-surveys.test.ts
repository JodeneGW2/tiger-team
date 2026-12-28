import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { surveyTools } from "../src/agent-surveys.ts";
import { agentSkillCatalog, skillsFor } from "../src/agent-skills.ts";
import { markDmChannel } from "../src/bot-dm.ts";
import type { CommandComponentInput } from "../src/command-context.ts";
import { prepareSurveyComponent, runSurveys, type SurveyEnv } from "../src/survey.ts";
import { parseQuestionLines } from "../src/capabilities/survey-model.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const GUILD = "700000000000000001";

const SECRET = "test-form-secret-at-least-32-chars!";

const NOW = "2026-12-20T17:01:00.000Z";

const GM = "300000000000000001";

const OFFICER = "300000000000000002";

const RAIDER = "300000000000000003";

const AMBER = "300000000000000004";

const LEFT = "300000000000000005";

const OFF = "300000000000000006";

const DM = "800000000000000001";

const OFFICER_DM = "800000000000000002";

const GUILD_CHANNEL = "900000000000000001";

const sent = Schema.Struct({
  content: Schema.optional(Schema.String),
  nonce: Schema.optional(Schema.String),
  enforce_nonce: Schema.optional(Schema.Boolean),
  components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) }))),
  allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
});

const survey = looseStruct({
  id: Schema.String, title: Schema.String, state: Schema.String, version: Schema.Finite, audience: Schema.String, audienceLabel: Schema.String,
  questions: Schema.Array(looseStruct({ kind: Schema.String, text: Schema.String })),
  eligibleMembers: Schema.optional(Schema.Finite), invited: Schema.optional(Schema.Finite), answered: Schema.optional(Schema.Finite),
});

const reply = looseStruct({ nextPage: Schema.optional(Schema.NullOr(Schema.Finite)), error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), message: Schema.optional(Schema.String), eligibleMembers: Schema.optional(Schema.Finite), survey: Schema.optional(survey), surveys: Schema.optional(Schema.Array(survey)) });

type Args = Readonly<Record<string, Schema.Json>>;

async function opened(extraMembers = 0) {
  const { database, d1 } = openMigratedDatabase();
  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew, left_at, survey_optout) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z', ?, ?, ?)");

  insert.run(GM, "Gina", "gm", null, null, 0);
  insert.run(OFFICER, "Omar", "officer", "onyx", null, 0);
  insert.run(RAIDER, "Rae", "raider", "onyx", null, 0);
  insert.run(AMBER, "Amber Ann", "raider", "amber", null, 0);
  insert.run(LEFT, "Gone", "raider", "amber", "2026-11-01T00:00:00Z", 0);
  insert.run(OFF, "Opt Out", "raider", "amber", null, 1);

  for (let index = 0; index < extraMembers; index += 1) insert.run(`31000000000000${String(index).padStart(4, "0")}`, `Raider Number ${index} Thunderhoof`, "member", null, null, 0);
  const posts: { readonly channel: string; readonly body: typeof sent.Type }[] = [];
  let next = 840_000_000_000_000_000n;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

    if ((init?.method ?? "GET") === "POST" && /^\/channels\/\d+\/messages$/u.test(path)) {
      next += 1n;
      posts.push({ channel: path.split("/")[2] ?? "", body: Schema.decodeUnknownSync(sent)(JSON.parse(String(init?.body))) });

      return Response.json({ id: String(next) });
    }

    throw new Error(`Unexpected request ${init?.method ?? "GET"} ${path}`);
  };

  const queued: string[] = [];
  const env: WithDb<SurveyEnv> = { DB: d1, JOBS: { async send(input) { queued.push(input.id); } }, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET };
  let turns = 0;

  const call = async (requester: string, channelId: string, args: Args, callId = `call-${turns + 1}`) => {
    turns += 1;
    const [tool] = effectTools(env, surveyTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, requestId: `70000000000000${String(turns).padStart(4, "0")}`, channelId, now: NOW }));

    assert.ok(tool);

    return Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: callId }))));
  };

  const gm = (args: Args, callId?: string) => call(GM, DM, args, callId);

  const press = async (label: string, actorId = GM) => {
    const message = posts.findLast(post => post.channel === DM);
    const customId = message?.body.components?.flatMap(row => row.components).find(button => button.label.startsWith(label))?.custom_id;

    assert.ok(customId, `a ${label} button in ${JSON.stringify(message?.body.components)}`);
    const input: CommandComponentInput = { id: "1", type: 3, actorId, token: "t", channelId: DM, customId, values: new Map(), selectedValues: [], messageId: null };
    const response = await runPrepared(env, prepareSurveyComponent(input, { env, now: NOW }));

    assert.ok(response);

    return Schema.decodeUnknownSync(Schema.Struct({ data: looseStruct({ content: Schema.optional(Schema.String), components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) }))) }) }))(await response.json()).data;
  };

  const count = (sql: string) => Number(database.prepare(sql).get()?.["n"]);

  const nothingSent = () => {
    assert.equal(count("SELECT COUNT(*) AS n FROM survey_recipients"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'survey-invite:%'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM survey_campaigns WHERE state = 'open'"), 0);
    assert.deepEqual(queued, []);
  };

  await runEffect(d1, markDmChannel(DM, GM, NOW));
  await runEffect(d1, markDmChannel(OFFICER_DM, OFFICER, NOW));

  return { database, env, posts, queued, call, gm, press, count, nothingSent };
}

test("the survey tool is an officer write tool with a private result, and its skill is hidden from members", () => {
  assert.equal(skillsFor(false).some(skill => skill.name === "officer-surveys"), false);
  assert.equal(skillsFor(true).some(skill => skill.name === "officer-surveys"), true);
  assert.deepEqual(agentSkillCatalog(true).find(skill => skill.name === "officer-surveys")?.tools, ["manage_surveys"]);
});

test("view shows the monthly draft and counts, and never an answer", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = await world.gm({ action: "view" });
  const [monthly] = draft.surveys ?? [];

  assert.equal(monthly?.id, "m202612");
  assert.equal(monthly?.state, "draft");
  assert.equal(monthly?.audience, "all");
  assert.equal(monthly?.eligibleMembers, 4, "the GM, the officer and two raiders; not the member who left or the one who turned surveys off");
  assert.equal(monthly?.questions.length, 4);

  world.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, state, version, created_by, created_at, updated_at, sent_at, expires_at) VALUES ('sopen001', 'on_demand', '2026-12', 'Raid times', ?, 'open', 3, ?, ?, ?, ?, '2027-01-01T00:00:00Z')")
    .run(JSON.stringify([{ kind: "written", text: "What would you change?" }]), GM, NOW, NOW, NOW);
  world.database.prepare("INSERT INTO survey_recipients (campaign_id, member_id, invited_at) VALUES ('sopen001', ?, ?)").run(RAIDER, NOW);
  world.database.prepare("INSERT INTO survey_answers (campaign_id, member_id, answers, answered_at, updated_at) VALUES ('sopen001', ?, ?, ?, ?)").run(RAIDER, JSON.stringify(["Ragnaros pulls take too long, said Rae"]), NOW, NOW);

  const text = JSON.stringify(await world.gm({ action: "view", campaign: "sopen001" }));

  assert.doesNotMatch(text, /Ragnaros|said Rae/u);
  assert.equal((await world.gm({ action: "view", campaign: "sopen001" })).survey?.answered, 1);
  assert.match((await world.gm({ action: "view", campaign: "nosuchid1" })).error ?? "", /No survey has that id/u);
});

test("an edit changes only what it names, so make that Amber only keeps the title and the questions across DM turns", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const first = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(first);
  const named = await world.gm({ action: "edit", campaign: "monthly", version: first.version, title: "Raid night check-in" });

  assert.equal(named.outcome, "saved");
  assert.equal(named.survey?.version, first.version + 1);
  const narrowed = await world.gm({ action: "edit", campaign: first.id, version: named.survey?.version ?? 0, audience: "amber" });

  assert.equal(narrowed.outcome, "saved");
  assert.equal(narrowed.survey?.title, "Raid night check-in");
  assert.equal(narrowed.survey?.audience, "amber");
  assert.equal(narrowed.survey?.audienceLabel, "Amber crew");
  assert.deepEqual(narrowed.survey?.questions, first.questions);
  assert.equal(narrowed.survey?.eligibleMembers, 1, "only Amber Ann: the member who left and the one who turned surveys off are not in it");
  world.nothingSent();
});

test("the questions of the tool pass the same checks as the question form, and a bad list saves nothing", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);

  const questions = [
    { kind: "rating", text: "Our raid time is **well** used @everyone" },
    { kind: "choice", text: "Which night suits you?", options: ["Tue", "Wed", "Thu"] },
    { kind: "written", text: "Anything else?" },
  ];

  const saved = await world.gm({ action: "edit", campaign: "monthly", version: draft.version, questions });
  const lines = parseQuestionLines(["rating: Our raid time is **well** used @everyone", "choice: Which night suits you? | Tue | Wed | Thu", "written: Anything else?"]);

  assert.equal(saved.outcome, "saved");
  assert.ok(lines.ok);
  assert.deepEqual(saved.survey?.questions, lines.value, "the form and the tool save the same questions");
  assert.deepEqual(saved.survey?.questions[0], { kind: "rating", text: "Our raid time is well used everyone" });

  const version = saved.survey?.version ?? 0;

  const bad: readonly Args[] = [
    { questions: [{ kind: "choice", text: "Night?", options: ["Tue", "tue"] }] },
    { questions: [{ kind: "choice", text: "Night?", options: ["Tue", "x".repeat(31)] }] },
    { questions: [{ kind: "rating", text: "x".repeat(101) }] },
    { questions: [{ kind: "rating", text: " @<>* " }] },
    { title: "" },
    { title: "x".repeat(81) },
    { audience: "AMBER" },
  ];

  for (const edit of bad) {
    const refused = await world.gm({ action: "edit", campaign: "monthly", version, ...edit });

    assert.ok(refused.error, JSON.stringify(edit));
    assert.equal(refused.outcome, undefined);
  }

  const problems = await world.gm({ action: "edit", campaign: "monthly", version, questions: [{ kind: "choice", text: "Night?", options: ["Tue", "tue"] }, { kind: "rating", text: " " }] });

  assert.match(problems.error ?? "", /Question 1: Each option must be different\. Question 2: Write the question\. Nothing was saved\./u);
  assert.equal((await world.gm({ action: "view", campaign: "monthly" })).survey?.version, version, "no refused edit changed the draft");
  world.nothingSent();
});

test("a stale version, a sent survey and a missing survey change nothing, and the answer shows what the survey is now", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);
  assert.equal((await world.gm({ action: "edit", campaign: "monthly", version: draft.version, title: "First" })).outcome, "saved");
  const stale = await world.gm({ action: "edit", campaign: "monthly", version: draft.version, title: "Second", audience: "raider" });

  assert.match(stale.error ?? "", /changed since you read it/u);
  assert.equal(stale.survey?.title, "First");
  assert.equal(stale.survey?.audience, "all");

  for (const action of ["skip", "restore", "preview"]) assert.ok((await world.gm({ action, campaign: "monthly", version: draft.version })).error, action);
  assert.equal((await world.gm({ action: "edit", campaign: "nosuchid1", version: 1, title: "x" })).error, "No survey has that id. Nothing was saved.");

  world.database.prepare("UPDATE survey_campaigns SET state = 'open', sent_at = ?, expires_at = '2027-01-01T00:00:00.000Z' WHERE id = 'm202612'").run(NOW);
  const sentDraft = await world.gm({ action: "edit", campaign: "monthly", version: draft.version + 1, title: "Late" });

  assert.match(sentDraft.error ?? "", /not a draft anymore/u);
  assert.equal(sentDraft.survey?.title, "First");
  assert.equal((await world.gm({ action: "skip", campaign: "monthly", version: draft.version + 1 })).error?.includes("already sent"), true);
});

test("start makes an on-demand draft, reuses an untouched one, and stops at five waiting drafts", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const started = await world.gm({ action: "start" });

  assert.equal(started.outcome, "draft");
  assert.equal(started.survey?.title, "Quick survey");
  assert.equal(started.survey?.state, "draft");
  assert.equal((await world.gm({ action: "start" })).survey?.id, started.survey?.id, "an untouched draft is not doubled");

  for (let made = 1; made < 5; made += 1) {
    const draft = (await world.gm({ action: "start" })).survey;

    assert.ok(draft);
    await world.gm({ action: "edit", campaign: draft.id, version: draft.version, title: `Survey ${made}` });
  }

  const fifth = (await world.gm({ action: "view" })).surveys?.filter(item => item.state === "draft" && item.id !== "m202612") ?? [];

  assert.equal(fifth.length, 4);
  const draft = (await world.gm({ action: "start" })).survey;

  assert.ok(draft);
  await world.gm({ action: "edit", campaign: draft.id, version: draft.version, title: "Fifth" });
  assert.match((await world.gm({ action: "start" })).error ?? "", /Five drafts are waiting/u);
  const page = await world.gm({ action: "view" });

  assert.equal(page.surveys?.filter(item => item.id !== "m202612").length, 5);
  assert.ok(page.surveys?.some(item => item.title === "Fifth"));
  world.nothingSent();
});

test("view finds a skipped survey by title on a later page and restore brings it back", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const insert = world.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, state, version, created_by, created_at, updated_at) VALUES (?, 'on_demand', '2026-12', ?, ?, 'skipped', 2, ?, ?, ?)");

  for (let i = 0; i < 6; i += 1) insert.run(`s000000${i}`, `Raid night ${i}`, JSON.stringify([{ kind: "written", text: "Anything?" }]), GM, NOW, NOW);
  const first = await world.gm({ action: "view" });

  assert.equal(first.nextPage, 2);
  const last = await world.gm({ action: "view", page: first.nextPage });
  const skipped = last.surveys?.find(item => item.title === "Raid night 5");

  assert.ok(skipped);
  assert.equal(last.nextPage, null);
  assert.equal((await world.gm({ action: "restore", campaign: skipped.id, version: skipped.version })).outcome, "restored");
  world.nothingSent();
});

test("view flags a draft whose title also belongs to a skipped survey on another page", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const insert = world.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, state, version, created_by, created_at, updated_at) VALUES (?, 'on_demand', '2026-12', ?, ?, ?, 2, ?, ?, ?)");

  for (let i = 0; i < 6; i += 1) insert.run(`s000000${i}`, i === 5 ? "RAID NIGHT 0" : `Raid night ${i}`, JSON.stringify([{ kind: "written", text: "Anything?" }]), i === 5 ? "skipped" : "draft", GM, NOW, NOW);
  const first = await world.gm({ action: "view" });
  const last = await world.gm({ action: "view", page: 2 });

  assert.equal(first.surveys?.find(item => item.title === "Raid night 0")?.["duplicateTitle"], true);
  assert.equal(first.surveys?.find(item => item.title === "Raid night 1")?.["duplicateTitle"], false);
  assert.equal(last.surveys?.[0]?.["duplicateTitle"], true);
  world.nothingSent();
});

test("skip and restore follow the survey controls: a skipped monthly draft comes back, an old month does not", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);
  const skipped = await world.gm({ action: "skip", campaign: "monthly", version: draft.version });

  assert.equal(skipped.outcome, "skipped");
  assert.equal(skipped.survey?.state, "skipped");
  assert.equal((await world.gm({ action: "edit", campaign: "monthly", version: skipped.survey?.version ?? 0, title: "Nope" })).error?.includes("not a draft anymore"), true);
  assert.equal((await world.gm({ action: "preview", campaign: "monthly", version: skipped.survey?.version ?? 0 })).error?.includes("no preview"), true);
  const restored = await world.gm({ action: "restore", campaign: "monthly", version: skipped.survey?.version ?? 0 });

  assert.equal(restored.outcome, "restored");
  assert.equal(restored.survey?.state, "draft");

  world.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, state, version, created_by, created_at, updated_at) VALUES ('m202611', 'monthly', '2026-11', 'November survey', ?, 'skipped', 2, 'bot', ?, ?)").run(JSON.stringify([{ kind: "written", text: "Anything?" }]), NOW, NOW);
  assert.match((await world.gm({ action: "restore", campaign: "m202611", version: 2 })).error ?? "", /That month is over/u);
  world.nothingSent();
});

test("the preview is the signed recipient list in the DM: every name, paging, and a Send that works only for the GM on that list", async t => {
  const world = await opened(70);

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);
  const result = await world.gm({ action: "preview", campaign: "monthly", version: draft.version });

  assert.equal(result.outcome, "preview_posted");
  assert.equal(result.eligibleMembers, 74);
  assert.doesNotMatch(JSON.stringify(result), /Thunderhoof|Gina|Rae/u, "the model gets a count, not the names");
  assert.equal(world.posts.length, 1);
  assert.equal(world.posts[0]?.channel, DM, "the preview is in the DM of the request");
  assert.deepEqual(world.posts[0]?.body.allowed_mentions.parse, []);
  assert.match(world.posts[0]?.body.nonce ?? "", /^[0-9a-f]{24}$/u);
  assert.equal(world.posts[0]?.body.enforce_nonce, true);

  const pages = [world.posts[0]?.body.content ?? ""];
  const first = world.posts[0]?.body.components?.[0]?.components.map(button => button.label);

  assert.deepEqual(first, ["Next page", "Back to the draft"]);
  assert.match(pages[0] ?? "", /Page 1 of 2/u);
  const second = await world.press("Next page");

  pages.push(second.content ?? "");
  assert.match(second.content ?? "", /Page 2 of 2/u);
  world.posts.push({ channel: DM, body: { content: second.content ?? "", components: second.components ?? [], allowed_mentions: { parse: [] } } });
  const shown = pages.join("\n");

  for (const name of ["Gina", "Omar", "Rae", "Amber Ann", ...Array.from({ length: 70 }, (_unused, index) => `Raider Number ${index} Thunderhoof`)]) assert.ok(shown.includes(name), `${name} is on a page`);

  for (const name of ["Gone", "Opt Out"]) assert.ok(!shown.includes(name), `${name} is not eligible`);
  assert.deepEqual(second.components?.map(row => row.components.map(button => button.label)), [["Send to 74", "Back to the draft"]]);
  world.nothingSent();

  assert.match((await world.press("Send to", RAIDER)).content ?? "", /Only the Guild Master/u);
  world.nothingSent();

  assert.match((await world.press("Send to")).content ?? "", /Approved for 74 members/u);
  assert.equal(world.count("SELECT COUNT(*) AS n FROM survey_recipients"), 74);
  assert.equal(world.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'survey-invite:%'"), 25, "the first batch of invites; the rest follow on the tick");
  assert.match((await world.press("Send to")).content ?? "", /not a draft anymore\.\n\nOpen\./u);
  assert.equal(world.count("SELECT COUNT(*) AS n FROM survey_recipients"), 74);
});

test("a preview card goes stale when the draft changes, so an old Send sends nothing", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);
  await world.gm({ action: "preview", campaign: "monthly", version: draft.version });
  assert.equal((await world.gm({ action: "edit", campaign: "monthly", version: draft.version, audience: "amber" })).outcome, "saved");
  assert.match((await world.press("Send to")).content ?? "", /out of date/u);
  world.nothingSent();

  assert.match((await world.gm({ action: "preview", campaign: "monthly", version: draft.version })).error ?? "", /changed since you read it/u);
  assert.equal(world.posts.length, 1, "a stale preview request posts nothing");
});

test("bad survey calls keep the draft unchanged and the tick queues no invitations", async t => {
  const world = await opened();

  t.after(() => world.database.close());

  for (const args of [{}, { action: "toString" }, { action: "view", extra: 1 }, { action: "start", campaign: "monthly" }, { action: "edit", campaign: "monthly", title: "No version" }, { action: "edit", campaign: "monthly", version: 0, title: "x" }, { action: "edit", campaign: "MONTHLY", version: 1, title: "x" }, { action: "edit", campaign: "monthly", version: 1.5, title: "x" }, { action: "skip", campaign: "monthly" }, { action: "preview", version: 1 }]) {
    assert.ok((await world.gm(args)).error, JSON.stringify(args));
  }

  assert.equal((await world.gm({ action: "view", campaign: "monthly" })).survey?.version, 1);
  world.nothingSent();

  const properties = JSON.stringify((effectTools(world.env, surveyTools(world.env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: GM, requestId: "70000000000000001", channelId: DM, now: NOW })))[0]?.definition.function.parameters);

  assert.doesNotMatch(properties, /confirm|send/iu, "the schema has no send or confirm field");
  await runEffect(world.env, runSurveys(world.env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  world.nothingSent();
});

test("a guild channel, a member who is not the GM, and a GM who left are refused, and nothing changes", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;

  assert.ok(draft);
  const before = JSON.stringify(world.database.prepare("SELECT id, title, audience, questions, state, version FROM survey_campaigns ORDER BY id").all());

  const actions: readonly Args[] = [
    { action: "view" }, { action: "start" }, { action: "edit", campaign: "monthly", version: draft.version, title: "Hijack" },
    { action: "skip", campaign: "monthly", version: draft.version }, { action: "restore", campaign: "monthly", version: draft.version }, { action: "preview", campaign: "monthly", version: draft.version },
  ];

  for (const args of actions) {
    assert.match((await world.call(GM, OFFICER_DM, args)).error ?? "", /only in a private DM/u);
    assert.match((await world.call(GM, GUILD_CHANNEL, args)).error ?? "", /only in a private DM/u, `a guild channel: ${JSON.stringify(args)}`);
    assert.match((await world.call(OFFICER, OFFICER_DM, args)).error ?? "", /Only the Guild Master/u, `an officer: ${JSON.stringify(args)}`);
    assert.match((await world.call(RAIDER, OFFICER_DM, args)).error ?? "", /Only the Guild Master/u, `a raider: ${JSON.stringify(args)}`);
  }

  world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, GM);

  for (const args of actions) assert.match((await world.gm(args)).error ?? "", /Only the Guild Master/u, `a GM who left: ${JSON.stringify(args)}`);
  assert.equal(JSON.stringify(world.database.prepare("SELECT id, title, audience, questions, state, version FROM survey_campaigns ORDER BY id").all()), before);
  assert.equal(world.posts.length, 0);
  world.nothingSent();
});

test("a GM who was demoted to officer is refused at once", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  assert.equal((await world.gm({ action: "view" })).surveys?.length, 1);
  world.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(GM);
  assert.match((await world.gm({ action: "view" })).error ?? "", /Only the Guild Master/u);
});

test("chat restore refuses when 5 on-demand drafts already exist and still allows untouched draft reuse", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
  const insert = world.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at) VALUES (?, 'on_demand', '2026-12', ?, ?, 'all', ?, ?, ?, ?, ?)");

  for (let i = 1; i <= 4; i += 1) insert.run(`s000000${i}`, `Draft ${i}`, q, "draft", 2, GM, `2026-12-1${i}T12:00:00.000Z`, NOW);
  insert.run("s0000005", "Quick survey", q, "draft", 1, GM, "2026-12-15T12:00:00.000Z", NOW);
  insert.run("s0000006", "Skipped 6", q, "skipped", 2, GM, "2026-12-16T12:00:00.000Z", NOW);

  const refused = await world.gm({ action: "restore", campaign: "s0000006", version: 2 });
  assert.match(refused.error ?? "", /Five drafts are waiting already/u);
  assert.equal(world.database.prepare("SELECT state FROM survey_campaigns WHERE id = 's0000006'").get()?.["state"], "skipped");

  const reused = await world.gm({ action: "start" });
  assert.equal(reused.outcome, "draft");
  assert.equal(reused.survey?.id, "s0000005");
});

test("chat preview reads recipients once and still refuses approval after a roster change", async t => {
  const world = await opened();

  t.after(() => world.database.close());
  const draft = (await world.gm({ action: "view", campaign: "monthly" })).survey;
  assert.ok(draft);

  let recipientReads = 0;
  const originalPrepare = world.env.DB.prepare.bind(world.env.DB);
  world.env.DB.prepare = query => {
    if (query.includes("FROM members") && query.includes("survey_optout = 0")) recipientReads += 1;

    return originalPrepare(query);
  };

  const previewed = await world.gm({ action: "preview", campaign: "monthly", version: draft.version });
  assert.equal(previewed.outcome, "preview_posted");
  assert.equal(previewed.eligibleMembers, 4);
  assert.equal(previewed.survey?.eligibleMembers, 4);
  assert.equal(recipientReads, 1);

  world.database.prepare("UPDATE members SET survey_optout = 1 WHERE id = ?").run(AMBER);
  const changed = await world.press("Send to");
  assert.match(changed.content ?? "", /not the one you looked at/u);
  world.nothingSent();
});
