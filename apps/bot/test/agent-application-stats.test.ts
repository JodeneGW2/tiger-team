import { quietStack } from "./quiet-stack.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseObject } from "@tiger/core/schema";
import type { QuestionKey } from "@tiger/core/application";
import type { D1Database } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import {
  APPLICATION_STATS_INVALID_MESSAGE,
  APPLICATION_STATUSES,
  ApplicationStatsAccess,
  FUNNEL_LABELS,
  MINIMUM_GROUP,
  TOTAL_WITHHELD,
  applicationStats,
  applicationStatsContract,
  pickQuestion,
  sourceBucket,
  suppressSmall,
  type ApplicationReads,
  type ApplicationStatsRecord,
  type ApplicationStatsServices,
} from "../src/capabilities/application-stats.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import { applicationStatsAccess, applicationStatsTool } from "../src/agent-application-stats.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, withTestStores, runPrepared, runCapability as run, runCapabilityIn, runPure } from "./run-effect.ts";
import { effectTools, effectToolsIn } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const INVALID_ERROR = "Give an optional question (a key or a number), an optional since date as YYYY-MM-DD, and an optional status.";

const NOW = "2026-11-09T16:00:00.000Z";

const OFFICER = "300000000000000001";

const MEMBER = "300000000000000002";

const FORMER_OFFICER = "300000000000000003";

const SECRET_NAMES = ["Thrallina Brightfist", "Moonwhisper Aelindra", "applicantone", "SomeoneSpecific#1234", "my cousin Gorrik"] as const;

const [CHARACTER, HISTORY_NAME, USERNAME, , COUSIN] = SECRET_NAMES;

interface Seed {
  readonly status?: "open" | "accepted" | "declined" | "unclaimed" | "awaiting_join";
  readonly archived?: boolean;
  readonly source: string;
  readonly createdAt?: string;
}

let nextId = 1;

function seedRaw(database: DatabaseSync, row: { readonly answers: string; readonly status?: string; readonly archivedAt?: string | null; readonly createdAt?: string }): void {
  const id = nextId++;

  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, archived_at)
    VALUES (?, ?, ?, ?, 'f', 'fallback', 'v1', ?, ?, ?)
  `).run(id, `5000000000000${String(1000 + id)}`, USERNAME, row.answers, row.status ?? "open", row.createdAt ?? "2026-10-20T12:00:00.000Z", row.archivedAt ?? null);
}

function seed(database: DatabaseSync, row: Seed): void {
  const answers = { character: CHARACTER, source: row.source, position: "tank", history: `${HISTORY_NAME} raided with ${COUSIN}` };

  seedRaw(database, {
    answers: JSON.stringify(answers),
    status: row.status ?? "open",
    archivedAt: row.archived === true ? "2026-11-01T00:00:00.000Z" : null,
    createdAt: row.createdAt ?? "2026-10-20T12:00:00.000Z",
  });
}

function setup() {
  nextId = 1;
  const opened = openMigratedDatabase();
  const add = opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z')");

  add.run(OFFICER, "Officer", "officer");
  add.run(MEMBER, "Member", "raider");

  const callTool = (requester: string, raw: string) =>
    withTestStores(opened.d1, async shared => runPure(effectToolsIn(shared, applicationStatsTool(requester, NOW)).run(raw)));

  return { ...opened, call: async (requester: string, args: Readonly<Record<string, string | number>> = {}) => Schema.decodeUnknownSync(looseObject)(JSON.parse(await callTool(requester, JSON.stringify(args)))) };
}

const bucket = Schema.Struct({ rank: Schema.NullOr(Schema.Finite), label: Schema.String, count: Schema.Union([Schema.Finite, Schema.String]) });

const stats = Schema.Struct({
  answers: Schema.Array(bucket),
  statuses: Schema.Record(Schema.String, Schema.Union([Schema.Finite, Schema.String])),
  applications_counted: Schema.Union([Schema.Finite, Schema.String]),
  funnel: Schema.Struct({ labels: Schema.Record(Schema.String, Schema.String), numbers: Schema.Struct({ opened_form: Schema.Union([Schema.Finite, Schema.String]), submitted: Schema.Union([Schema.Finite, Schema.String]), opened_but_not_submitted: Schema.Union([Schema.Finite, Schema.String]) }) }),
});

test("only officers and the GM can read the counts", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 4; index++) seed(database, { source: "reddit" });
  assert.match(String((await call(MEMBER))["error"]), /Only current officers/u);
  assert.match(String((await call("999999999999999999"))["error"]), /Only current officers/u);
  assert.equal(Schema.decodeUnknownSync(stats)(await call(OFFICER)).answers.length, 1);
  assert.deepEqual(AGENT_TOOLS.application_stats, { access: "read", who: "officer", where: "officers", private: true });
  database.close();
});

test("the counts hold no name, no Discord id and no answer text", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 4; index++) seed(database, { source: "reddit" });

  for (const text of ["Wowhead guide", "my cousin Gorrik", "SomeoneSpecific#1234 told me", "youtube video by Gorrik", "https://example.com/private"]) {
    seed(database, { source: `other:${text}` });
    seed(database, { source: `other:${text}` });
    seed(database, { source: `other:${text}` });
  }

  const text = JSON.stringify(await call(OFFICER));

  for (const name of SECRET_NAMES) assert.equal(text.includes(name), false, name);
  assert.equal(/\d{17,20}/u.test(text), false, "no Discord id");
  assert.equal(text.includes("example.com"), false);
  assert.equal(text.includes("Gorrik"), false);
  database.close();
});

test("question 18 is ranked by count, and hand-typed answers go into fixed buckets", async () => {
  const { database, call } = setup();
  const add = (source: string, times: number) => { for (let index = 0; index < times; index++) seed(database, { source }); };

  add("reddit", 5);
  add("other:found you on r/classicwow", 2);
  add("guilds-forever", 7);
  add("friend", 3);
  add("other:my friend told me", 1);
  add("other:Icy Veins guild list", 3);
  add("other:youtube", 3);
  add("other:Twitch stream", 1);
  add("other:no idea", 2);
  const result = Schema.decodeUnknownSync(stats)(await call(OFFICER, { question: "18" }));

  assert.deepEqual(result.answers.map(entry => [entry.rank, entry.label, entry.count]), [
    [1, "Guilds Forever", 7],
    [2, "Reddit", 7],
    [3, "A friend or guild member", 4],
    [4, "YouTube or Twitch", 4],
    [5, "Wowhead or Icy Veins", 3],
    [null, "Other", "fewer than 3"],
  ]);
  assert.equal(sourceBucket("other:IcyVeins"), "Wowhead or Icy Veins");
  assert.equal(sourceBucket("discord"), "Discord");
  assert.equal(sourceBucket("other:something else"), "Other");
  database.close();
});

test("a bucket of fewer than 3 people is merged into Other, or shown as fewer than 3", () => {
  const merged = suppressSmall(new Map([["Reddit", 6], ["Discord", 2], ["YouTube or Twitch", 1], ["Other", 1]]));

  assert.equal(merged.breakdown, true);
  assert.deepEqual(merged.buckets.map(entry => [entry.label, entry.count]), [["Reddit", 6], ["Other", 4]], "2 + 1 + 1 merged into Other, which is big enough to show");
  assert.equal(merged.merged, 2);

  const hidden = suppressSmall(new Map([["Reddit", 6], ["Discord", 2]]));

  assert.deepEqual(hidden.buckets.map(entry => [entry.rank, entry.label, entry.count]), [[1, "Reddit", 6], [null, "Other", `fewer than ${MINIMUM_GROUP}`]]);

  const none = suppressSmall(new Map([["Reddit", 2]]));

  assert.deepEqual({ breakdown: none.breakdown, buckets: none.buckets.length }, { breakdown: false, buckets: 0 }, "a group under 3 gets no breakdown");
});

test("the tool applies the small-group rule to the answers and to the status counts", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 5; index++) seed(database, { source: "reddit", status: "declined" });
  seed(database, { source: "discord", status: "accepted" });
  seed(database, { source: "discord", status: "accepted" });
  seed(database, { source: "reddit", archived: true });
  seed(database, { source: "reddit", archived: true });
  const result = Schema.decodeUnknownSync(stats)(await call(OFFICER));

  assert.deepEqual(result.answers.map(entry => [entry.label, entry.count]), [["Reddit", 7], ["Other", "fewer than 3"]], "Discord (2) is hidden");
  assert.equal(result.statuses["submitted"], TOTAL_WITHHELD, "the total is withheld while a status group is hidden");
  assert.equal(result.applications_counted, TOTAL_WITHHELD, "the answers hide a bucket, so the total is withheld");
  assert.equal(result.statuses["declined"], 5);
  assert.equal(result.statuses["accepted"], "fewer than 3");
  assert.equal(result.statuses["archived"], "fewer than 3");
  assert.equal(result.statuses["open"], 0);

  const tiny = Schema.decodeUnknownSync(stats)(await call(OFFICER, { status: "accepted" }));

  assert.deepEqual(tiny.answers, [], "two accepted applications get no breakdown");
  assert.equal(tiny.applications_counted, "fewer than 3");
  database.close();
});

test("since and status narrow the counts; free-text questions are refused", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit", createdAt: "2026-09-01T00:00:00.000Z" });

  for (let index = 0; index < 4; index++) seed(database, { source: "discord", createdAt: "2026-11-01T00:00:00.000Z" });

  assert.deepEqual(Schema.decodeUnknownSync(stats)(await call(OFFICER, { since: "2026-10-01" })).answers.map(entry => [entry.label, entry.count]), [["Discord", 4]]);
  assert.deepEqual(Schema.decodeUnknownSync(stats)(await call(OFFICER, { question: "position" })).answers.map(entry => [entry.label, entry.count]), [["Tank", 7]]);
  assert.match(String((await call(OFFICER, { question: "history" }))["error"]), /open answer/u);
  assert.match(String((await call(OFFICER, { question: "character" }))["error"]), /open answer/u);
  assert.match(String((await call(OFFICER, { question: 19 }))["error"]), /not on the application/u);
  assert.match(String((await call(OFFICER, { since: "2099-01-01" }))["error"]), /future/u);
  assert.match(String((await call(OFFICER, { name: "x" }))["error"]), /optional question/u);
  assert.equal(pickQuestion("Q18")?.key, "source");
  assert.equal(pickQuestion("teams")?.number, 6);
  assert.equal(pickQuestion(undefined)?.number, 18);
  database.close();
});

test("the funnel keeps opening the form apart from submitting an application", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });
  const draft = database.prepare("INSERT INTO application_drafts (token, answers, followup, followup_source, posting_version, created_at, updated_at, expires_at) VALUES (?, '{}', NULL, NULL, 'v1', ?, ?, ?)");

  for (let index = 0; index < 10; index++) draft.run(`token-${index}`, "2026-11-08T00:00:00.000Z", "2026-11-08T00:00:00.000Z", "2026-11-08T01:30:00.000Z");
  database.prepare("INSERT INTO funnel_records (application_id, started_at, submitted_at, outcome, recorded_at) VALUES (999, '2026-07-01T00:00:00Z', '2026-07-01T00:20:00Z', 'declined', '2026-11-01T00:00:00Z')").run();
  const result = Schema.decodeUnknownSync(stats)(await call(OFFICER));

  assert.deepEqual(result.funnel.numbers, { opened_form: 14, submitted: 4, opened_but_not_submitted: 10 });
  assert.deepEqual(result.funnel.labels, FUNNEL_LABELS);
  assert.match(FUNNEL_LABELS.opened_form, /^Opened the apply form/u);
  assert.match(FUNNEL_LABELS.submitted, /^Submitted an application/u);
  assert.match(FUNNEL_LABELS.opened_form, /one person can count twice/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM funnel_records").get()?.["n"], 1, "reading the funnel writes no record");

  const recent = Schema.decodeUnknownSync(stats)(await call(OFFICER, { since: "2026-11-01" }));

  assert.deepEqual(recent.funnel.numbers, { opened_form: 10, submitted: 0, opened_but_not_submitted: 10 });
  database.close();
});

test("a narrow since that leaves 1 or 2 applications shows fewer than 3 everywhere, with no total to subtract", async () => {
  const { database, call } = setup();

  for (let index = 0; index < 5; index++) seed(database, { source: "reddit", createdAt: "2026-09-01T00:00:00.000Z" });
  seed(database, { source: "discord", status: "accepted", createdAt: "2026-11-05T00:00:00.000Z" });
  database.prepare("INSERT INTO application_drafts (token, answers, followup, followup_source, posting_version, created_at, updated_at, expires_at) VALUES ('t1', '{}', NULL, NULL, 'v1', '2026-11-06T00:00:00.000Z', '2026-11-06T00:00:00.000Z', '2026-11-06T01:30:00.000Z')").run();
  database.prepare("INSERT INTO application_drafts (token, answers, followup, followup_source, posting_version, created_at, updated_at, expires_at) VALUES ('t2', '{}', NULL, NULL, 'v1', '2026-11-06T00:00:00.000Z', '2026-11-06T00:00:00.000Z', '2026-11-06T01:30:00.000Z')").run();
  const narrow = Schema.decodeUnknownSync(stats)(await call(OFFICER, { since: "2026-11-01" }));

  assert.equal(narrow.statuses["submitted"], "fewer than 3");
  assert.equal(narrow.statuses["accepted"], "fewer than 3");
  assert.equal(narrow.applications_counted, "fewer than 3");
  assert.deepEqual(narrow.funnel.numbers, { opened_form: TOTAL_WITHHELD, submitted: "fewer than 3", opened_but_not_submitted: "fewer than 3" });

  const wide = Schema.decodeUnknownSync(stats)(await call(OFFICER));

  assert.equal(wide.statuses["accepted"], "fewer than 3");
  assert.equal(wide.statuses["submitted"], TOTAL_WITHHELD, "6 total with 1 hidden accepted would give accepted by subtraction");
  assert.equal(wide.funnel.numbers.submitted, 6);
  assert.equal(wide.funnel.numbers.opened_but_not_submitted, "fewer than 3");
  assert.equal(wide.funnel.numbers.opened_form, TOTAL_WITHHELD, "8 minus 6 would give the hidden drafts");
  database.close();
});

function unexpected(): never {
  return assert.fail("The action called a read before the required check.");
}

function typedServices(
  officerReads: () => Effect.Effect<ApplicationReads | null>,
  now = NOW,
): Context.Context<ApplicationStatsServices> {
  return Context.make(ApplicationStatsAccess, { officerReads }).pipe(Context.add(RequestTime, { now }));
}

function typedReads(overrides: Partial<ApplicationReads> = {}): Context.Context<ApplicationStatsServices> {
  return typedServices(() => Effect.succeed({
    applications: () => Effect.succeed([]),
    funnel: () => Effect.succeed({ drafts: 0, submitted: 0 }),
    ...overrides,
  }));
}

function interceptD1(inner: D1Database, onPrepare: (query: string) => Error | undefined): D1Database {
  return {
    prepare(query) {
      const fault = onPrepare(query);
      const statement = inner.prepare(query);

      if (fault === undefined) return statement;

      const fail = async (): Promise<never> => { throw fault; };

      return {
        bind: () => ({ bind: unexpected, run: fail, first: fail, all: fail }),
        run: fail,
        first: fail,
        all: fail,
      };
    },
  };
}

test("malformed and missing stored answers count as unanswered without disclosing raw text", async t => {
  const { database, call } = setup();
  database.exec("PRAGMA reverse_unordered_selects = ON");
  t.after(() => database.close());

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });
  seedRaw(database, { answers: "{broken SecretMarker" });

  const withOneMalformed = Schema.decodeUnknownSync(stats)(await call(OFFICER));

  assert.deepEqual(withOneMalformed.answers, [{ rank: 1, label: "Reddit", count: 3 }]);
  assert.equal(withOneMalformed.applications_counted, TOTAL_WITHHELD, "one malformed unanswered row withholds the total");
  assert.equal(withOneMalformed.statuses["open"], 4);
  assert.equal(withOneMalformed.statuses["submitted"], 4);
  assert.equal(JSON.stringify(withOneMalformed).includes("SecretMarker"), false);

  const malformedPayloads = [
    "[\"SecretArray\"]",
    "null",
    "{\"source\": 123}",
    "{\"source\": null}",
    "{\"source\": \"SecretUnknown\", \"extra\": \"1\"}",
    "{\"source\": \"SecretSibling\", \"age\": 30}",
    "{}",
  ];

  for (const payload of malformedPayloads) seedRaw(database, { answers: payload });
  seedRaw(database, { answers: "{\"source\": \"   \"}" });
  seedRaw(database, { answers: "{\"source\": \"  reddit  \"}" });

  const combined = Schema.decodeUnknownSync(stats)(await call(OFFICER));

  assert.deepEqual(combined.answers, [{ rank: 1, label: "Reddit", count: 4 }]);
  assert.equal(combined.applications_counted, 13, "nine unanswered rows meet the minimum group, so the total shows");
  assert.equal(combined.statuses["open"], 13);
  assert.equal(combined.statuses["submitted"], 13);
});

test("applicationStats executes directly via run and runEffect on typed records and preserves policy, concurrency and key order", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  const calls: { readonly from: string; readonly question: QuestionKey }[] = [];
  const funnelCalls: string[] = [];
  let inFlight = 0;
  let peak = 0;

  const sample: readonly ApplicationStatsRecord[] = [
    { status: "accepted", archived: true, answer: "  tank  " },
    { status: "accepted", archived: true, answer: "tank" },
    { status: "declined", archived: true, answer: "tank" },
    { status: "open", archived: true, answer: "   " },
    { status: "open", archived: false, answer: "healer" },
    { status: "open", archived: false, answer: "healer" },
    { status: "open", archived: false, answer: null },
  ];

  const overlap = <T>(value: T): Effect.Effect<T> => Effect.promise(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await Promise.resolve();
    inFlight -= 1;

    return value;
  });

  const direct = await run(applicationStats, { question: "1", since: "2026-10-01", status: "archived" }, typedReads({
    applications: (from, question) => {
      calls.push({ from, question });

      return overlap(sample);
    },
    funnel: from => {
      funnelCalls.push(from);

      return overlap({ drafts: 5, submitted: 7 });
    },
  }));

  assert.ok(Result.isSuccess(direct));
  assert.equal(peak, 2, "applications and funnel reads overlap");
  assert.deepEqual(calls, [{ from: "2026-10-01T00:00:00Z", question: "position" }]);
  assert.deepEqual(funnelCalls, ["2026-10-01T00:00:00Z"]);
  assert.deepEqual(Object.keys(direct.success), ["basis", "question", "since", "status_filter", "applications_counted", "answers", "answers_note", "statuses", "funnel"]);
  assert.deepEqual(Object.keys(direct.success.statuses), ["submitted", ...APPLICATION_STATUSES, "archived"]);
  assert.deepEqual(direct.success.answers, [{ rank: 1, label: "Tank", count: 3 }]);
  assert.equal(direct.success.applications_counted, TOTAL_WITHHELD, "one blank archived answer withholds the total");
  assert.deepEqual(direct.success.statuses, { submitted: 7, open: 3, awaiting_join: 0, accepted: 0, declined: 0, unclaimed: 0, archived: 4 });
  assert.deepEqual(direct.success.funnel.numbers, { opened_form: 12, submitted: 7, opened_but_not_submitted: 5 });

  const sourceDirect = await run(applicationStats, {}, typedReads({
    applications: (from, question) => Effect.sync(() => {
      assert.deepEqual({ from, question }, { from: "0000-01-01T00:00:00Z", question: "source" });

      return [
        { status: "open", archived: false, answer: "other:my friend Gorrik" },
        { status: "open", archived: false, answer: "other:my friend Gorrik" },
        { status: "open", archived: false, answer: "friend" },
      ];
    }),
    funnel: () => Effect.succeed({ drafts: 0, submitted: 3 }),
  }));

  assert.ok(Result.isSuccess(sourceDirect));
  assert.deepEqual(sourceDirect.success.answers, [{ rank: 1, label: "A friend or guild member", count: 3 }]);
  assert.equal(JSON.stringify(sourceDirect.success).includes("Gorrik"), false);

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });
  const adapterResult = await runCapabilityIn({ DB: d1 }, applicationStats, {}, applicationStatsAccess(OFFICER, NOW));
  const toolResult = await withTestStores(d1, async shared => runPure(effectToolsIn(shared, applicationStatsTool(OFFICER, NOW)).run("{}")));

  assert.ok(Result.isSuccess(adapterResult));
  assert.equal(JSON.stringify(adapterResult.success), toolResult);
});

test("a reused statistics tool checks the officer rank again after departure", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  await withTestStores(d1, async shared => {
    const tool = effectToolsIn(shared, applicationStatsTool(OFFICER, NOW));

    Schema.decodeUnknownSync(stats)(JSON.parse(await runPure(tool.run("{}"))));
    database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);

    assert.deepEqual(JSON.parse(await runPure(tool.run("{}"))), { error: "Only current officers and the GM can read application counts." });
  });
});

test("denied, invalid and refused reads stop before querying application or funnel data", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, 'Former', 'officer', '[]', '2026-08-01T00:00:00Z', '2026-10-01T00:00:00Z')").run(FORMER_OFFICER);

  const denied = await run(applicationStats, {}, typedServices(() => Effect.succeed(null)));
  assert.deepEqual(denied, Result.fail({ error: "Only current officers and the GM can read application counts." }));

  for (const invalid of [{ extra: 1 }, { since: "2026-02-30" }, { requester: OFFICER }, { since: "2026-02-29" }, { question: 0 }, { question: 41 }, { question: 1.5 }, { question: "" }, { question: "x".repeat(41) }, Schema.decodeUnknownSync(Schema.Json)("null")] as const) {
    const refused = await run(applicationStats, invalid, typedServices(unexpected));

    assert.ok(Result.isFailure(refused) && refused.failure instanceof InvalidInput && refused.failure.capability === "application_stats");
  }

  for (const input of [{ question: 19 }, { question: "history" }, { since: "2026-11-10" }] as const) {
    const refused = await run(applicationStats, input, typedReads({ applications: unexpected, funnel: unexpected }));

    assert.ok(Result.isFailure(refused) && !(refused.failure instanceof InvalidInput) && refused.failure.error.length > 0);
  }

  for (const requester of [MEMBER, FORMER_OFFICER, "999999999999999999"]) {
    const queries: string[] = [];

    const tracked = interceptD1(d1, query => {
      queries.push(query);

      return undefined;
    });

    const raw = await withTestStores(tracked, async shared => runPure(effectToolsIn(shared, applicationStatsTool(requester, NOW)).run("{}")));

    assert.equal(raw, JSON.stringify({ error: "Only current officers and the GM can read application counts." }));
    assert.equal(queries.some(query => /\b(?:applications|application_drafts|funnel_records)\b/u.test(query)), false, requester);
  }
});

test("provider failures reject with their original error and tool metadata stays intact", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  for (const officerFault of [new Error("officer check down"), new LeaseLost("officer lease lost")]) {
    const broken = typedServices(() => Effect.promise(() => Promise.reject(officerFault)));
    await assert.rejects(run(applicationStats, {}, broken), error => error === officerFault);
  }

  for (const fault of [new Error("applications read down"), new LeaseLost("applications lease lost")]) {
    const broken = typedReads({ applications: () => Effect.promise(() => Promise.reject(fault)) });
    await assert.rejects(run(applicationStats, {}, broken), error => error === fault);
  }

  for (const fault of [new Error("funnel read down"), new LeaseLost("funnel lease lost")]) {
    const broken = typedReads({ funnel: () => Effect.promise(() => Promise.reject(fault)) });
    await assert.rejects(run(applicationStats, {}, broken), error => error === fault);
  }

  const tool = effectTools(d1, applicationStatsTool(OFFICER, NOW));

  const parameters = Schema.decodeUnknownSync(Schema.Struct({
    additionalProperties: Schema.Literal(false),
    properties: Schema.Struct({
      status: Schema.Struct({ enum: Schema.Array(Schema.String) }),
    }),
  }))(tool.definition.function.parameters);

  assert.equal(tool.definition.function.name, "application_stats");
  assert.deepEqual(applicationStatsContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });
  assert.deepEqual(applicationStatsContract.access, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(parameters.properties.status.enum, ["submitted", "open", "awaiting_join", "accepted", "declined", "archived", "unclaimed"]);
});

async function openRun(stack: Stack, requester: string, active = true) {
  const channel = stack.sim.openDm(requester);
  const runId = stack.sim.say(channel, requester, "application stats");
  await stack.hook(runId, channel, requester, "application stats", null, true);

  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.now() + (active ? 60_000 : -60_000)).toISOString(), runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester,
    guild: GUILD_ID,
    channel,
    dm: true,
    run: runId,
    exp: Math.floor(Date.now() / 1_000) + 600,
  });

  return { channel, runId, token };
}

test("pin: definition, parameters, and catalog projection hashes stay fixed, and member toolbox omits application_stats", async t => {
  const stack = quietStack();
  t.after(() => stack.close());

  const row = { message_id: "700000000000000200", channel_id: "700000000000000201", requester_id: fixtureId("member.m02"), request_text: "stats", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean, audience?: "public" | "members" | "officers") => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, audience, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "stats" });
  const officerTool = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true, "officers")))).find(entry => entry.definition.function.name === "application_stats");
  const publicOfficerTool = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true, "public")))).find(entry => entry.definition.function.name === "application_stats");
  const memberTool = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { ...row, requester_id: fixtureId("member.m07") }, parts(false)))).find(entry => entry.definition.function.name === "application_stats");

  assert.ok(officerTool !== undefined);
  assert.equal(publicOfficerTool, undefined);
  assert.equal(memberTool, undefined);
});

test("pin: invalid raw JSON, extra caller keys, and bad dates refuse without reading; GM, leap day, and demotion stay exact", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  const gm = "300000000000000004";
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM', 'gm', '[]', '2026-08-01T00:00:00Z')").run(gm);

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit", createdAt: "2026-11-09T00:00:01.000Z" });

  const queries: string[] = [];

  const tracked = interceptD1(d1, query => {
    queries.push(query);

    return undefined;
  });

  const officerTool = effectTools(tracked, applicationStatsTool(OFFICER, NOW));
  const memberTool = effectTools(tracked, applicationStatsTool(MEMBER, NOW));

  for (const raw of [
    "",
    "not json",
    "null",
    "[]",
    "123",
    "true",
    JSON.stringify({ question: "" }),
    JSON.stringify({ question: "x".repeat(41) }),
    JSON.stringify({ question: 0 }),
    JSON.stringify({ question: 41 }),
    JSON.stringify({ question: 1.5 }),
    JSON.stringify({ since: "2026-02-29" }),
    JSON.stringify({ since: "1900-02-29" }),
    JSON.stringify({ since: "2026-04-31" }),
    JSON.stringify({ status: "legacy" }),
    JSON.stringify({ requester: OFFICER }),
    JSON.stringify({ member: OFFICER }),
    JSON.stringify({ memberId: OFFICER }),
    JSON.stringify({ officer: true }),
    JSON.stringify({ now: "2020-01-01T00:00:00Z" }),
  ]) {
    assert.equal(await runPure(officerTool.run(raw)), JSON.stringify({ error: INVALID_ERROR }), raw);
    assert.equal(await runPure(memberTool.run(raw)), JSON.stringify({ error: INVALID_ERROR }), raw);
  }

  assert.equal(queries.length, 0, "invalid chat arguments run no database query");

  assert.equal(Schema.decodeUnknownSync(stats)(JSON.parse(await withTestStores(d1, async shared => runPure(effectToolsIn(shared, applicationStatsTool(gm, NOW)).run(JSON.stringify({ since: "2024-02-29", question: "#18", status: "submitted" })))))).applications_counted, 3);
  assert.equal(Schema.decodeUnknownSync(stats)(JSON.parse(await runPure(officerTool.run(JSON.stringify({ since: "2026-11-09", question: 18, status: "open" }))))).applications_counted, 3);
  assert.equal(Schema.decodeUnknownSync(stats)(JSON.parse(await runPure(officerTool.run(JSON.stringify({ status: "unclaimed" }))))).applications_counted, "fewer than 3");
  assert.deepEqual(JSON.parse(await runPure(memberTool.run("{}"))), { error: "Only current officers and the GM can read application counts." });

  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  const queriesBeforeDemoted = queries.length;
  assert.deepEqual(JSON.parse(await runPure(officerTool.run("{}"))), { error: "Only current officers and the GM can read application counts." });
  assert.equal(queries.slice(queriesBeforeDemoted).some(query => /\b(?:applications|application_drafts|funnel_records)\b/u.test(query)), false, "demoted officer stops before application queries");
});

async function statsRuns(t: TestContext, firstId: number) {
  const stack = quietStack();
  t.after(() => stack.close());
  nextId = firstId;

  for (let index = 0; index < 3; index++) seed(stack.database, { source: "reddit", createdAt: stack.now });

  const officer = fixtureId("member.m02");
  const member = fixtureId("member.m07");
  const officerRun = await openRun(stack, officer, true);
  const memberRun = await openRun(stack, member, true);
  const expiredRun = await openRun(stack, officer, false);

  return { stack, officerRun, memberRun, expiredRun };
}

test("pin: LeaseLost and D1 faults keep original identity and tool API maps LeaseLost to 409", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  for (const [pattern, fault] of [
    ["FROM members", new LeaseLost("officer lease lost")],
    ["FROM applications", new Error("applications read down")],
    ["FROM applications", new LeaseLost("applications lease lost")],
    ["FROM application_drafts", new LeaseLost("funnel lease lost")],
    ["FROM members", new Error("secret-member-fault")],
  ] as const) {
    const queries: string[] = [];

    const faulty = interceptD1(d1, query => {
      queries.push(query);

      return query.includes(pattern) ? fault : undefined;
    });

    await assert.rejects(withTestStores(faulty, async shared => runPure(effectToolsIn(shared, applicationStatsTool(OFFICER, NOW)).run("{}"))), error => error === fault);

    if (pattern === "FROM members") {
      assert.equal(queries.some(query => /\b(?:applications|application_drafts|funnel_records)\b/u.test(query)), false);
    }
  }

  const { stack, officerRun, memberRun, expiredRun } = await statsRuns(t, 1000);

  const post = (family: "read" | "write", token: string, callId: string, db = stack.env.DB) => runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/application_stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

  const ok = await post("read", officerRun.token, "call-ok");
  assert.equal(ok.status, 200);
  const okBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await ok.json());
  assert.equal(okBody.isError, false);
  assert.equal(Schema.decodeUnknownSync(stats)(JSON.parse(okBody.text)).applications_counted, 3);

  assert.equal((await post("write", officerRun.token, "call-write")).status, 403);
  assert.equal((await post("read", memberRun.token, "call-member")).status, 403);
  assert.equal((await post("read", expiredRun.token, "call-expired")).status, 409);

  const lostDb = interceptD1(stack.env.DB, query => query.includes("FROM applications") ? new LeaseLost("lost during stats read") : undefined);
  assert.equal((await post("read", officerRun.token, "call-lost", lostDb)).status, 409);

  const secretFaultDb = interceptD1(stack.env.DB, query => query.includes("FROM applications") ? new Error("secret-stats-fault-marker") : undefined);
  const faultResponse = await post("read", officerRun.token, "call-fault", secretFaultDb);
  assert.equal(faultResponse.status, 200);
  const faultBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await faultResponse.json());
  assert.equal(faultBody.isError, true);
  assert.equal(faultBody.text.includes("secret-stats-fault-marker"), false);
});

test("handler entry: chat tool, tool API, run, and runEffect execute applicationStats.handler and remove serviceAction", async t => {
  const { database, d1 } = setup();
  t.after(() => database.close());

  for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });

  assert.deepEqual(applicationStatsContract.access, AGENT_TOOLS.application_stats);
  assert.deepEqual(applicationStatsContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });
  assert.equal(APPLICATION_STATS_INVALID_MESSAGE, INVALID_ERROR);

  const officerTool = effectTools(d1, applicationStatsTool(OFFICER, NOW));
  const memberTool = effectTools(d1, applicationStatsTool(MEMBER, NOW));

  assert.equal(await runPure(officerTool.run("not json")), JSON.stringify({ error: APPLICATION_STATS_INVALID_MESSAGE }));
  assert.equal(await runPure(officerTool.run(JSON.stringify({ extra: 1 }))), JSON.stringify({ error: APPLICATION_STATS_INVALID_MESSAGE }));
  assert.equal(await runPure(officerTool.run(JSON.stringify({ requester: OFFICER }))), JSON.stringify({ error: APPLICATION_STATS_INVALID_MESSAGE }));

  assert.equal(Schema.decodeUnknownSync(stats)(JSON.parse(await runPure(officerTool.run("{}")))).applications_counted, 3);

  assert.deepEqual(JSON.parse(await runPure(memberTool.run("{}"))), { error: "Only current officers and the GM can read application counts." });

  let officerChecks = 0;
  let readCalls = 0;

  const countedServices = typedServices(() => Effect.sync(() => {
    officerChecks += 1;

    return {
      applications: () => Effect.sync(() => {
        readCalls += 1;

        return [];
      }),
      funnel: () => Effect.sync(() => {
        readCalls += 1;

        return { drafts: 0, submitted: 0 };
      }),
    };
  }));

  const protoWithOwnKey: Record<string, Record<string, number>> = Object.defineProperty({}, "__proto__", { value: { a: 1 }, enumerable: true });
  assert.ok(Result.isFailure(await run(applicationStats, protoWithOwnKey, countedServices)));
  assert.ok(Result.isFailure(await run(applicationStats, { status: "bad" }, countedServices)));
  assert.equal(officerChecks, 0);
  assert.equal(readCalls, 0);

  const directRun = await run(applicationStats, {}, countedServices);
  assert.ok(Result.isSuccess(directRun));
  assert.equal(officerChecks, 1);
  assert.equal(readCalls, 2);

  const encodeOutput = Schema.encodeUnknownSync(applicationStatsContract.output, strictFields);
  assert.deepEqual(encodeOutput(directRun.success), directRun.success);
  assert.throws(() => encodeOutput({ ...directRun.success, extra: true }), Schema.isSchemaError);

  const { stack, officerRun, memberRun, expiredRun } = await statsRuns(t, 2000);

  for (const [family, token, callId, expectedStatus] of [
    ["write", officerRun.token, "h-write", 403],
    ["read", memberRun.token, "h-member", 403],
    ["read", expiredRun.token, "h-expired", 409],
  ] as const) {
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/application_stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

    assert.equal(response.status, expectedStatus, callId);
  }

  const readResponse = await runPrepared(stack.env, prepareAgentTool(new Request("https://tools.test/agent-tools/read/application_stats", {
    method: "POST",
    headers: { authorization: `Bearer ${officerRun.token}` },
    body: JSON.stringify({ callId: "h-read", arguments: "{}" }),
  }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));

  assert.equal(readResponse.status, 200);
});
