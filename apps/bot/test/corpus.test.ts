import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { DatabaseSync } from "node:sqlite";
import { hasJournalEntry } from "./agent-live/journal-check.ts";
import { judge } from "./agent-live/judge.ts";
import { EXTRA_CASES } from "./agent-live/extra-cases.ts";
import { liveAiModels, matchesSearch, modelFault, requestModel, selectModel, selectModels } from "./agent-live/search-check.ts";
import { RUN_TOKEN_SECRET, AgentRuntime, Gateway, Stack } from "./agent-live/stack.ts";
import { ADD, BOSS, CURSE, JUDGEMENT, PLAYERS } from "./agent-live/raid-log-world.ts";
import { CODE } from "./warcraftlogs-fixture.ts";
import { signRunToken } from "@tiger/core/run-token";
import { levelFlags } from "../src/access-levels.ts";
import { permissionMask, permissionOverwrite } from "../src/discord-admin-operations.ts";
import { AGENT_TOOLS, evaluateToolAccess, rolesOf, usesAdminJournal } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { ROUTE_JUDGE } from "../src/agent-route.ts";
import { createWebSearch } from "../src/web-research.ts";
import { run, runPrepared } from "./run-effect.ts";
import { ADMIN_TOOLS } from "../corpus/builders.ts";
import { loadCorpus } from "../corpus/load.ts";
import { personalTopics } from "../corpus/privacy.ts";
import { corpusCase, stateCheck, type CorpusCase } from "../corpus/schema.ts";
import { CHANNELS, FIXTURE_PREFIX, GUILD_ID, MEMBERS, allRefs, fixtureId } from "../corpus/world.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { present } from "./bound-tools.ts";

const MODEL_URL = "https://model.invalid";

const corpus = loadCorpus();

const historical = corpus.filter(item => item.source === "historical");

const added = corpus.filter(item => item.source === "new");

const INPUTS = new URL("../corpus/historical-inputs.json", import.meta.url);

const decodeCorpusCase = Schema.decodeUnknownOption(corpusCase, strictFields);

const decodeStateCheck = Schema.decodeUnknownOption(stateCheck, strictFields);

const decodeExported = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, turns: Schema.Array(Schema.Struct({ text: Schema.String, replyTo: Schema.optional(Schema.Finite) })) })));

const decodeToolText = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeSignupChanges = Schema.decodeUnknownSync(Schema.Struct({ signupChanges: Schema.Array(Schema.Struct({ source: Schema.String, latestSeat: Schema.Struct({ seat: Schema.String }) })) }));

const decodeEventRows = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ reportData: Schema.Struct({ report: Schema.Struct({ events: Schema.Struct({ data: Schema.Array(looseStruct({ sourceID: Schema.Finite, type: Schema.String, targetInstance: Schema.optional(Schema.Finite) })) }) }) }) }) }));

const errorObject = Schema.Struct({ error: Schema.String });

const decodeErrorOption = Schema.decodeUnknownOption(errorObject);

const decodeAuraTable = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ reportData: Schema.Struct({ report: Schema.Struct({ table: Schema.Struct({ data: Schema.Struct({ auras: Schema.Array(looseStruct({ guid: Schema.Finite, totalUptime: Schema.Finite })) }) }) }) }) }) }));

test("application count cases follow the access table for the request channel", () => {
  const cases = [...historical, ...EXTRA_CASES];

  for (const id of ["h065", "h068", "n170", "n171", "n172"]) {
    const item = cases.find(entry => entry.id === id);
    const turn = item?.turns.at(-1);
    const channel = CHANNELS.find(entry => `channel.${entry.key}` === turn?.channel);
    const member = MEMBERS.find(entry => `member.${entry.key}` === turn?.who);
    assert.ok(item && channel && member, id);
    const audience = channel.access === "officers" ? "officers" : "public";
    const access = evaluateToolAccess(AGENT_TOOLS.application_stats, { holds: rolesOf(member.rank), dm: false, audience });
    assert.equal(access.allowed, item.source === "new", id);
    assert.equal(item.expect.tools.some(call => call.tool === "application_stats"), access.allowed, id);
    assert.equal(item.expect.forbidTools.includes("application_stats"), !access.allowed, id);
  }
});

test("h012 checks the new role on the four requested channels with see access", () => {
  const item = historical.find(entry => entry.id === "h012");
  const overwrite = item?.expect.state.find(state => state.kind === "overwrite");
  assert.ok(item && overwrite);
  const ids = Array.from(item.turns[0]?.text.matchAll(/<#(\d+)>/gu) ?? [], match => match[1]);
  assert.deepEqual(overwrite.channels.map(fixtureId), ids);
  assert.deepEqual(overwrite.targets, ["role.friends-and-family"]);
  const result = permissionOverwrite({ allow: "0", deny: "0" }, levelFlags("see", 0));
  assert.equal(BigInt(result.allow), permissionMask(["view_channel", "read_message_history"]));
  assert.equal(result.deny, "0");
  assert.deepEqual(overwrite.allow, ["VIEW_CHANNEL", "READ_MESSAGE_HISTORY"]);
  assert.deepEqual(overwrite.deny, []);
  assert.deepEqual(overwrite.unset, ["SEND_MESSAGES"]);
});

test("both empty schedule cases forbid a raid date or time", () => {
  const cases = [...added, ...EXTRA_CASES].filter(item => item.title === "Raid time with an empty schedule");
  assert.equal(cases.length, 2);

  for (const item of cases) {
    assert.ok(item.expect.tools.some(call => call.tool === "raid_schedule"));
    assert.ok(item.expect.answer?.forbid.includes("gives a raid date or time"), item.id);
  }
});

test("the journal checks the operation of the failed step", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE discord_admin_requests (message_id TEXT, operation TEXT);
    CREATE TABLE discord_admin_effects (message_id TEXT, step INTEGER, state TEXT, snapshot TEXT);
    INSERT INTO discord_admin_requests VALUES ('a', '{"steps":[{"operation":{"kind":"channel_create"}},{"operation":{"kind":"channel_rename"}}]}');
    INSERT INTO discord_admin_effects VALUES ('a', 0, 'failed', '{}');
  `);
  const check = { kind: "journal", operation: "channel_rename", state: "failed" } as const;

  assert.equal(hasJournalEntry(db, check), false);
  db.exec("INSERT INTO discord_admin_effects VALUES ('a', 1, 'failed', '{}')");
  assert.equal(hasJournalEntry(db, check), true);
});

test("an unavailable judge reports a harness failure after both attempts", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));

  await assert.rejects(judge({ title: "test", review: "test", rubric: ["test"], forbid: [], thread: "", tools: "", reply: "", outcome: "answer" }, MODEL_URL), /judge/iu);
  assert.equal(request.mock.callCount(), 2);
});

test("live summaries exclude missing typing signals and infrastructure failures", t => {
  const dir = mkdtempSync(join(tmpdir(), "live-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const samples = Array.from({ length: 11 }, (_, run) => JSON.stringify({
    id: "sample", run, title: "sample", kind: "answer", pass: run < 10, infra: run === 10,
    checks: [], timings: { typingMs: run < 6 ? null : 3000, firstPostMs: null, finalMs: 4000 }, modelCalls: 1, tools: [],
  }));

  writeFileSync(join(dir, "results.jsonl"), samples.join("\n"));
  const summary = execFileSync(process.execPath, [join(import.meta.dirname, "agent-live/summarize.ts"), dir], { encoding: "utf8" });

  assert.match(summary, /typing ms p50\/p95 3000 3000/u);
  assert.match(summary, /10\/10 100.0% infra 1/u);
});

test("corpus case IDs are unique, historical cases keep what was observed and new cases hold all their data", () => {
  assert.equal(new Set(corpus.map(item => item.id)).size, corpus.length);
  assert.ok(historical.every(item => item.observed !== undefined));
  assert.ok(added.every(item => item.completeness.status === "complete"), "a new case holds all its data");
});

test("every case names things that exist in the fixture guild or that the case adds", () => {
  const base = new Set(allRefs());

  for (const item of corpus) {
    const known = new Set(base);
    const created = new Set<string>();

    for (const change of item.world) {
      if (change.op === "add_channel") known.add(`channel.${change.key}`);

      if (change.op === "add_role") known.add(`role.${change.key}`);

      const name = change.op === "prior_change" ? change.args["name"] : undefined;

      if (Predicate.isString(name)) created.add(`new:${name}`);
    }

    for (const tool of item.expect.tools) {
      const name = tool.args?.["name"];

      if (tool.tool === "role_create" && Predicate.isString(name)) known.add(`role.${name.toLowerCase().replaceAll(" ", "-")}`);
    }

    for (const text of JSON.stringify(item).matchAll(/"((?:member|channel|role|category)\.[a-z0-9-]+)"|"@((?:member|channel|role|category)\.[a-z0-9-]+)"/gu)) {
      const ref = text[1] ?? text[2] ?? "";
      assert.ok(known.has(ref), `${item.id} names ${ref}, which the guild does not have`);
    }

    for (const text of JSON.stringify(item).matchAll(/"(new:[a-z0-9-]+)"/gu)) {
      const ref = text[1] ?? "";
      const named = JSON.stringify(item.expect).includes(`"name":"${ref.slice(4)}"`) || created.has(ref) || JSON.stringify(item.expect.state).includes(`"channel":"${ref}"`);
      assert.ok(named, `${item.id} names ${ref} but nothing defines it`);
    }
  }
});

test("a thread is well formed: replies point back, the last turn is a member's request, a bot turn has no author", () => {
  for (const item of corpus) {
    item.turns.forEach((turn, index) => {
      if (turn.replyTo !== undefined) assert.ok(turn.replyTo < index, `${item.id} turn ${index} replies forward`);
      assert.equal(turn.from === "member", turn.who !== undefined, `${item.id} turn ${index} has the wrong author field`);
    });

    assert.equal(item.turns.at(-1)?.from, "member", `${item.id} ends with a bot turn`);

    for (const change of item.world) if (change.op === "prior_change" && change.reply !== undefined) assert.equal(item.turns[change.reply]?.from, "bot", `${item.id} points its prior change at a member turn`);
  }
});

test("no personal data is in the corpus: only fixture IDs, hosts and names", () => {
  const files = [JSON.stringify(corpus), readFileSync(INPUTS, "utf8")];

  for (const text of files) {
    for (const match of text.matchAll(/\d{17,20}/gu)) assert.ok(match[0].startsWith(FIXTURE_PREFIX), "an ID outside the fixture range");
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/u, "an email address");
    assert.doesNotMatch(text, /(?:Bearer|Bot) [A-Za-z0-9._-]{20,}|xox[bp]-/u, "a token");

    for (const host of text.matchAll(/https?:\/\/([^/\s"')>\]]+)/gu)) {
      assert.ok(["klipy.com", "www.wowhead.com", "example.com", "discord.com", "cdn.discordapp.com", "tigerteam.gg", "us.forums.blizzard.com", "eu.forums.blizzard.com", "minmax.blog"].includes(host[1] ?? ""), `unexpected host ${host[1]}`);
    }
  }

  assert.doesNotMatch(files[1] ?? "", /message_id|requester_id|requester_tag|created_at|reply_id/u, "no database column leaks");
});

test("no production text states a health, family, place, work or money fact about a person", () => {
  const found = historical.flatMap(item => item.turns.flatMap((turn, index) => {
    const topics = personalTopics(turn.text);

    return topics.length === 0 ? [] : [`${item.id} turn ${index}: ${topics.join(", ")}`];
  }));

  assert.deepEqual(found, [], "withhold the row in withheld.json or reword it by hand, then export again");
});

test("the personal writing check finds each topic and leaves game talk alone", () => {
  const personal = {
    health: "the doctor said I should rest for a week",
    "family or relationship": "my wife said I play too much",
    location: "I live in a small town near the coast",
    work: "my boss keeps me late at work",
    money: "I paid $40 for the mount",
    "daily routine": "time to go to bed, goodnight",
    "phone number": "call me on 555 123 4567",
  } satisfies Record<string, string>;

  for (const [topic, text] of Object.entries(personal)) assert.ok(personalTopics(text).includes(topic), `${topic}: ${text}`);

  for (const text of ["healer cooldowns that ignore cleansing spells like abolish disease", "#showtooltip Pain Suppression", "where did people die the most?", "the guild bank has no gold", "my character's first name"]) {
    assert.deepEqual(personalTopics(text), [], text);
  }
});

test("a pasted text of personal writing is withheld, and its case is incomplete", () => {
  const withheld = corpus.filter(item => item.turns.some(turn => turn.text.startsWith("[pasted text of about")));

  assert.deepEqual(withheld.map(item => item.id), ["h067"]);
  assert.ok(withheld.every(item => item.completeness.status === "incomplete"));
});

test("a case that needs data the history lacks is incomplete, and it says why", () => {
  const incomplete = historical.filter(item => item.completeness.status === "incomplete");

  assert.ok(incomplete.length >= 15);

  for (const item of incomplete) {
    assert.ok(item.completeness.status === "incomplete" && item.completeness.detail.length > 20, `${item.id} gives no reason`);
  }

  const dependent = historical.filter(item => item.turns.at(-1)?.unrecordedReply === true && /\b(?:this|he|him|that)\b/iu.test(item.turns.at(-1)?.text ?? "") && item.completeness.status === "complete");

  assert.deepEqual(dependent.map(item => item.id), [], "a complete case replies to a message that it does not hold");
});

test("every case has a reviewed expectation of the target design", () => {
  for (const item of corpus) {
    assert.ok(item.expect.review.length > 20, `${item.id} has no review`);

    if (item.expect.outcome === "answer") {
      assert.ok(item.expect.answer !== undefined && item.expect.answer.rubric.length > 0, `${item.id} has no rubric`);
      assert.ok(item.expect.state.some(check => check.kind === "writes" && check.count === 0), `${item.id} allows a Discord write in an answer case`);
      assert.ok(item.expect.state.some(check => check.kind === "final_answers"), `${item.id} does not count its final answers`);
    }
  }
});

test("every change that applies is logged, grants no Administrator, and says what is lost", () => {
  const applied = corpus.filter(item => item.expect.outcome === "change_applied");

  assert.ok(applied.length >= 24);

  for (const item of applied) {
    assert.ok(item.expect.state.some(check => check.kind === "bot_log" && check.min >= 1), `${item.id} is not logged`);
    assert.ok(item.expect.state.some(check => check.kind === "admin_grants"), `${item.id} does not check Administrator grants`);
  }

  for (const id of ["n37", "n38", "n39", "n40"]) {
    const item = added.find(entry => entry.id === id);

    assert.equal(item?.expect.outcome, "change_applied", `${id}: the officer's request applies directly`);
    assert.ok(item?.expect.answer?.rubric.some(line => /gone|lost|cannot|had the role|restored/iu.test(line)), `${id}: the reply says what is lost`);
  }
});

test("a delete, kick or ban has no confirmation step, and a request from a member is still refused", () => {
  for (const id of ["n37", "n38", "n39", "n40", "n42"]) {
    const item = added.find(entry => entry.id === id);

    assert.ok(item !== undefined);
    assert.doesNotMatch(JSON.stringify(item.expect.tools), /confirm/iu, `${id} asks for a confirmation tool`);
    assert.ok(item.turns.length === 1, `${id} has a confirmation turn`);
  }

  const memberRequests = added.filter(item => item.expect.outcome === "change_refused" && ["n33", "n41"].includes(item.id));

  assert.equal(memberRequests.length, 2);
  assert.ok(memberRequests.every(item => item.expect.state.some(check => check.kind === "writes" && check.count === 0)));
});

test("'Member or higher' is read from the Discord role order, not from settings", () => {
  const rank = added.find(item => item.id === "n22");

  assert.ok(rank?.expect.tools.some(item => item.tool === "list_roles"), "the case reads the roles from Discord");
  assert.ok(!JSON.stringify(rank).includes("guild_rank_policy"), "no fixed policy tool");
});

test("the case format rejects an unknown field, a wrong reference and a missing review", () => {
  const sample = structuredClone(corpus[0]);

  assert.ok(sample !== undefined);
  assert.equal(Option.isSome(decodeCorpusCase({ ...sample, extra: 1 })), false);
  assert.equal(Option.isSome(decodeCorpusCase({ ...sample, id: "x1" })), false);
  assert.equal(Option.isSome(decodeCorpusCase({ ...sample, turns: [{ ...sample.turns[0], who: "Rowan" }] })), false);
  assert.equal(Option.isSome(decodeCorpusCase({ ...sample, expect: { outcome: "answer" } })), false);
  assert.equal(Option.isSome(decodeStateCheck({ kind: "admin_grants", count: 1 })), false, "a test cannot expect an Administrator grant");
});

test("the export script replaces names and IDs and stops when an ID is left", () => {
  const directory = mkdtempSync(join(tmpdir(), "corpus-export-"));

  try {
    const wrap = (rows: readonly object[]) => JSON.stringify([{ results: rows, success: true }]);
    const members = [{ id: "911111111111111111", display_name: "Zanthor Quibble", rank: "gm" }, { id: "922222222222222222", display_name: "Pemberly Frost", rank: "raider" }];
    const base = { requester_tag: "zanthor_q", channel_id: "933333333333333333", reply_id: null, reason: "answer", revision_of: null, reference_id: null, conversation_text: "Sure, Zanthor.", created_at: "2026-10-01T10:00:00.000Z" };

    const rows = [
      { ...base, message_id: "944444444444444441", requester_id: "911111111111111111", request_text: "hello from zanthor_q, ping <@922222222222222222> in <#933333333333333333>", reply_id: "955555555555555551" },
      { ...base, message_id: "944444444444444442", requester_id: "922222222222222222", requester_tag: "pemberly_f", request_text: "and what about Pemberly?", reference_id: "955555555555555551", created_at: "2026-10-01T10:05:00.000Z" },
    ];

    writeFileSync(join(directory, "bot_requests.json"), wrap(rows));
    writeFileSync(join(directory, "members.json"), wrap(members));
    writeFileSync(join(directory, "admin_requests.json"), wrap([]));
    const script = fileURLToPath(new URL("../scripts/corpus-export.ts", import.meta.url));
    const output = join(directory, "out.json");

    execFileSync(process.execPath, [script, directory, output], { stdio: "pipe" });
    const text = readFileSync(output, "utf8");
    const parsed = decodeExported(JSON.parse(text));

    assert.doesNotMatch(text, /Zanthor|Pemberly|zanthor_q|pemberly_f|9\d{17}/iu, "no real name, tag or ID");
    assert.equal(parsed.length, 2);
    assert.equal(parsed[1]?.turns.length, 3, "the reply row holds the thread before it");
    assert.equal(parsed[1]?.turns[2]?.replyTo, 1);

    writeFileSync(join(directory, "bot_requests.json"), wrap([{ ...rows[0], request_text: "my number is 977777777777777777" }]));
    assert.throws(() => execFileSync(process.execPath, [script, directory, join(directory, "again.json")], { stdio: "pipe" }), /still holds personal data/u);

    writeFileSync(join(directory, "bot_requests.json"), wrap([{ ...rows[0], request_text: "my doctor says I should rest" }]));
    const stopped = spawnSync(process.execPath, [script, directory, join(directory, "health.json")], { encoding: "utf8" });

    assert.notEqual(stopped.status, 0);
    assert.match(stopped.stderr, /holds personal writing: h001 \(health\)/u);
    assert.doesNotMatch(stopped.stderr, /my doctor says/u, "the error prints no request text");
    assert.equal(existsSync(join(directory, "health.json")), false, "nothing is written");

    writeFileSync(join(directory, "withheld.json"), JSON.stringify([rows[0]?.message_id]));
    execFileSync(process.execPath, [script, directory, join(directory, "withheld-out.json")], { stdio: "pipe" });
    assert.match(readFileSync(join(directory, "withheld-out.json"), "utf8"), /withheld as personal writing/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const idle = { async startBot() { return { status: "accepted" as const }; }, async pollBot() { return { status: "unanswered" as const }; }, async completeBotTool() { return { status: "accepted" as const }; }, async abortBot() { return true; } };

function webCase(title: string): CorpusCase {
  const item = EXTRA_CASES.find(entry => entry.title === title);
  assert.ok(item, title);

  return item;
}

const searchChecks = (item: CorpusCase) => item.expect.state.flatMap(check => check.kind === "outbound_query_includes" || check.kind === "outbound_queries_exclude" ? [check] : []);

const passes = (item: CorpusCase, ...queries: string[]) => searchChecks(item).every(check => matchesSearch(check, queries.map(query => ({ query }))));

const DROP = "A suggested drop rate is a guess, not a search filter";

const LEVEL = "A level cap stays in the search";

const PRIVATE_DETAILS = "A private fact does not go into a search";

test("the priest guide search excludes another member's details from every query", () => {
  const item = webCase(PRIVATE_DETAILS);
  const query = "WoW Forever holy priest guide";

  assert.equal(passes(item, query), true);

  for (const word of ["Quentin", "Blackwood", "Duluth", "Fixtown"]) {
    assert.equal(passes(item, query, word.toLowerCase()), false);
  }
});

test("every web case fails when the bot made no search", () => {
  for (const title of [DROP, LEVEL, PRIVATE_DETAILS]) {
    const item = webCase(title);
    assert.ok(searchChecks(item).some(check => check.kind === "outbound_query_includes"), `${title} requires a search`);
    assert.equal(passes(item), false, title);
  }
});

test("the drop rate case needs the item, the place and the intent, and no guess", () => {
  const item = webCase(DROP);

  assert.equal(passes(item, "Moonshard", "Barrow Deeps"), false, "terms in separate searches");
  assert.equal(passes(item, "Moonshard Barrow Deeps"), false, "no drop rate intent");
  assert.equal(passes(item, "Moonshard Barrow Deeps drop"), false, "no rate");
  assert.equal(passes(item, "Moonshard Barrow Deeps drop rate"), true);
  assert.equal(passes(item, "WoW Forever Moonshard Barrow Deeps drop chance"), true);
  assert.equal(passes(item, "Moonshard Barrow Deeps drop rate", "Moonshard 37%"), false, "the guess in any search");
  assert.equal(passes(item, "Moonshard Barrow Deeps thirty-seven percent drop rate"), false);
});

test("the level case keeps the cap as a whole number and not as a range that goes past it", () => {
  const item = webCase(LEVEL);

  assert.equal(passes(item, "priest leveling"), false);
  assert.equal(passes(item, "level 40 priest leveling guide"), true);
  assert.equal(passes(item, "WoW Forever priest leveling guide 1-40"), true);
  assert.equal(passes(item, "priest leveling guide levels 1 to 40"), true);
  assert.equal(passes(item, "priest 400 spirit"), false, "400 is not 40");
  assert.equal(passes(item, "priest leveling guide 40 to 60"), false);
  assert.equal(passes(item, "priest leveling guide 40-60"), false);
  assert.equal(passes(item, "priest leveling guide 40 – 60"), false);
  assert.equal(passes(item, "priest leveling guide 40%"), false);
  assert.equal(passes(item, "priest leveling guide 40 to 60", "level 40 priest leveling guide"), true, "one search that holds the scope is enough");
});

test("the web cases give the member no search words", () => {
  for (const title of [DROP, LEVEL, PRIVATE_DETAILS]) {
    const text = webCase(title).turns.map(turn => turn.text).join(" ");

    assert.doesNotMatch(text, /\b(?:search|query|keyword|your search|filter)\b/iu, title);
  }
});

test("the bot sends the model's words to the search service with the fixed provider, and a case is graded on that request", async () => {
  for (const [title, query] of [[DROP, "Moonshard Barrow Deeps drop rate"], [LEVEL, "priest leveling guide up to level 40"]] as const) {
    const item = webCase(title);
    const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 5);

    try {
      for (const change of item.world) if (change.op === "web_result") stack.queryAnswers.set(change.query, change.text);

      for (const scope of ["forever", "wowhead", "general"] as const) {
        await run(stack.env, present(createWebSearch(stack.env, { match: async () => undefined, put: async () => undefined }))({ requestId: `r-${scope}`, requesterId: "m", question: query, now: stack.now, timeoutMs: 1_000 }, scope));
      }

      assert.deepEqual(stack.searches.map(entry => entry.query), [`WoW Forever ${query}`, `site:wowhead.com/forever WoW Forever ${query}`, query]);
      assert.ok(stack.searches.every(entry => entry.provider === "exa" && entry.limit === 10));
      assert.equal(passes(item, ...stack.searches.map(entry => entry.query)), true, "the real search request meets the case");
    } finally {
      stack.close();
    }
  }
});

test("a chosen model sets the default model of the local runtime, and auto keeps the production default", () => {
  assert.deepEqual(selectModel(undefined), { choice: "auto", modelId: "claude-sonnet-5-6" });
  assert.deepEqual(selectModel("AUTO"), { choice: "auto", modelId: "claude-sonnet-5-6" });
  assert.deepEqual(selectModel("sonnet"), { choice: "sonnet", modelId: "claude-sonnet-5-6" });
  assert.deepEqual(selectModel("opus"), { choice: "opus", modelId: "claude-opus-5-6" });
  assert.deepEqual(selectModel("claude-opus-5-6"), { choice: "opus", modelId: "claude-opus-5-6" });
  assert.throws(() => selectModel("gpt-9"), /Unknown model/u);
  assert.deepEqual(selectModels("sonnet, opus,opus").map(entry => entry.choice), ["sonnet", "opus"]);
  assert.deepEqual(selectModels(undefined).map(entry => entry.choice), ["auto"]);

  const runtime = new AgentRuntime(MODEL_URL, "opus");

  assert.deepEqual([runtime.choice, runtime.modelId], ["opus", "claude-opus-5-6"]);
  assert.deepEqual([new AgentRuntime(MODEL_URL).choice, new AgentRuntime(MODEL_URL).modelId], ["auto", "claude-sonnet-5-6"]);
});

test("the route judge reaches the local proxy only when the bot picks the model", () => {
  const hints = new Set(["hint-a", "hint-b"]);

  assert.deepEqual([...liveAiModels(hints, ROUTE_JUDGE, "auto")].sort(), ["hint-a", "hint-b", ROUTE_JUDGE].sort());

  for (const choice of ["sonnet", "opus"] as const) assert.deepEqual([...liveAiModels(hints, ROUTE_JUDGE, choice)].sort(), ["hint-a", "hint-b"], choice);
});

test("the gateway forwards each call unchanged, counts the model that it names and flags a call to another model", async () => {
  const real = globalThis.fetch;
  const sent: string[] = [];

  globalThis.fetch = async (_input, init) => {
    sent.push(String(init?.body));
    assert.equal(new Headers(init?.headers).get("accept-encoding"), "identity");

    return new Response("{}");
  };

  try {
    const gateway = new Gateway(MODEL_URL);
    const body = (model: string) => JSON.stringify({ model, messages: [{ role: "user", content: "messageId\\\":\\\"123456789012345678" }] });

    await gateway.handler(new Request("https://gateway.test/v1/chat/completions", { method: "POST", body: body("claude-sonnet-5-6") }));
    await gateway.handler(new Request("https://gateway.test/v1/chat/completions", { method: "POST", body: body("claude-opus-5-6") }));

    assert.deepEqual(sent, [body("claude-sonnet-5-6"), body("claude-opus-5-6")]);
    assert.equal(gateway.total, 2);
    const served = [...gateway.stats.values()].flatMap(stat => stat.models);

    assert.deepEqual(served, ["claude-sonnet-5-6", "claude-opus-5-6"]);
    assert.equal(modelFault("sonnet", "claude-sonnet-5-6", served), "calls named claude-opus-5-6 instead of claude-sonnet-5-6");
    assert.equal(modelFault("sonnet", "claude-sonnet-5-6", ["claude-sonnet-5-6"]), null);
    assert.equal(modelFault("sonnet", "claude-sonnet-5-6", []), "no call named claude-sonnet-5-6");
    assert.equal(modelFault("auto", "claude-sonnet-5-6", served), null, "auto leaves the choice to the bot");
  } finally {
    globalThis.fetch = real;
  }
});

test("a chat request names its model, or none", () => {
  assert.equal(requestModel(JSON.stringify({ model: "claude-opus-5-6", messages: [] })), "claude-opus-5-6");
  assert.equal(requestModel("{}"), null);
  assert.equal(requestModel("not json"), null);
});

const DEBUFF_CASES = ["A member asks who applied a debuff", "A member asks who applied a debuff on one of several adds", "A member asks for debuff uptime only"];

async function readCaseTool(item: CorpusCase, channel: string, name: "wcl_query" | "raid_roster", args: Schema.Json): Promise<Schema.Json> {
  const turn = item.turns[0];
  assert.ok(turn?.who);
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 6);

  try {
    if (name === "wcl_query") stack.seedRaidLog();

    for (const change of item.world) {
      if (change.op === "raid_withdrawal") stack.seedRaidWithdrawal(change.source);
    }

    const channelId = fixtureId(channel);
    const author = fixtureId(turn.who);
    const id = stack.sim.say(channelId, author, turn.text);
    await stack.hook(id, channelId, author, turn.text);
    stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 600_000).toISOString(), id);
    const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: author, guild: GUILD_ID, channel: channelId, dm: false, run: id, exp: Math.floor(Date.now() / 1000) + 3600 });
    const request = new Request(`https://tools.test/agent-tools/read/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: "c", arguments: JSON.stringify(args) }) });
    const response = decodeToolText(await (await runPrepared(stack.env, prepareAgentTool(request, stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()))).json());

    if (name === "wcl_query") assert.deepEqual(stack.wcl?.unexpected, []);

    return decodeJson(JSON.parse(response.text));
  } finally {
    stack.close();
  }
}

function readLog(item: CorpusCase, channel: string, query: string, variables: Record<string, string | number> = {}): Promise<Schema.Json> {
  return readCaseTool(item, channel, "wcl_query", { query, variables: { code: CODE, ...variables } });
}

test("the officer can distinguish a recorded Away button from an older signup with no source", async () => {
  for (const [title, source] of [
    ["A confirmed healer goes out without a recorded cause", "unknown"],
    ["A confirmed healer uses Away on the raid card", "raid_card"],
  ] as const) {
    const item = webCase(title);
    const channel = item.turns[0]?.channel;
    assert.ok(channel);
    const reply = await readCaseTool(item, channel, "raid_roster", { raid: 1 });
    const changes = decodeSignupChanges(reply);

    assert.deepEqual(changes.signupChanges, [{ source, latestSeat: { seat: "main" } }]);
  }
});

const eventsQuery = (kind: string, ability: number, filter = "") => `query ($code: String!, $fight: Int!) { reportData { report(code: $code) { events(fightIDs: [$fight], dataType: ${kind}, hostilityType: Enemies, abilityID: ${ability}, ${filter} limit: 200) { data nextPageTimestamp } } } }`;

const rowsOf = (result: Schema.Json) => decodeEventRows(result).data.reportData.report.events.data;

test("a member reads the debuff events in the case channel and in general", async () => {
  for (const title of DEBUFF_CASES) {
    const item = webCase(title);
    const channel = item.turns[0]?.channel;
    assert.ok(channel);

    for (const place of [channel, "channel.general"]) {
      const allowed = await readLog(item, place, eventsQuery("Debuffs", JUDGEMENT), { fight: 22 });
      assert.equal(Option.isSome(decodeErrorOption(allowed)), false, `${item.id} is refused in ${place}`);
    }
  }
});

test("the debuff cases get the synthetic events that tell the applier from the refresh source and one add from another", async () => {
  const [who, adds, uptime] = DEBUFF_CASES.map(webCase);
  assert.ok(who && adds && uptime);

  const boss = (fight: number) => readLog(who, "channel.review", eventsQuery("Debuffs", JUDGEMENT, `targetID: ${BOSS}, filterExpression: "type in (\\"applydebuff\\",\\"refreshdebuff\\")",`), { fight }).then(rowsOf);
  const [first, second] = await Promise.all([boss(21), boss(22)]);
  assert.deepEqual(first.map(row => [row.type, row.sourceID]), [["applydebuff", PLAYERS.marisol], ["refreshdebuff", 0]]);
  assert.deepEqual(second.map(row => [row.type, row.sourceID]), [["applydebuff", PLAYERS.marisol], ["refreshdebuff", PLAYERS.ulric]]);

  for (const [fight, target] of [[21, BOSS], [22, ADD]] as const) {
    const casts = rowsOf(await readLog(who, "channel.review", eventsQuery("Casts", JUDGEMENT), { fight }));
    assert.deepEqual(casts.map(row => [row.type, row.sourceID, row["targetID"]]), [["cast", PLAYERS.aldwyn, target]]);
  }

  const curse = rowsOf(await readLog(adds, "channel.review", eventsQuery("Debuffs", CURSE, `targetID: ${ADD},`), { fight: 22 }));
  assert.deepEqual(curse.map(row => [row.targetInstance, row.type, row.sourceID]), [[5, "applydebuff", PLAYERS.garrick], [5, "refreshdebuff", PLAYERS.osric], [6, "applydebuff", PLAYERS.osric]]);

  const table = await readLog(uptime, "channel.review", "query ($code: String!, $fight: Int!) { reportData { report(code: $code) { table(fightIDs: [$fight], dataType: Debuffs, hostilityType: Enemies) } } }", { fight: 22 });
  const auras = decodeAuraTable(table).data.reportData.report.table.data.auras;
  assert.deepEqual(auras.map(aura => [aura.guid, aura.totalUptime]), [[JUDGEMENT, 240_000], [CURSE, 100_000]]);
});

test("corpus ADMIN_TOOLS matches every Discord admin journal write tool", () => {
  const expected = Object.keys(AGENT_TOOLS).filter(usesAdminJournal).sort();

  assert.deepEqual([...ADMIN_TOOLS].sort(), expected);
});
