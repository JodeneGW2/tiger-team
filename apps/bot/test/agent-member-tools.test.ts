import { quietStack } from "./quiet-stack.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { startSeason } from "../src/domain/quartermaster.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPrepared } from "./run-effect.ts";

const MEMBER = fixtureId("member.m08");

const OFFICER = fixtureId("member.m02");

const GM = fixtureId("member.m01");

const NOW = "2026-11-09T18:00:00.000Z";

type ToolArguments = Readonly<Record<string, string | number | boolean | readonly string[]>>;

const result = looseStruct({ outcome: Schema.optional(Schema.String), error: Schema.optional(Schema.String), message: Schema.optional(Schema.String) });

interface Opened {
  readonly stack: Stack;
  readonly id: string;
  readonly call: (family: string, tool: string, args: ToolArguments, options?: { readonly callId?: string; readonly now?: string }) => Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }>;
  readonly json: (family: string, tool: string, args: ToolArguments, options?: { readonly callId?: string; readonly now?: string }) => Promise<typeof result.Type>;
}

async function open(author: string, shared?: Stack): Promise<Opened> {
  const stack = shared ?? quietStack();
  const channel = stack.sim.openDm(author);
  const id = stack.sim.say(channel, author, "hello");
  await stack.hook(id, channel, author, "hello", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", id);
  const claims = { v: 1, requester: author, guild: GUILD_ID, channel, dm: true, run: id } as const;

  const call: Opened["call"] = async (family, tool, args, options = {}) => {
    const at = options.now ?? NOW;
    stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(at, id);
    const token = await signRunToken(RUN_TOKEN_SECRET, { ...claims, exp: Math.floor(Date.parse(at) / 1_000) + RUN_TOKEN_SECONDS });
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: options.callId ?? crypto.randomUUID(), arguments: JSON.stringify(args) }) }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), at));
    const body: { text?: string; isError?: boolean; error?: string } = await response.json();

    return { status: response.status, text: body.text ?? body.error ?? "", isError: body.isError ?? true };
  };

  return { stack, id, call, json: async (family, tool, args, options) => Schema.decodeUnknownSync(result)(JSON.parse((await call(family, tool, args, options)).text)) };
}

async function withRaids(author: string, shared?: Stack): Promise<Opened> {
  const run = await open(author, shared);

  if (shared === undefined) {
    run.stack.setRaids("base");
    run.stack.database.prepare("DELETE FROM signups").run();
  }

  return run;
}

const signupRows = (run: Opened, raid: number, member = MEMBER) => run.stack.database.prepare("SELECT character_id, state FROM signups WHERE raid_id = ? AND member_id = ?").all(raid, member).map(row => ({ character: Number(row["character_id"]), state: String(row["state"]) }));

const mainId = (run: Opened, member = MEMBER) => Number(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(member)?.["id"]);

test("the member tools are in the registry with the right family and no officer flag", () => {
  assert.deepEqual(AGENT_TOOLS.join_run, { access: "write", who: "member", where: "anywhere", private: true });
  assert.deepEqual(AGENT_TOOLS.file_my_time_off, { access: "write", who: "member", where: "anywhere", private: true });
  assert.deepEqual(AGENT_TOOLS.remove_my_time_off, { access: "write", who: "member", where: "anywhere", private: true });

  for (const name of ["my_time_off", "my_loot", "loot_item", "my_attendance"] as const) assert.deepEqual(AGENT_TOOLS[name], { access: "read", who: "member", where: "anywhere", private: true }, name);
  assert.deepEqual(AGENT_TOOLS.bis_list, { access: "read", who: "member", where: "anywhere", private: false });
});

test("each member tool refuses the wrong family and a call without a token", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());

  for (const name of ["join_run", "file_my_time_off", "remove_my_time_off"]) assert.equal((await run.call("read", name, {})).status, 403, `${name} is a write tool`);

  for (const name of ["my_time_off", "my_loot", "loot_item", "bis_list", "my_attendance"]) assert.equal((await run.call("write", name, {})).status, 403, `${name} is a read tool`);
  assert.equal(signupRows(run, 1).length, 0);
});

test("join_run rejects mixed signup fields and the retired route cannot change a signup", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const raid = { raid: 1, state: "in" };
  const eventId = "abcdef0123456789";

  for (const family of ["read", "write"]) assert.equal((await run.call(family, "set_my_signup", raid)).status, 404);

  for (const args of [
    { ...raid, eventId }, { ...raid, option: "Tank" }, { ...raid, withdraw: false },
    { eventId, characterId: mainId(run) }, { eventId, state: "out" }, { eventId, raid: 1 },
  ]) {
    assert.match((await run.json("write", "join_run", args)).error ?? "", /Nothing was changed/u);
  }

  assert.deepEqual(signupRows(run, 1), []);
  assert.equal((await run.json("write", "join_run", raid)).outcome, "signed");
});

test("a tool call saves its progress line in the run before it runs; a quiet tool leaves the line alone", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const line = () => run.stack.database.prepare("SELECT tool_now FROM bot_runs WHERE run_id = ?").get(run.id)?.["tool_now"];

  assert.equal(line(), null);
  await run.call("write", "join_run", { raid: 1, state: "in" });
  assert.equal(line(), "Updating your signup.");

  run.stack.database.prepare("UPDATE bot_requests SET request_text = ? WHERE message_id = ?").run("what is best in slot for holy?", run.id);
  await run.call("read", "bis_list", { spec: "holy" });
  assert.equal(line(), "Checking the holy best-in-slot list.");

  await run.call("write", "react", { emoji: "x" });
  assert.equal(line(), "Checking the holy best-in-slot list.", "react is quiet");
});

test("a member signs up with the main, a repeat changes nothing, and a withdrawal and its repeat are safe", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const main = mainId(run);

  const first = await run.json("write", "join_run", { raid: 1, state: "in" });
  assert.equal(first.outcome, "signed");
  assert.deepEqual(signupRows(run, 1), [{ character: main, state: "in" }]);

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in" })).outcome, "unchanged", "a repeat of the call");
  assert.equal(signupRows(run, 1).length, 1);

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" })).outcome, "withdrawn");
  assert.deepEqual(signupRows(run, 1), [{ character: main, state: "out" }]);
  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" })).outcome, "unchanged", "a repeat of the withdrawal");
  run.stack.database.exec("UPDATE raids SET is_optional = 1 WHERE id = 2");
  assert.equal((await run.json("write", "join_run", { raid: 2, state: "out" })).outcome, "unchanged", "no optional signup to withdraw");
  assert.equal(signupRows(run, 2).length, 0, "no implicit seat for an optional raid");

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in" })).outcome, "signed", "signing up again after a withdrawal");
  assert.deepEqual(signupRows(run, 1), [{ character: main, state: "in" }]);
  assert.ok(run.stack.toolCalls(run.id).some(call => call.tool === "join_run"), "the call is in the trace");
});

test("a member picks one of their own characters; the signup takes its role; another member's character is refused", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Hesperalt', 'Quill', 'warrior', 'arms', 'melee', 0)").run(MEMBER);
  const alt = Number(run.stack.database.prepare("SELECT id FROM characters WHERE first_name = 'Hesperalt'").get()?.["id"]);
  const foreign = mainId(run, OFFICER);

  const refused = await run.json("write", "join_run", { raid: 1, state: "in", characterId: foreign });
  assert.match(refused.error ?? "", /not one of the caller's active characters/u);
  assert.equal(signupRows(run, 1).length, 0, "nothing was written for the character of another member");

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in", characterId: alt }, { callId: "alt" })).outcome, "signed");
  assert.match((await run.call("read", "web_search", { scope: "general", query: "Hesperalt Quill" })).text, /private guild data/u);
  assert.equal(run.stack.searches.length, 0);
  assert.deepEqual(signupRows(run, 1), [{ character: alt, state: "in" }]);
  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in", characterId: alt })).outcome, "unchanged");

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in" })).outcome, "signed");
  assert.deepEqual(signupRows(run, 1), [{ character: mainId(run), state: "in" }]);

  run.stack.database.prepare("UPDATE characters SET archived_at = ? WHERE id = ?").run(NOW, alt);
  assert.match((await run.json("write", "join_run", { raid: 2, state: "in", characterId: alt })).error ?? "", /not one of the caller's active characters/u, "an archived character");
});

test("a signup changes only the caller's own row", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  run.stack.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(OFFICER, mainId(run, OFFICER), NOW);

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" })).outcome, "withdrawn");
  assert.deepEqual(signupRows(run, 1, OFFICER), [{ character: mainId(run, OFFICER), state: "in" }]);
  assert.equal((await run.call("write", "join_run", { raid: 1, state: "in", memberId: OFFICER })).text.includes("Nothing was changed"), true, "no member argument exists");
  assert.deepEqual(signupRows(run, 1, MEMBER), [{ character: 0, state: "out" }]);
});

test("a signup refuses bad input, a missing raid, a closed raid, a past raid, and a rank that cannot sign up", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());

  for (const bad of [{}, { raid: 1 }, { state: "in" }, { raid: 0, state: "in" }, { raid: 1.5, state: "in" }, { raid: 1, state: "tentative" }, { raid: 1, state: "in", extra: 1 }, { raid: 1, state: "out", characterId: 3 }, { raid: "1", state: "in" }]) {
    assert.match((await run.json("write", "join_run", bad)).error ?? "", /Nothing was changed/u, JSON.stringify(bad));
  }

  assert.match((await run.json("write", "join_run", { raid: 999, state: "in" })).error ?? "", /not available/u);
  run.stack.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 2").run();
  assert.match((await run.json("write", "join_run", { raid: 2, state: "in" }, { now: "2026-12-14T03:00:00.000Z" })).error ?? "", /Signups are closed for that raid/u);
  assert.match((await run.json("write", "join_run", { raid: 1, state: "in" }, { now: "2026-12-14T03:00:00.000Z" })).error ?? "", /already started/u);
  run.stack.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 3").run();
  assert.match((await run.json("write", "join_run", { raid: 3, state: "in" })).error ?? "", /cancelled/u);
  run.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);
  assert.match((await run.json("write", "join_run", { raid: 1, state: "in" })).error ?? "", /Only Raiders/u);
  assert.equal(signupRows(run, 1).length + signupRows(run, 2).length + signupRows(run, 3).length, 0);
});

test("a withdrawal within two days of the raid puts one line in the bot log, and a repeat does not add another", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const late = "2026-12-12T20:00:00.000Z";
  const joined = await run.json("write", "join_run", { raid: 1, state: "in" }, { now: late });

  assert.equal(joined.outcome, "signed");
  assert.equal(joined.placement, "confirmed");
  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" }, { now: late })).outcome, "withdrawn");
  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" }, { now: late })).outcome, "unchanged");
  const lines = run.stack.database.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'withdraw:%'").all();

  assert.equal(lines.length, 1);
  assert.match(String(lines[0]?.["line"]), /Hesper Quill withdrew from .* raid \(late\)/u);

  const joinedAgain = await run.json("write", "join_run", { raid: 1, state: "in" }, { now: late });

  assert.equal(joinedAgain.outcome, "signed");
  assert.equal(joinedAgain.placement, "confirmed");
  const second = { now: late, callId: "second-withdrawal" };

  assert.equal((await run.json("write", "join_run", { raid: 1, state: "out" }, second)).outcome, "withdrawn");
  await run.json("write", "join_run", { raid: 1, state: "out" }, second);
  assert.equal(run.stack.database.prepare("SELECT key FROM bot_log_events WHERE key LIKE 'withdraw:%'").all().length, 2, "each withdrawal in the same request has its own log entry");
});

const notices = Schema.Struct({ count: Schema.Finite, notices: Schema.Array(Schema.Struct({ noticeId: Schema.String, from: Schema.String, to: Schema.String, reason: Schema.String })) });

const absences = (run: Opened, member = MEMBER) => run.stack.database.prepare("SELECT from_date, to_date, reason_class FROM absences WHERE member_id = ? ORDER BY id").all(member).map(row => ({ from: String(row["from_date"]), to: String(row["to_date"]), reason: String(row["reason_class"]) }));

test("a member files time off: the notice is saved, the signups inside the dates are withdrawn, the log gets a line, and a repeat is safe", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  assert.deepEqual(Schema.decodeUnknownSync(notices)(JSON.parse((await run.call("read", "my_time_off", {})).text)).notices, []);
  assert.equal((await run.json("write", "join_run", { raid: 1, state: "in" })).outcome, "signed");
  assert.equal((await run.json("write", "join_run", { raid: 3, state: "in" })).outcome, "signed");

  const filed = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, withdrawnSignups: Schema.Finite }))(JSON.parse((await run.call("write", "file_my_time_off", { from: "2026-12-12", to: "2026-12-14", reason: "family" })).text));
  assert.equal(filed.outcome, "saved");
  assert.equal(filed.withdrawnSignups, 1);
  assert.deepEqual(absences(run), [{ from: "2026-12-12", to: "2026-12-14", reason: "family" }]);
  assert.deepEqual(signupRows(run, 1).map(row => row.state), ["out"]);
  assert.deepEqual(signupRows(run, 3).map(row => row.state), ["in"], "a raid outside the dates is kept");
  assert.match(String(run.stack.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'away:%'").get()?.["line"]), /Hesper Quill away Dec 12–14 \(family\)/u);

  const again = await run.json("write", "file_my_time_off", { from: "2026-12-12", to: "2026-12-14", reason: "work" });
  assert.equal(again.outcome, "unchanged");
  assert.equal(absences(run).length, 1, "a repeat writes no second notice");
  assert.equal(run.stack.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'away:%'").get()?.["n"], 1);

  const read = Schema.decodeUnknownSync(notices)(JSON.parse((await run.call("read", "my_time_off", {})).text));
  assert.deepEqual(read.notices.map(({ from, to, reason }) => ({ from, to, reason })), [{ from: "2026-12-12", to: "2026-12-14", reason: "family" }]);
});

test("filing time off refuses bad input, past dates, a reversed range, and a rank that cannot file", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());

  for (const bad of [{}, { from: "2026-12-12", to: "2026-12-14" }, { from: "12/12", to: "2026-12-14", reason: "work" }, { from: "2026-12-12", to: "2026-12-14", reason: "holiday" }, { from: "2026-12-12", to: "2026-12-14", reason: "work", memberId: OFFICER }, { from: "2026-02-30", to: "2026-12-14", reason: "work" }]) {
    assert.match((await run.json("write", "file_my_time_off", bad)).error ?? "", /Nothing was changed/u, JSON.stringify(bad));
  }

  assert.match((await run.json("write", "file_my_time_off", { from: "2026-12-14", to: "2026-12-12", reason: "work" })).error ?? "", /before the from date/u);
  assert.match((await run.json("write", "file_my_time_off", { from: "2026-10-01", to: "2026-10-03", reason: "work" })).error ?? "", /in the past/u);
  run.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);
  assert.match((await run.json("write", "file_my_time_off", { from: "2026-12-12", to: "2026-12-14", reason: "work" })).error ?? "", /Only raid ranks/u);
  assert.deepEqual(absences(run), []);
});

test("a member removes only their own notice; a notice of another member, a made-up ID and a repeat change nothing", async t => {
  const own = await withRaids(MEMBER);
  const other = await withRaids(OFFICER, own.stack);
  t.after(() => own.stack.close());
  await other.call("write", "file_my_time_off", { from: "2026-12-12", to: "2026-12-14", reason: "travel" });
  await own.call("write", "file_my_time_off", { from: "2026-12-20", to: "2026-12-21", reason: "work" });
  const theirs = Schema.decodeUnknownSync(notices)(JSON.parse((await other.call("read", "my_time_off", {})).text)).notices[0];
  const mine = Schema.decodeUnknownSync(notices)(JSON.parse((await own.call("read", "my_time_off", {})).text)).notices;
  assert.ok(theirs);
  assert.deepEqual(mine.map(item => item.from), ["2026-12-20"], "the read holds only the caller's notices");

  assert.equal((await own.json("write", "remove_my_time_off", { noticeId: theirs.noticeId })).outcome, "not_found", "a notice of another member");
  assert.equal((await own.json("write", "remove_my_time_off", { noticeId: "invented" })).outcome, "not_found");
  assert.match((await own.json("write", "remove_my_time_off", { noticeId: "x", memberId: OFFICER })).error ?? "", /Nothing was changed/u);
  assert.match((await own.json("write", "remove_my_time_off", {})).error ?? "", /Nothing was changed/u);
  assert.equal(absences(own, OFFICER).length, 1, "the notice of the other member is kept");
  assert.equal(absences(own).length, 1);

  const first = mine[0];
  assert.ok(first);
  assert.equal((await own.json("write", "remove_my_time_off", { noticeId: first.noticeId })).outcome, "removed");
  assert.equal((await own.json("write", "remove_my_time_off", { noticeId: first.noticeId })).outcome, "not_found", "a repeat");
  assert.deepEqual(absences(own), []);
});

test("my_loot reads the caller's own record, with and without a season", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  assert.equal((await run.json("read", "my_loot", {})).message, "The loot season has not started.");

  await runEffect(run.stack.env.DB, startSeason({ member_id: GM }, { name: "Season 1", seed: "ab".repeat(16), now: NOW }));
  const season = Schema.decodeUnknownSync(looseStruct({ season: Schema.String, qualified: Schema.Boolean, creditedRaids: Schema.Finite, ledgers: Schema.Array(looseStruct({ ledger: Schema.String })) }))(JSON.parse((await run.call("read", "my_loot", {})).text));

  assert.equal(season.season, "Season 1");
  assert.equal(season.qualified, false);
  assert.equal(season.creditedRaids, 0);
  assert.deepEqual(season.ledgers.map(item => item.ledger).sort(), ["offspec", "ordinary", "prized"]);
  run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.match((await run.json("read", "my_loot", {})).error ?? "", /active members/u);
});

test("loot_standings and loot_history read the lists of every member, with chat parity of /loot standings and /loot history", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());

  for (const name of ["loot_standings", "loot_history"] as const) assert.deepEqual(AGENT_TOOLS[name], { access: "read", who: "member", where: "anywhere", private: true }, name);
  assert.equal((await run.json("read", "loot_standings", {})).message, "The loot season has not started.");
  assert.equal((await run.json("read", "loot_history", {})).message, "The loot season has not started.");

  await runEffect(run.stack.env.DB, startSeason({ member_id: GM }, { name: "Season 1", seed: "ab".repeat(16), now: NOW }));
  const rowFields = { position: Schema.Finite, credit: Schema.String, turn: Schema.Finite, wins: Schema.Finite, qualified: Schema.Boolean, new: Schema.Boolean };
  const row = looseStruct({ ...rowFields, name: Schema.String });
  const lists = Schema.decodeUnknownSync(looseStruct({ season: Schema.String, ledger: Schema.String, members: Schema.Finite, you: Schema.NullOr(looseStruct(rowFields)), rows: Schema.Array(row) }))(JSON.parse((await run.call("read", "loot_standings", { ledger: "prized" })).text));

  assert.equal(lists.season, "Season 1");
  assert.equal(lists.ledger, "prized");
  assert.equal(lists.rows.length, lists.members);
  assert.ok(lists.members > 1, "the caller reads the other members too");
  assert.ok(lists.you !== null, "the caller has a row");
  assert.deepEqual(lists.rows.map(item => item.position), lists.rows.map((_, index) => index + 1));
  assert.match((await run.json("read", "loot_standings", { ledger: "nonsense" })).error ?? "", /ordinary, prized or offspec/u);

  const other = lists.rows.find(item => item.position !== lists.you?.position);
  const history = Schema.decodeUnknownSync(looseStruct({ season: Schema.String, awards: Schema.Array(Schema.Unknown), note: Schema.String }))(JSON.parse((await run.call("read", "loot_history", { member: other?.name ?? "", limit: 5 })).text));

  assert.deepEqual(history.awards, []);
  assert.equal(history.note, "No award matches.");
  assert.match((await run.json("read", "loot_history", { member: "Nobody Atall" })).error ?? "", /No member on the loot lists/u);
  run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.match((await run.json("read", "loot_standings", {})).error ?? "", /active members/u);
});

test("loot_history can filter a previous winner who no longer has a raid rank", async t => {
  const run = await withRaids(MEMBER);

  t.after(() => run.stack.close());
  const started = await runEffect(run.stack.env.DB, startSeason({ member_id: GM }, { name: "Season 1", seed: "ab".repeat(16), now: NOW }));

  assert.equal(started.outcome, "ok");
  const database = run.stack.database;
  const item = "Synthetic Shield";

  database.prepare(`INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id)
    SELECT ?, id, 'Boss', ?, 0, 'delivered', ?, ?, ? FROM raids ORDER BY id LIMIT 1`).run(started.value.season.id, item, GM, NOW, OFFICER);
  const all = Schema.Struct({ awards: Schema.Array(Schema.Struct({ winner: Schema.String, item: Schema.String })) });
  const before = Schema.decodeUnknownSync(all)(JSON.parse((await run.call("read", "loot_history", { item })).text));
  const winner = before.awards[0]?.winner ?? assert.fail("The history must show the prior award");

  database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OFFICER);
  const filtered = await run.call("read", "loot_history", { member: winner, item });
  const result = Schema.decodeUnknownOption(all)(JSON.parse(filtered.text));

  assert.ok(Option.isSome(result), filtered.text);
  assert.deepEqual(result.value, before);
});

test("loot_item shows the group and ledger of a Need claim in the game, the caller's record there, and the last award with its reasons", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const empty = Schema.decodeUnknownSync(looseStruct({ item: Schema.String, ifYouClaimNeed: Schema.Unknown, lastAward: Schema.Unknown }))(JSON.parse((await run.call("read", "loot_item", { item: "Fixture Blade" })).text));
  assert.equal(empty.ifYouClaimNeed, null, "no season yet");
  assert.equal(empty.lastAward, null);

  await runEffect(run.stack.env.DB, startSeason({ member_id: GM }, { name: "Season 1", seed: "cd".repeat(16), now: NOW }));
  const entries = [{ memberId: MEMBER, name: "Hesper Quill", claim: "main", qualified: false, inGroup: true, reason: "Wins: the only claim in its group, so the item is free.", before: { num: "1", den: "3", turn: 2 } }];
  const decided = JSON.stringify({ group: "main", ledger: "ordinary", contested: false, winnerId: MEMBER, entries });
  run.stack.database.prepare("INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, winner_id) VALUES (1, 1, 'Gorrak', 'Fixture Blade', 0, 'delivered', ?, ?, ?, ?, ?)").run(GM, NOW, NOW, decided, MEMBER);

  const read = Schema.decodeUnknownSync(looseStruct({
    ifYouClaimNeed: looseStruct({ group: Schema.String, ledger: Schema.String, yourRecord: looseStruct({ credit: Schema.String, turn: Schema.Finite, of: Schema.Finite }) }),
    lastAward: looseStruct({ winner: Schema.String, group: Schema.String, entries: Schema.Array(looseStruct({ reason: Schema.String, credit: Schema.NullOr(Schema.String) })) }),
  }))(JSON.parse((await run.call("read", "loot_item", { item: "fixture blade" })).text));

  assert.equal(read.ifYouClaimNeed.group, "main");
  assert.equal(read.ifYouClaimNeed.ledger, "ordinary");
  assert.equal(read.ifYouClaimNeed.yourRecord.credit, "0");
  assert.equal(read.lastAward.winner, "Hesper Quill");
  assert.equal(read.lastAward.group, "main");
  assert.deepEqual(read.lastAward.entries.map(entry => entry.credit), ["+1/3"]);
  assert.match((await run.json("read", "loot_item", {})).error ?? "", /item name/u);
  assert.match((await run.json("read", "loot_item", { item: "x".repeat(101) })).error ?? "", /item name/u);
});

test("bis_list reads approved lists only", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());

  assert.match((await run.json("read", "bis_list", { spec: "holy" })).error ?? "", /no approved BiS list/u);
  run.stack.database.prepare("INSERT INTO kb_docs (id, title, source, body_r2_key) VALUES ('kb-bis', 'Priest BiS', 'https://tigerteam.gg/bis', 'kb/bis')").run();
  run.stack.database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, created_at) VALUES (1, 'priest', 'holy', 'phase 1', 1, 'approved', 'kb-bis', ?), (2, 'paladin', 'holy', 'phase 1', 1, 'approved', 'kb-bis', ?), (3, 'priest', 'shadow', 'phase 1', 1, 'draft', 'kb-bis', ?)").run(NOW, NOW, NOW);
  run.stack.database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_name, source) VALUES (1, 'head', 1, 'Fixture Circlet', 'Gorrak'), (2, 'head', 1, 'Fixture Helm', 'Gorrak'), (3, 'head', 1, 'Draft Hood', 'Nowhere')").run();

  const lists = looseStruct({ lists: Schema.Array(looseStruct({ class: Schema.String, items: Schema.Array(looseStruct({ item: Schema.String })) })) });
  const priest = Schema.decodeUnknownSync(lists)(JSON.parse((await run.call("read", "bis_list", { spec: "holy", class: "Priest" })).text));
  assert.deepEqual(priest.lists.map(list => [list.class, list.items.map(item => item.item)]), [["priest", ["Fixture Circlet"]]]);
  assert.equal(Schema.decodeUnknownSync(lists)(JSON.parse((await run.call("read", "bis_list", { spec: "holy" })).text)).lists.length, 2, "both classes when none is named");
  assert.match((await run.json("read", "bis_list", { spec: "shadow" })).error ?? "", /no approved BiS list/u, "a draft list is never shown");
  assert.match((await run.json("read", "bis_list", { spec: "holy", class: "mage" })).error ?? "", /no approved BiS list/u);
  assert.match((await run.json("read", "bis_list", { spec: "holy", extra: 1 })).error ?? "", /short words/u);
  assert.match((await run.json("read", "bis_list", {})).error ?? "", /no approved BiS list/u);
  run.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);
  assert.match((await run.json("read", "bis_list", { spec: "holy" })).error ?? "", /raid ranks/u);
});

test("my_attendance reads only the caller's recorded raids, newest first, with totals", async t => {
  const run = await withRaids(MEMBER);
  t.after(() => run.stack.close());
  const insert = run.stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, NULL, ?, ?, ?, ?)");
  insert.run(1, MEMBER, "present", 120, OFFICER, NOW);
  insert.run(2, MEMBER, "late", 90, OFFICER, NOW);
  insert.run(3, MEMBER, "no_show", null, OFFICER, NOW);
  insert.run(1, OFFICER, "present", 120, GM, NOW);
  const attendanceRead = looseStruct({ recorded: Schema.Finite, totals: Schema.Record(Schema.String, Schema.Finite), raids: Schema.Array(looseStruct({ raid: Schema.Finite, status: Schema.String })) });

  const all = Schema.decodeUnknownSync(attendanceRead)(JSON.parse((await run.call("read", "my_attendance", {})).text));
  assert.equal(all.recorded, 3);
  assert.deepEqual(all.totals, { present: 1, late: 1, no_show: 1 });
  assert.deepEqual(all.raids.map(row => [row.raid, row.status]), [[3, "no_show"], [2, "late"], [1, "present"]]);
  assert.equal(Schema.decodeUnknownSync(attendanceRead)(JSON.parse((await run.call("read", "my_attendance", { limit: 1 })).text)).raids.length, 1);
  assert.match((await run.json("read", "my_attendance", { limit: 31 })).error ?? "", /limit/u);
  assert.match((await run.json("read", "my_attendance", { member: OFFICER })).error ?? "", /limit/u, "no member argument exists");
  assert.equal(JSON.stringify(all).includes("Brindle"), false, "nothing of another member");
});
