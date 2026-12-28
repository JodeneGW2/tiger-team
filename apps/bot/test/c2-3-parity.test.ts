import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { failingD1 } from "./d1-fault-fixture.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { handleLedgerRequest } from "../src/addon-ledger.ts";
import { handleStrategiesRequest } from "../src/addon-strategies.ts";
import { prepareApplicationRequest } from "../src/application.ts";
import { autocompleteSchema, handleAutocomplete } from "../src/autocomplete.ts";
import { readLegendaryBoard, readLegendaryState, runLegendaryMemberAction } from "../src/domain/legendary-actions.ts";
import { runLootBoard } from "../src/loot-board.ts";
import { handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { runMemberSync } from "../src/member-sync.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { INSTALL_ONE, NAMES, OFFICERS, openFixture, RAID_CHANNEL, roster, UPLOAD } from "./core/addon-fixture.ts";
import { run, runPrepared, runPreparedAddon } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const CLASSES = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"] as const;

const NOW = "2026-12-13T16:00:00.000Z";

const decodeToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));

const decodeSyncBody = Schema.decodeUnknownSync(Schema.Struct({ acked_seq: Schema.Finite }));

const decodeCount = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }));

const decodeError = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }));

const decodeAutocomplete = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Finite,
  data: Schema.Struct({ choices: Schema.Array(Schema.Unknown) }),
}));

const decodeCommandReply = Schema.decodeUnknownSync(Schema.Struct({
  data: Schema.Struct({ content: Schema.String }),
}));

function makeAutocomplete(name: string, option: string) {
  return Schema.decodeUnknownSync(autocompleteSchema)({
    id: "100000000000000001",
    type: 4,
    application_id: "100000000000000002",
    member: { user: { id: "100000000000000003" } },
    data: { name, options: [{ type: 3, name: option, value: "", focused: true }] },
  });
}

test("C2-3 main paths run, including the 500-event upload release path", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const discord = withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit());
  const fixture = await openFixture();
  t.after(() => { fixture.database.close(); });

  const counted = countD1(fixture.d1);

  const env = {
    DB: counted,
    JOBS: { async send() {} },
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_BOT_TOKEN: "tok",
  };

  const issued = await fixture.data.issueLinkCode("officer", UPLOAD);
  assert.equal(issued.outcome, "ok");


  const linked = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/link", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.1" },
    body: JSON.stringify({ code: issued.code, install_name: "PC" }),
  }), env, UPLOAD, undefined, discord));

  assert.ok(linked !== null);

  const { token } = decodeToken(await linked.json());
  const memberKey = (await fixture.memberInstall("m1")).update_key;

  const tracker = trackAllStores(t);
  const events = Array.from({ length: 500 }, (_, index) => roster(index + 1, 600 + index, [NAMES.m1, NAMES.m2]));

  const sync500 = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.2", authorization: `Bearer ${token}` },
    body: JSON.stringify({ install_id: INSTALL_ONE, addon_version: "0.14.16", events }),
  }), env, UPLOAD, undefined, discord));

  assert.ok(sync500 !== null);

  assert.equal(sync500.status, 200);
  assert.equal(decodeSyncBody(await sync500.json()).acked_seq, 500);
  assert.equal(decodeCount(fixture.database.prepare("SELECT COUNT(*) AS count FROM addon_events").get()).count, 500);
  tracker.assertAllReleased();
  tracker.reset();

  const stateAfter = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", {
    headers: { "CF-Connecting-IP": "203.0.113.5", authorization: `Bearer ${token}` },
  }), env, UPLOAD, undefined, discord));

  assert.ok(stateAfter !== null);
  assert.equal(stateAfter.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  const ledger = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/ledger", {
    headers: { "CF-Connecting-IP": "203.0.113.3", authorization: `Bearer ${memberKey}` },
  }), env, UPLOAD, undefined, discord));

  assert.ok(ledger !== null);
  assert.equal(ledger.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  const strategies = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/strategies", {
    headers: { "CF-Connecting-IP": "203.0.113.4", authorization: `Bearer ${memberKey}` },
  }), env, UPLOAD, undefined, discord));

  assert.ok(strategies !== null);
  assert.equal(strategies.status, 200);
  tracker.assertAllReleased();

  const acRaid = await run(counted, handleAutocomplete(makeAutocomplete("raid", "raid"), UPLOAD));
  assert.equal(acRaid.status, 200);
  assert.deepEqual(decodeAutocomplete(await acRaid.json()), { type: 8, data: { choices: [] } });

  const tzProgram = handleAutocomplete(makeAutocomplete("profile", "timezone"), UPLOAD);
  assert.equal(Exit.isExit(tzProgram), true);
  const acTz = await counted.measure(() => run(counted, tzProgram));
  assert.equal(acTz.value.status, 200);
  assert.deepEqual(decodeAutocomplete(await acTz.value.json()).data.choices[0], { name: "America/New York", value: "America/New_York" });
  assert.deepEqual(acTz.counts, { statements: 0, batches: 0 });

  const recipeEnvelope = Schema.decodeUnknownSync(autocompleteSchema)({
    id: "100000000000000001",
    type: 4,
    application_id: "100000000000000002",
    member: { user: { id: "100000000000000003" } },
    data: { name: "craft", options: [{ type: 1, name: "order", options: [{ type: 3, name: "recipe", value: "", focused: true }] }] },
  });

  const acRecipe = await run(counted, handleAutocomplete(recipeEnvelope, UPLOAD));
  assert.equal(acRecipe.status, 200);

  assert.deepEqual(decodeAutocomplete(await acRecipe.json()), { type: 8, data: { choices: [] } });
  assert.equal(await run(counted, readLegendaryBoard("taldramir", 1, UPLOAD)), null);
  const result = await run(counted, runLegendaryMemberAction({ memberId: "m1", now: UPLOAD, key: "k1" }, "taldramir", { action: "status" }));

  assert.match(result.text, /^Season position #3\n/u);
  const state = await run(counted, readLegendaryState("m1", "taldramir", undefined, 0, UPLOAD));

  assert.equal(state?.list[2]?.id, "m1");
});

function roleFixture(t: TestContext) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const counted = countD1(d1);

  const classRoles = Object.fromEntries(CLASSES.map((name, index) => [name, String(100000000000000100n + BigInt(index))]));
  const raidRoles = { tank: "100000000000000201", healer: "100000000000000202", melee: "100000000000000203", ranged: "100000000000000204" };
  const rankRoles = { officer: "100000000000000301", founding: "100000000000000302", raider: "100000000000000303", member: "100000000000000304", trial: "100000000000000305", reserve: "100000000000000306" };

  database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000001', 'Boss', 'gm', 0, ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000002', 'Alpha', 'raider', 0, ?)").run(NOW);

  const env = {
    JOBS: { async send() {} },
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_GM_ROLE_ID: "100000000000000300",
    DISCORD_CLASS_ROLE_IDS: JSON.stringify(classRoles),
    DISCORD_RAID_ROLE_IDS: JSON.stringify(raidRoles),
    DISCORD_RANK_ROLE_IDS: JSON.stringify(rankRoles),
  };

  return { database, counted, env, classRoles, raidRoles, rankRoles };
}

test("C2-3 member sync and role reconciliation run", async t => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  const { database, counted, env, classRoles, raidRoles, rankRoles } = roleFixture(t);

  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, '100000000000000002', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();

  const okFetch: typeof fetch = async input => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("/members?")) return Response.json([{ user: { id: "100000000000000001", username: "Boss" } }, { user: { id: "100000000000000002", username: "Alpha" } }]);

    if (url.endsWith("/members/100000000000000001")) return Response.json({ roles: ["100000000000000300"], user: { username: "Boss" } });

    return Response.json({ roles: [classRoles["warrior"], raidRoles.melee, rankRoles.raider], user: { username: "Alden Stone" } });
  };

  await run(counted, runMemberSync(env, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit())));

  const unavailable = await run(counted, runMemberSync(env, NOW, withDiscordGlobalLimit(async () => new Response(null, { status: 500 }), createDiscordGlobalLimit())));
  assert.equal(unavailable, "member_list_unavailable");

  const reconcile = await run(counted, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()), () => Date.parse(NOW)));
  assert.equal(reconcile, true);

  const badMap = await run(counted, runRoleReconciliation({ ...env, DISCORD_GM_ROLE_ID: "bad" }, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()), () => Date.parse(NOW)));
  assert.equal(badMap, true);
});

test("C2-3 role reconciliation keeps the cursor on a member that Discord does not return", async t => {
  const { database, counted, env } = roleFixture(t);

  const missingFetch: typeof fetch = async input => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.endsWith("/members/100000000000000001")) return Response.json({ roles: ["100000000000000300"], user: { username: "Boss" } });

    return new Response(null, { status: 404 });
  };

  await run(counted, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(missingFetch, createDiscordGlobalLimit()), () => Date.parse(NOW)));

  const cursor = database.prepare("SELECT cursor FROM member_reconciliation WHERE id = 1").get();
  assert.deepEqual({ ...cursor }, { cursor: "100000000000000001" });
});

test("C2-3 converted catch paths preserve fallback replies on store failure", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const broken = failingD1(() => new Error("synthetic d1 outage"));

  const ledger = await run(broken, handleLedgerRequest(new Request("https://tigerteam.gg/api/addon/ledger", {
    headers: { "CF-Connecting-IP": "203.0.113.9", authorization: "Bearer synthetic-key" },
  }), NOW));

  assert.equal(ledger.status, 503);
  assert.equal(decodeError(await ledger.json()).error, "retryable");

  const strategies = await run(broken, handleStrategiesRequest(new Request("https://tigerteam.gg/api/addon/strategies", {
    headers: { "CF-Connecting-IP": "203.0.113.9", authorization: "Bearer synthetic-key" },
  }), NOW));

  assert.equal(strategies.status, 503);
  assert.equal(decodeError(await strategies.json()).error, "retryable");

  const autocomplete = await run(broken, handleAutocomplete(makeAutocomplete("raid", "raid"), NOW));
  assert.equal(autocomplete.status, 200);
  assert.deepEqual(decodeAutocomplete(await autocomplete.json()).data.choices, []);

  const records = await run(broken, handleLootRecordsCommand({
    id: "100000000000000010",
    actorId: "100000000000000001",
    token: "tok",
    channelId: "300000000000000001",
    name: "records",
    path: ["records", "incidents"],
    values: new Map(),
    users: {},
  }, { now: NOW }));

  assert.ok(records !== null);

  assert.equal(decodeCommandReply(await records.json()).data.content, "The bot didn't get an answer. Try again in a minute.");

  const tasks: Promise<unknown>[] = [];
  const context = { waitUntil(task: Promise<unknown>) { tasks.push(task); } };
  const cache = { async match() { return undefined; }, async put() {}, async delete() { return false; } };

  const application = await runPrepared(broken, prepareApplicationRequest(
    new Request("https://tigerteam.gg/apply"),
    {
      FORM_SECRET: "synthetic-secret-32-characters-12",
      DISCORD_APPLICATION_ID: "100000000000000002",
      DISCORD_CLIENT_SECRET: "synthetic-client-secret",
      DISCORD_GUILD_ID: "200000000000000001",
      PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
      JOBS: { async send() {} },
      AI_GATEWAY_NAME: "gw",
    },
    context,
    cache,
    async () => new Response("{}", { status: 200 }),
    () => new Date(NOW),
  ));

  await Promise.all(tasks);
  assert.equal(application.status, 503);

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const gateFailingD1: D1Database = {
    prepare(sql: string) {
      if (sql.includes("FROM raids")) return broken.prepare(sql);

      return d1.prepare(sql);
    },
    batch(statements: readonly D1PreparedStatement[]) {
      return d1.batch(statements);
    },
  };

  const discord = withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit());

  await assert.doesNotReject(run(gateFailingD1, runLootBoard({
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: "300000000000000009",
  }, NOW, discord, "cron")));
});
