import type { BotOperation } from "../src/operation-layer.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type { D1Database } from "@tiger/core/d1-types";
import { createWclClient, d1Budget, wclConfig, type Priority, type Quota, type ReadOptions, type TableKind, type WclClient, type WclConfig, type WclDeps, type WclResult, type WclTransport } from "../src/warcraftlogs-client.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { run, runWithStores, withTestStores } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, NOW, QUOTA, fixture, reportBody, strictThis, tableBody } from "./warcraftlogs-fixture.ts";

const config: WclConfig = { clientId: "client-id-fixture", clientSecret: "client-secret-fixture", guildId: 835194 };

const now = (): number => Date.parse(NOW);

function wrapClient(db: D1Database, deps: WclDeps) {
  let pending: WclClient<BotOperation> | undefined;

  const ready = () => {
    pending ??= createWclClient(config, deps);

    return pending;
  };

  const exec = <T>(work: (wcl: WclClient<BotOperation>) => Effect.Effect<WclResult<T>, LeaseLost | D1Failed, BotOperation>) => run(db, work(ready()));

  return {
    reportFights: (code: string, priority?: Priority) => exec(wcl => wcl.reportFights(code, priority)),
    guildReports: (from: number, to: number, page: number, priority?: Priority) => exec(wcl => wcl.guildReports(from, to, page, priority)),
    table: (code: string, fight: number, kind: TableKind, priority?: Priority, options?: ReadOptions) => exec(wcl => wcl.table(code, fight, kind, priority, options)),
    events: (code: string, fight: number, kind: Parameters<WclClient["events"]>[2], from: number, to: number, priority?: Priority, options?: ReadOptions) => exec(wcl => wcl.events(code, fight, kind, from, to, priority, options)),
    actors: (code: string, priority?: Priority) => exec(wcl => wcl.actors(code, priority)),
  };
}

function wrapBudget(db: D1Database, clock: () => number) {
  const effect = d1Budget(clock);

  return {
    effect,
    admit: (priority: Priority) => run(db, effect.admit(priority)),
    record: (quota: Quota) => run(db, effect.record(quota)),
    defer: (seconds: number) => run(db, effect.defer(seconds)),
  };
}

function client(fake: FakeWcl, extra: { readonly db?: D1Database; readonly timeoutMs?: number; readonly budget?: ReturnType<typeof d1Budget> } = {}) {
  const { db = fixture().db, ...options } = extra;

  return wrapClient(db, { fetch: fake.fetch, now, ...options });
}

test("the feature is off when a secret or the guild id is missing", () => {
  assert.notEqual(wclConfig(ENV_SECRETS), null);
  assert.equal(wclConfig({ ...ENV_SECRETS, WCL_CLIENT_SECRET: "" }), null);
  assert.equal(wclConfig({ ...ENV_SECRETS, WCL_CLIENT_ID: undefined }), null);
  assert.equal(wclConfig({ ...ENV_SECRETS, WCL_GUILD_ID: "not a number" }), null);
  assert.equal(wclConfig({}), null);
});

test("one token serves many calls, with HTTP Basic for the token and Bearer for the query", async () => {
  const fake = new FakeWcl().standard();
  const wcl = client(fake);

  assert.equal((await wcl.reportFights(CODE)).ok, true);
  assert.equal((await wcl.reportFights(CODE)).ok, true);
  assert.equal(fake.tokenCalls, 1);
  assert.equal(fake.authorizations[0], `Basic ${btoa("client-id-fixture:client-secret-fixture")}`);
  assert.deepEqual(fake.authorizations.slice(1), ["Bearer token-1", "Bearer token-1"]);
});

test("calls that start together share one request for a token", async () => {
  const fake = new FakeWcl().standard();
  const wcl = client(fake);

  const reads = await Promise.all([wcl.reportFights(CODE), wcl.reportFights(CODE), wcl.table(CODE, 2, "Deaths")]);

  assert.deepEqual(reads.map(read => read.ok), [true, true, true]);
  assert.equal(fake.tokenCalls, 1);
});

test("the same read that starts twice at once goes out once, and the next ask goes out again", async () => {
  const fake = new FakeWcl().standard();
  const wcl = client(fake);

  const [first, second, other] = await Promise.all([wcl.table(CODE, 2, "Deaths"), wcl.table(CODE, 2, "Deaths"), wcl.table(CODE, 3, "Deaths")]);

  assert.deepEqual(first, second);
  assert.equal(other.ok, true);
  assert.equal(fake.count("FightTable"), 2, "a read of another fight is not shared");
  assert.equal((await wcl.table(CODE, 2, "Deaths")).ok, true);
  assert.equal(fake.count("FightTable"), 3, "a read that ended is not kept");
});

test("a failed read that started twice at once fails for both, and the next ask tries again", async () => {
  const fake = new FakeWcl().on("FightTable", (_variables, call) => call === 1 ? new Response("down", { status: 503 }) : { reportData: { report: { table: { data: { entries: [] } } } } });
  const wcl = client(fake);
  const reads = await Promise.all([wcl.table(CODE, 2, "Deaths"), wcl.table(CODE, 2, "Deaths")]);

  assert.deepEqual(reads.map(read => !read.ok && read.reason), ["temporary_failure", "temporary_failure"]);
  assert.equal(fake.count("FightTable"), 1);
  assert.equal((await wcl.table(CODE, 2, "Deaths")).ok, true);
  assert.equal(fake.count("FightTable"), 2);
});

test("a deferred optional read does not stop an essential ask that starts at the same time", async () => {
  const { db } = fixture();
  const budget = wrapBudget(db, now);
  const fake = new FakeWcl().standard();
  const wcl = client(fake, { db, budget: budget.effect });

  assert.equal((await wcl.reportFights(CODE)).ok, true);
  await budget.record({ limitPerHour: 1_000, pointsSpentThisHour: 850, pointsResetIn: 600 });
  const [optional, essential, again] = await Promise.all([wcl.table(CODE, 2, "Deaths", "optional"), wcl.table(CODE, 2, "Deaths", "essential"), wcl.table(CODE, 2, "Deaths", "essential")]);

  assert.deepEqual(optional, { ok: false, reason: "deferred", retryAfterSeconds: 600 });
  assert.equal(essential.ok, true);
  assert.deepEqual(again, essential);
  assert.equal(fake.count("FightTable"), 1, "the essential read went out once");
});

test("an essential ask joins an optional read that is out already, and an optional ask joins an essential read", async () => {
  const fake = new FakeWcl().standard();
  const wcl = client(fake);
  const [optional, essential] = await Promise.all([wcl.table(CODE, 2, "Deaths", "optional"), wcl.table(CODE, 2, "Deaths", "essential")]);

  assert.equal(optional.ok, true);
  assert.deepEqual(essential, optional);
  assert.equal(fake.count("FightTable"), 1);
  const [first, second] = await Promise.all([wcl.table(CODE, 3, "Deaths", "essential"), wcl.table(CODE, 3, "Deaths", "optional")]);

  assert.deepEqual(second, first);
  assert.equal(fake.count("FightTable"), 2);
});

test("an essential ask reads for itself when the optional read that it joined fails", async () => {
  const fake = new FakeWcl().standard().on("FightTable", (variables, call) => call === 1 ? new Response("no", { status: 500 }) : { reportData: { report: { table: tableBody(String(variables["kind"]), Number(variables["fight"])) } }, rateLimitData: QUOTA });
  const wcl = client(fake);
  const [optional, essential] = await Promise.all([wcl.table(CODE, 2, "Deaths", "optional"), wcl.table(CODE, 2, "Deaths", "essential")]);

  assert.deepEqual(optional, { ok: false, reason: "temporary_failure", retryAfterSeconds: null });
  assert.equal(essential.ok, true);
  assert.equal(fake.count("FightTable"), 2);
});

test("a 401 gets a fresh token and one more try; a second 401 is access_denied", async () => {
  const refused = new FakeWcl().on("ReportFights", (_variables, call) => call === 1 ? new Response("no", { status: 401 }) : { reportData: { report: reportBody() } });
  const read = await client(refused).reportFights(CODE);

  assert.equal(read.ok, true);
  assert.equal(refused.tokenCalls, 2);
  assert.deepEqual(refused.authorizations.filter(header => header?.startsWith("Bearer")), ["Bearer token-1", "Bearer token-2"]);

  const always = new FakeWcl().on("ReportFights", () => new Response("no", { status: 401 }));
  const failed = await client(always).reportFights(CODE);

  assert.deepEqual(failed, { ok: false, reason: "access_denied", retryAfterSeconds: null });
  assert.equal(always.tokenCalls, 2);
  assert.equal(always.count("ReportFights"), 2);
});

test("a refused token request is access_denied and makes no query", async () => {
  const fake = new FakeWcl().standard();
  fake.tokenReply = () => new Response("no", { status: 401 });
  const read = await client(fake).reportFights(CODE);

  assert.deepEqual(read, { ok: false, reason: "access_denied", retryAfterSeconds: null });
  assert.equal(fake.calls.length, 0);
});

test("a GraphQL error with part of the data is a partial result", async () => {
  const fake = new FakeWcl().on("ReportFights", () => Response.json({ data: { reportData: { report: reportBody() } }, errors: [{ message: "A part of the report could not be read." }] }));
  const read = await client(fake).reportFights(CODE);

  assert.equal(read.ok, true);
  assert.equal(read.ok && read.partial, true);
});

test("GraphQL errors with no data are mapped to a plain failure, and a missing report is not_found", async () => {
  const cases: readonly (readonly [string, string])[] = [["You do not have permission to view this report.", "access_denied"], ["This report does not exist.", "not_found"], ["You have used too many points.", "rate_limited"], ["Something odd.", "invalid_response"]];

  for (const [message, reason] of cases) {
    const fake = new FakeWcl().on("ReportFights", () => Response.json({ data: null, errors: [{ message }] }));
    const read = await client(fake).reportFights(CODE);

    assert.equal(read.ok, false);
    assert.equal(!read.ok && read.reason, reason, message);
  }

  const missing = new FakeWcl().on("ReportFights", () => ({ reportData: { report: null } }));

  assert.equal(await client(missing).reportFights(CODE).then(read => !read.ok && read.reason), "not_found");
});

test("a call that is too slow ends as a temporary failure", async () => {
  const fake = new FakeWcl();
  fake.on("ReportFights", () => { throw new Error("handler must not run"); });

  const slow: typeof fetch = (input, init) => input === "https://www.warcraftlogs.com/oauth/token"
    ? fake.fetch(input, init)
    : new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))));

  const wcl = wrapClient(fixture().db, { fetch: slow, now, timeoutMs: 20 });

  assert.deepEqual(await wcl.reportFights(CODE), { ok: false, reason: "temporary_failure", retryAfterSeconds: null });
});

test("a 429 gives the wait of the provider, and a 5xx is temporary", async () => {
  const limited = new FakeWcl().on("ReportFights", () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }));

  assert.deepEqual(await client(limited).reportFights(CODE), { ok: false, reason: "rate_limited", retryAfterSeconds: 30 });

  const broken = new FakeWcl().on("ReportFights", () => new Response("oops", { status: 503 }));

  assert.equal(await client(broken).reportFights(CODE).then(read => !read.ok && read.reason), "temporary_failure");
});

test("a redirect is a failure and the bot does not follow it", async () => {
  const fake = new FakeWcl().on("ReportFights", () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/steal" } }));
  const read = await client(fake).reportFights(CODE);

  assert.equal(!read.ok && read.reason, "invalid_response");
  assert.equal(fake.calls.length, 1);
});

test("a reply that is too large or has the wrong shape is invalid_response", async () => {
  const huge = new FakeWcl().on("ReportFights", () => new Response("x".repeat(1_100_000), { status: 200 }));

  assert.equal(await client(huge).reportFights(CODE).then(read => !read.ok && read.reason), "invalid_response");

  const wrong = new FakeWcl().on("ReportFights", () => ({ reportData: { report: { code: 7 } } }));

  assert.equal(await client(wrong).reportFights(CODE).then(read => !read.ok && read.reason), "invalid_response");
});

test("the fake transport fails on a call that a test did not plan", async () => {
  const fake = new FakeWcl().standard();

  await assert.rejects(fake.fetch("https://evil.example.test/", { method: "POST" }), /Unexpected outbound call/u);
  const unplanned = new FakeWcl();

  assert.equal(await client(unplanned).reportFights(CODE).then(read => !read.ok && read.reason), "temporary_failure");
  assert.deepEqual(unplanned.unexpected, ["ReportFights"]);
  assert.deepEqual(fake.unexpected, ["https://evil.example.test/"]);
});

test("late quota replies cannot reopen optional reads or shorten a 429 wait", async () => {
  const { db } = fixture();
  const budget = wrapBudget(db, now);
  const quota = { limitPerHour: 1_000, pointsSpentThisHour: 801, pointsResetIn: 600 };
  await budget.record(quota);
  await budget.record({ ...quota, pointsSpentThisHour: 799 });
  assert.equal(await budget.admit("optional"), 600);
  await budget.defer(30);
  await budget.defer(10);
  await budget.record({ ...quota, pointsSpentThisHour: 802 });
  assert.equal(await budget.admit("essential"), 30);
  const later = wrapBudget(db, () => now() + 31_000);
  assert.equal(await later.admit("essential"), null);
  assert.equal(await later.admit("optional"), 569);
  const next = wrapBudget(db, () => now() + 601_000);
  await next.record({ ...quota, pointsSpentThisHour: 1 });
  assert.equal(await next.admit("optional"), null);
});

test("optional reads wait when the hour is nearly spent, essential reads go on, and the hour ends", async () => {
  const { db } = fixture();
  const budget = wrapBudget(db, now);
  const fake = new FakeWcl().standard().on("GuildReports", () => ({ reportData: { reports: { has_more_pages: false, data: [] } }, rateLimitData: QUOTA }));
  const wcl = client(fake, { db, budget: budget.effect });

  assert.equal((await wcl.guildReports(0, 1, 1)).ok, true);
  await budget.record({ limitPerHour: 1_000, pointsSpentThisHour: 850, pointsResetIn: 600 });

  const deferred = await wcl.guildReports(0, 1, 1);

  assert.deepEqual(deferred, { ok: false, reason: "deferred", retryAfterSeconds: 600 });
  assert.equal(fake.count("GuildReports"), 1);
  assert.equal((await wcl.reportFights(CODE, "essential")).ok, true);

  await budget.record({ limitPerHour: 1_000, pointsSpentThisHour: 960, pointsResetIn: 600 });
  assert.deepEqual(await wcl.reportFights(CODE, "essential"), { ok: false, reason: "deferred", retryAfterSeconds: 600 });

  const later = wrapClient(db, { fetch: fake.fetch, now: () => now() + 700_000, budget: d1Budget(() => now() + 700_000) });

  assert.equal((await later.guildReports(0, 1, 1)).ok, true);
});

test("the guild search asks for the tag of each report in the same call, and a report with no tag has none", async () => {
  const fake = new FakeWcl().standard().on("GuildReports", () => ({ reportData: { reports: { has_more_pages: false, data: [
    { code: "AbCdEfGh12345678", title: "Hyjal", startTime: 1, endTime: 2, guild: { id: 835194 }, guildTag: { id: 91, name: "Onyx" }, zone: null },
    { code: "ZyXwVuTs98765432", title: "Hyjal", startTime: 1, endTime: 2, guild: { id: 835194 }, guildTag: null, zone: null },
    { code: "QwErTyUi12345678", title: "Hyjal", startTime: 1, endTime: 2, guild: { id: 835194 }, zone: null },
  ] } }, rateLimitData: QUOTA }));

  const read = await client(fake).guildReports(0, 1, 1);

  assert.ok(read.ok);
  assert.deepEqual(read.value.reports.map(report => report.guildTag?.name ?? null), ["Onyx", null, null]);
  assert.equal(fake.count("GuildReports"), 1);
  assert.match(fake.calls[0]?.query ?? "", /guild \{ id \} guildTag \{ id name \} zone/u);

  const broken = new FakeWcl().standard().on("GuildReports", () => ({ reportData: { reports: { has_more_pages: false, data: [{ code: "AbCdEfGh12345678", title: "Hyjal", startTime: 1, endTime: 2, guildTag: { name: 5 } }] } }, rateLimitData: QUOTA }));

  assert.equal((await client(broken).guildReports(0, 1, 1)).ok, false, "a tag of the wrong shape is a failure, not a guess");
});

test("the client calls the transport as a plain function, as the Worker fetch needs", async () => {
  const fake = new FakeWcl().standard();
  const wcl = wrapClient(fixture().db, { fetch: strictThis(fake.fetch), now });
  const read = await wcl.reportFights(CODE);

  assert.equal(read.ok, true, "a transport that fails on a method call must still work");
  assert.equal(fake.tokenCalls, 1);
  assert.equal(fake.count("ReportFights"), 1);
});

test("the numbers of the hour are kept when the answer has no usable data", async () => {
  const { db } = fixture();
  const budget = d1Budget(now);
  const fake = new FakeWcl().on("ReportFights", () => Response.json({ data: { reportData: null, rateLimitData: { limitPerHour: 9_000, pointsSpentThisHour: 950, pointsResetIn: 600 } }, errors: [{ message: "Something odd." }] }));
  const read = await client(fake, { db, budget }).reportFights(CODE);

  assert.equal(read.ok, false);
  assert.deepEqual({ ...await db.prepare("SELECT limit_per_hour, spent FROM wcl_budget WHERE id = 1").first() }, { limit_per_hour: 9_000, spent: 950 });
});

test("a 429 is kept in the budget, so the next call waits and makes no request", async () => {
  const { db } = fixture();
  const budget = wrapBudget(db, now);
  const fake = new FakeWcl().standard().on("GuildReports", () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }));
  const wcl = client(fake, { db, budget: budget.effect });

  assert.deepEqual(await wcl.guildReports(0, 1, 1), { ok: false, reason: "rate_limited", retryAfterSeconds: 30 });
  assert.deepEqual(await wcl.guildReports(0, 1, 1), { ok: false, reason: "deferred", retryAfterSeconds: 30 });
  assert.deepEqual(await wcl.reportFights(CODE, "essential"), { ok: false, reason: "deferred", retryAfterSeconds: 30 });
  assert.equal(fake.count("GuildReports"), 1);
  assert.equal(fake.count("ReportFights"), 0);

  const later = wrapClient(db, { fetch: fake.fetch, now: () => now() + 31_000, budget: d1Budget(() => now() + 31_000) });

  assert.equal((await later.reportFights(CODE, "essential")).ok, true, "after the wait the call goes again");
});

function unreadReply(init: ResponseInit) {
  const state = { closed: false };
  const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(8)); }, cancel() { state.closed = true; } });

  return { response: new Response(body, init), state };
}

test("a body that the bot does not read is closed: a redirect and a reply that is too large", async () => {
  const redirect = unreadReply({ status: 302, headers: { location: "https://evil.example.test/" } });
  const large = unreadReply({ status: 200, headers: { "content-length": "5000000" } });
  const fake = new FakeWcl().on("ReportFights", (_variables, call) => call === 1 ? redirect.response : large.response);
  const wcl = client(fake);

  assert.equal(await wcl.reportFights(CODE).then(read => !read.ok && read.reason), "invalid_response");
  assert.equal(await wcl.reportFights(CODE).then(read => !read.ok && read.reason), "invalid_response");
  assert.equal(redirect.state.closed, true, "the body of a redirect is cancelled");
  assert.equal(large.state.closed, true, "the body of a reply that is too large is cancelled");
});

test("a budget that cannot be read rejects the call with its own error and sends nothing", async () => {
  const fake = new FakeWcl().standard();
  const broken = new Error("budget read failed");
  const budget: ReturnType<typeof d1Budget> = { admit: () => Effect.fail(new D1Failed({ operation: "log-budget.readBlockUntil", cause: broken })), record: () => Effect.void, defer: () => Effect.void };

  await assert.rejects(client(fake, { budget }).reportFights(CODE), error => error === broken);
  assert.equal(fake.tokenCalls, 0);
  assert.equal(fake.calls.length, 0);
});

test("two operations in a row share one stored D1 token, and an expired row requests a new token", async t => {
  const { database, db } = fixture();
  t.after(() => database.close());
  const fake = new FakeWcl().standard();
  fake.tokenReply = call => Response.json({ access_token: `token-${call}`, token_type: "bearer", expires_in: 3_600 });
  const baseMs = now();

  const first = wrapClient(db, { fetch: fake.fetch, now: () => baseMs });
  assert.equal((await first.reportFights(CODE)).ok, true);

  const second = wrapClient(db, { fetch: fake.fetch, now: () => baseMs + 60_000 });
  assert.equal((await second.reportFights(CODE)).ok, true);
  assert.equal(fake.tokenCalls, 1);
  assert.deepEqual(fake.authorizations.filter(header => header?.startsWith("Bearer")), ["Bearer token-1", "Bearer token-1"]);

  const atMargin = wrapClient(db, { fetch: fake.fetch, now: () => baseMs + 3_540_000 });
  assert.equal((await atMargin.reportFights(CODE)).ok, true);
  assert.equal(fake.tokenCalls, 2);
  assert.equal(fake.authorizations.filter(header => header?.startsWith("Bearer"))[2], "Bearer token-2");

  const stored = database.prepare("SELECT token, expires_at FROM wcl_token WHERE id = 1").get();
  assert.deepEqual({ ...stored }, { token: "token-2", expires_at: baseMs + 7_080_000 });

  database.prepare("UPDATE wcl_token SET expires_at = ? WHERE id = 1").run(baseMs);
  const expired = wrapClient(db, { fetch: fake.fetch, now: () => baseMs + 1 });
  assert.equal((await expired.reportFights(CODE)).ok, true);
  assert.equal(fake.tokenCalls, 3);
  assert.equal(fake.authorizations.filter(header => header?.startsWith("Bearer"))[3], "Bearer token-3");
});

test("concurrent identical dynamic table queries share one request while different options do not", async () => {
  const fake = new FakeWcl().standard();
  const wcl = client(fake);
  const sharedOptions: ReadOptions = { by: "Source", from: 1_000, to: 5_000 };
  const otherOptions: ReadOptions = { by: "Target", from: 1_000, to: 5_000 };

  const [first, second, different] = await Promise.all([
    wcl.table(CODE, 2, "Deaths", "essential", sharedOptions),
    wcl.table(CODE, 2, "Deaths", "essential", sharedOptions),
    wcl.table(CODE, 2, "Deaths", "essential", otherOptions),
  ]);

  assert.deepEqual(first, second);
  assert.equal(different.ok, true);
  assert.equal(fake.count("FightTable"), 2);
});

test("concurrent reads across different result families return their respective results", async () => {
  const fake = new FakeWcl().standard()
    .on("GuildReports", () => ({ reportData: { reports: { has_more_pages: false, data: [] } }, rateLimitData: QUOTA }))
    .on("FightEvents", () => ({ reportData: { report: { events: { data: [{ type: "death" }], nextPageTimestamp: null } } }, rateLimitData: QUOTA }))
    .on("ReportActors", () => ({ reportData: { report: { masterData: { actors: [{ id: 11, name: "Nix", type: "Player", subType: "Mage" }] } } }, rateLimitData: QUOTA }));

  const wcl = client(fake);

  const [fights, guild, table, events, actors] = await Promise.all([
    wcl.reportFights(CODE),
    wcl.guildReports(0, 1, 1),
    wcl.table(CODE, 2, "Deaths"),
    wcl.events(CODE, 2, "Deaths", 0, 10_000),
    wcl.actors(CODE),
  ]);

  assert.ok(fights.ok);
  assert.equal(fights.value.code, CODE);
  assert.ok(guild.ok);
  assert.equal(guild.value.hasMore, false);
  assert.ok(table.ok);
  assert.deepEqual(table.value, tableBody("Deaths", 2));
  assert.ok(events.ok);
  assert.equal(events.value.next, null);
  assert.ok(actors.ok);
  assert.deepEqual(actors.value, [{ id: 11, name: "Nix", type: "Player", subType: "Mage" }]);
});

test("omitted event filter stays absent and distinct filters do not share", async () => {
  const fake = new FakeWcl().on("FightEvents", () => ({ reportData: { report: { events: { data: [], nextPageTimestamp: null } } }, rateLimitData: QUOTA }));
  const wcl = client(fake);

  const reads = await Promise.all([
    wcl.events(CODE, 2, "Deaths", 0, 10_000),
    wcl.events(CODE, 2, "Deaths", 0, 10_000, "essential", { filter: "ability.id = 1" }),
    wcl.events(CODE, 2, "Deaths", 0, 10_000, "essential", { filter: "ability.id = 2" }),
  ]);

  assert.deepEqual(reads.map(read => read.ok), [true, true, true]);
  assert.equal(fake.count("FightEvents"), 3);

  const eventCalls = fake.calls.filter(call => call.operation === "FightEvents");
  const unfiltered = eventCalls.find(call => !("filter" in call.variables));
  assert.ok(unfiltered);
  assert.equal(unfiltered.query.includes("filterExpression"), false);
  assert.deepEqual(
    eventCalls.flatMap(call => call.variables["filter"] === undefined ? [] : [String(call.variables["filter"])]).sort(),
    ["ability.id = 1", "ability.id = 2"],
  );
});

test("a stopped waiter leaves the shared read active, and a lease failure reaches all waiters and permits a later retry", async () => {
  const { db } = fixture();
  const fake = new FakeWcl().standard();
  let release = (): void => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = (): void => undefined;
  const queryStarted = new Promise<void>(resolve => { started = resolve; });

  const heldTransport: typeof fetch = async (input, init) => {
    if (String(input) === "https://www.warcraftlogs.com/api/v2/client") {
      started();
      await held;
    }

    return fake.fetch(input, init);
  };

  await withTestStores(db, async stores => {
    const wcl = createWclClient(config, { fetch: heldTransport, now });

    await runWithStores(stores, Effect.gen(function* () {
      const first = yield* Effect.forkChild(wcl.table(CODE, 2, "Deaths"));
      const second = yield* Effect.forkChild(wcl.table(CODE, 2, "Deaths"));

      yield* Effect.promise(() => queryStarted);
      yield* Fiber.interrupt(first);
      release();

      const result = yield* Fiber.join(second);
      assert.equal(result.ok, true);
    }));
  });

  assert.equal(fake.count("FightTable"), 1);

  const leaseFake = new FakeWcl().standard();
  let leaseAttempts = 0;
  let releaseLease = (): void => undefined;
  const leaseHeld = new Promise<void>(resolve => { releaseLease = resolve; });
  let leaseStarted = (): void => undefined;
  const leaseBegan = new Promise<void>(resolve => { leaseStarted = resolve; });

  const leaseTransport: WclTransport = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => leaseFake.fetch(input, init),
    {
      around: (call, send) => Effect.suspend(() => {
        leaseAttempts += 1;

        if (leaseAttempts === 1) {
          leaseStarted();

          return Effect.promise(() => leaseHeld).pipe(Effect.andThen(Effect.fail(new LeaseLost("lease expired"))));
        }

        return send(call);
      }),
    } satisfies Pick<WclTransport, "around">,
  );

  await withTestStores(db, async stores => {
    const wcl = createWclClient(config, { fetch: leaseTransport, now });

    await runWithStores(stores, Effect.gen(function* () {
      const first = yield* Effect.forkChild(Effect.exit(wcl.table(CODE, 3, "Deaths")));
      const second = yield* Effect.forkChild(Effect.exit(wcl.table(CODE, 3, "Deaths")));

      yield* Effect.promise(() => leaseBegan);
      releaseLease();

      const firstExit = yield* Fiber.join(first);
      const secondExit = yield* Fiber.join(second);

      assert.equal(Exit.isFailure(firstExit), true);
      assert.equal(Exit.isFailure(secondExit), true);

      if (Exit.isFailure(firstExit)) assert.equal(Cause.squash(firstExit.cause) instanceof LeaseLost, true);

      if (Exit.isFailure(secondExit)) assert.equal(Cause.squash(secondExit.cause) instanceof LeaseLost, true);
      assert.equal(leaseAttempts, 1);

      const retry = yield* wcl.table(CODE, 3, "Deaths");
      assert.equal(retry.ok, true);
    }));
  });
});
