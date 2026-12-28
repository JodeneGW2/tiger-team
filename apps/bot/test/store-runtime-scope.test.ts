import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Schema from "effect/Schema";
import { signRunToken } from "@tiger/core/run-token";
import { fixtureId } from "../corpus/world.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { runPure } from "./run-effect.ts";
import { quietStack } from "./quiet-stack.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { effectTools } from "./bound-tools.ts";

const GM = fixtureId("member.m01");

const OFFICER = fixtureId("member.m02");

const MEMBER = fixtureId("member.m07");

const NOW = "2026-12-10T19:00:00.000Z";

test("guild_facts opens one disposed store runtime for officer summary, named lookup, raids, and roster", async t => {
  const stack = quietStack(12);
  stack.now = NOW;
  t.after(() => { stack.close(); });
  const tracker = trackAllStores(t);

  const tool = guildFactsTool({ requester: OFFICER, now: NOW });

  assert.ok(tool.definition.function.name === "guild_facts");

  const runFacts = async (args: string) => {
    tracker.reset();
    const reply = await runPure(effectTools(stack.env.DB, tool).run(args));
    tracker.assertOpens(1, args);

    return JSON.parse(reply);
  };

  const summary = await runFacts(JSON.stringify({ topic: "members" }));
  assert.equal(summary.topic, "members");
  assert.ok(summary.officerCounts !== undefined);

  const named = await runFacts(JSON.stringify({ topic: "members", query: "Garrick" }));
  assert.equal(named.topic, "members");
  assert.ok(Array.isArray(named.matches) && named.matches.length >= 1, "named lookup must match a fixture member");

  const raids = await runFacts(JSON.stringify({ topic: "raids" }));
  assert.equal(raids.topic, "raids");

  const roster = await runFacts(JSON.stringify({ topic: "roster" }));
  assert.equal(roster.topic, "roster");
});

test("raid_attendance, raid_plan, officer loot/rank, and cancel_run each open at most one disposed store runtime", async t => {
  t.mock.method(console, "info", () => {});
  const stack = quietStack(12);
  stack.now = NOW;
  t.after(() => { stack.close(); });
  const tracker = trackAllStores(t);

  const dmChannel = "930000000000000001";
  const gmDmChannel = "930000000000000002";
  stack.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?), (?, ?, ?)").run(dmChannel, OFFICER, NOW, gmDmChannel, GM, NOW);
  stack.database.prepare("UPDATE members SET duties = ? WHERE id = ?").run(JSON.stringify(["raid_lead"]), OFFICER);
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (701, '2026-12-08T01:00:00.000Z', '2026-12-08T04:00:00.000Z', 'Vault', 'Past Vault', 40, 0, 'done')").run();
  stack.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at) VALUES (701, 'Iron Warden', 1, 'killed', 1, '2026-12-08T02:00:00.000Z')").run();
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (702, '2026-12-12T01:00:00.000Z', '2026-12-12T04:00:00.000Z', 'Vault', 'Next Vault', 40, 0, 'planned')").run();
  stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, cancel_reason, cancelled_by, cancelled_at) VALUES (703, '2026-12-15T01:00:00.000Z', '2026-12-15T04:00:00.000Z', 'Vault', 'Cancelled Vault', 40, 0, 'cancelled', 'Roster short', ?, ?)").run(OFFICER, NOW);

  const tokenSecret = "synthetic-store-runtime-scope-token-secret-32";
  const leaseUntil = "2026-12-10T20:00:00.000Z";
  const exp = Math.floor(Date.parse(NOW) / 1_000) + 3_600;

  const seedRun = async (runId: string, requester: string, channel: string): Promise<string> => {
    stack.database.prepare("INSERT OR REPLACE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, ?, ?, 'check', ?, '2026-12-10')").run(runId, requester, requester, channel, NOW);
    stack.database.prepare("INSERT OR REPLACE INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', ?, 'running', 'w1', ?, ?)").run(runId, `k:${runId}`, leaseUntil, NOW);

    return signRunToken(tokenSecret, { v: 1, run: runId, requester, channel, guild: stack.env.DISCORD_GUILD_ID, dm: true, exp });
  };

  const baseEnv: Env = { ...stack.env, AGENT_RUN_TOKEN_SECRET: tokenSecret };
  const officerToken = await seedRun("720000000000000001", OFFICER, dmChannel);
  const memberToken = await seedRun("720000000000000002", MEMBER, dmChannel);
  const gmToken = await seedRun("720000000000000003", GM, gmDmChannel);

  const invokeTool = async (family: "read" | "write", name: string, token: string, args: Schema.Json, callId: string, env: Env = baseEnv) => {
    tracker.reset();
    const tasks: Promise<unknown>[] = [];

    const response = await handleRequest(new Request(`https://live.test/agent-tools/${family}/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ callId, arguments: JSON.stringify(args) }),
    }), env, { waitUntil(task) { tasks.push(task); } }, undefined, stack.transport, () => new Date(NOW));

    await Promise.all(tasks);
    tracker.assertOpens(1, name);

    assert.equal(response.status, 200, `${name} returned HTTP ${response.status}: ${await response.clone().text()}`);
    const envelope = JSON.parse(await response.text());

    return JSON.parse(envelope.text);
  };

  const singleReply = await invokeTool("read", "raid_attendance", officerToken, { raid: 701 }, "call-att-1");
  assert.equal(singleReply.raid.id, 701);

  const historyReply = await invokeTool("read", "raid_attendance", officerToken, { scope: "history" }, "call-att-2");
  assert.ok(Array.isArray(historyReply.members));

  assert.equal((await invokeTool("read", "raid_plan", memberToken, { raid: 702 }, "call-prep-1")).raid, 702);

  const lootReply = await invokeTool("write", "record_loot_award", gmToken, { raid: 701, memberId: MEMBER, item: "Sunfire Blade", boss: "Iron Warden", reason: "Main spec" }, "call-loot-1");
  assert.equal(lootReply.outcome, "ok");

  const rankReply = await invokeTool("write", "set_member_rank", gmToken, { memberId: MEMBER, rank: "reserve" }, "call-rank-1");
  assert.ok(rankReply.outcome === "set" || rankReply.outcome === "unchanged", `unexpected set_member_rank reply: ${JSON.stringify(rankReply)}`);

  const cancelEnv: Env = { ...baseEnv, DISCORD_RAID_CHANNEL_ID: "940000000000000001", JOBS: { send: async () => undefined } };
  assert.equal((await invokeTool("write", "cancel_run", officerToken, { raid: 703, reason: "Roster short" }, "call-cancel-1", cancelEnv)).outcome, "unchanged");
});
