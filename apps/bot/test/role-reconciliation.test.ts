import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { D1Failed } from "../src/stores/d1.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { SETTABLE_RANKS } from "../src/stores/rank-policy.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { roleSummary, managedRoles, desiredManagedRoles, managedRoleDiff, runRoleReconciliation, type ReconcileMember } from "../src/role-reconciliation.ts";
import { fetchServerMemberSnapshot } from "../src/member-sync.ts";
import { syncRankRoles } from "../src/rank-role-sync.ts";
import { assignCrew } from "../src/crew.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { CLASS_IDS, RAID_IDS, MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { run, runPure, type WithDb } from "./run-effect.ts";

const NOW = "2026-10-05T01:00:00.000Z";

const MEMBER = "400000000000000003";

const UNMANAGED = "990000000000000001";

function setup() {
  const opened = openMigratedDatabase();
  const sent: string[] = [];
  const env = { ...PROD_VARS, ...MEMBER_ROLE_SETTINGS, DB: opened.d1, DISCORD_BOT_TOKEN: "test-token", DISCORD_CREW_ROLE_IDS: undefined, JOBS: { async send(job: { readonly id: string }) { sent.push(job.id); } } };
  const config = managedRoles(env);
  assert.ok(config);
  opened.database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Raider', 'trial', 1, '[]', ?)").run(MEMBER, NOW);
  opened.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Raider', 'Main', 'Warrior', 'protection', 'tank', 1)").run(MEMBER);

  return { ...opened, env, config, sent };
}

for (const rank of ["gm", ...SETTABLE_RANKS] as const) {
  for (const founding of [0, 1]) {
    test(`desired roles: ${rank}, founding=${founding}`, () => {
      const { database, config } = setup();
      const member: ReconcileMember = { id: MEMBER, display_name: "Raider", rank, founding, duties: '["recruitment"]', crew: null, class: "Warrior", role: "tank", spec: "protection", name: "Raider Main" };
      const expected = new Set([CLASS_IDS.warrior, RAID_IDS.tank, config.duties.recruitment]);

      if (rank === "gm") expected.add(config.gm);
      else expected.add(config.ranks.get(rank));

      if (founding === 1) expected.add(config.ranks.get("founding"));
      assert.deepEqual(desiredManagedRoles(member, config), expected);
      database.close();
    });
  }
}

function runPass(env: WithDb<Parameters<typeof runRoleReconciliation>[0]>, transport: typeof fetch, now = NOW) {
  return run(env.DB, runRoleReconciliation(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
}

function discord(held: Set<string>) {
  const calls: { readonly method: string; readonly path: string }[] = [];
  let limited = false;
  let dmPosts = 0;
  let dmClosed = false;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    calls.push({ method, path });

    if (limited) return Response.json({ retry_after: 600 }, { status: 429 });

    if (path.endsWith("/users/@me/channels")) return dmClosed ? new Response(null, { status: 403 }) : Response.json({ id: "600000000000000003" });

    if (path.includes("/channels/") && method === "GET") return Response.json([]);

    if (path.includes("/channels/") && path.endsWith("/messages") && method === "POST") {
      dmPosts += 1;

      return Response.json({ id: "700000000000000003" });
    }

    if (method === "GET") return Response.json({ roles: [...held] });
    const role = path.split("/").at(-1) ?? "";

    if (method === "PUT") held.add(role);

    if (method === "DELETE") held.delete(role);

    return new Response(null, { status: 204 });
  };

  return { transport, calls, limit(value: boolean) { limited = value; }, closeDms() { dmClosed = true; }, posts() { return dmPosts; } };
}

test("a pass repairs added and missing managed roles, leaves other roles, and posts only after a change", async () => {
  const { database, env, config, sent } = setup();
  const held = new Set([UNMANAGED, config.ranks.get("trial") ?? "", CLASS_IDS.mage ?? "", RAID_IDS.ranged ?? ""]);
  const fake = discord(held);

  await runPass(env, fake.transport);
  assert.deepEqual(held, new Set([UNMANAGED, config.ranks.get("trial"), config.ranks.get("founding"), CLASS_IDS.warrior, RAID_IDS.tank]));
  assert.equal(sent.length, 1);
  assert.match(String(database.prepare("SELECT payload FROM jobs WHERE id = ?").get(sent[0] ?? "")?.payload), /\*\*Fixed roles for 1 member\*\*\\n• Raider Main/u);
  const count = fake.calls.length;

  await runPass(env, fake.transport);
  assert.equal(fake.calls.length, count, "one pass per slot");
  await runPass(env, fake.transport, "2026-10-05T01:05:00.000Z");
  assert.equal(sent.length, 1, "no summary when nothing changes");
  assert.equal(fake.calls.filter(call => call.method !== "GET").length, 5, "the second pass has no role writes");
  database.close();
});

test("a fresh role check repairs a rank change after Discord accepts the new role but the reply is lost", async t => {
  const { database, env, config } = setup();
  t.after(() => database.close());
  const trial = config.ranks.get("trial");
  const raider = config.ranks.get("raider");
  assert.ok(trial && raider);
  const held = new Set([trial, UNMANAGED]);
  const command = discord(held);
  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(MEMBER);

  await assert.rejects(runPure(syncRankRoles(env, MEMBER, "raider", withDiscordGlobalLimit(async (input, init) => {
    await command.transport(input, init);
    throw new Error("Lost reply");
  }, createDiscordGlobalLimit()), true)), (error: Error) => error instanceof D1Failed && /Lost reply/u.test(String(error.cause)));
  assert.ok(held.has(raider) && held.has(trial));

  const recovery = discord(held);
  await runPass(env, recovery.transport);

  assert.deepEqual(held, new Set([raider, config.ranks.get("founding"), CLASS_IDS.warrior, RAID_IDS.tank, UNMANAGED]));
  assert.ok(!recovery.calls.some(call => call.method === "PUT" && call.path.endsWith("/" + raider)));
});

test("the diff never removes unmanaged roles", () => {
  assert.deepEqual(managedRoleDiff(new Set(["a", "b", "unmanaged"]), new Set(["a", "c"]), new Set(["a", "b", "c"])), { added: ["c"], removed: ["b"] });
});

test("a rate limit stops the pass, persists backoff, and repairs the roles in a later run", async () => {
  const { database, env, config } = setup();
  const held = new Set([UNMANAGED]);
  const fake = discord(held);
  let clock = Date.parse(NOW);
  fake.limit(true);

  await run(env.DB, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => clock));
  assert.equal(fake.calls.length, 1);
  assert.equal(database.prepare("SELECT retry_at FROM member_reconciliation").get()?.retry_at, clock + 600_000);
  fake.limit(false);
  clock += 300_000;
  await run(env.DB, runRoleReconciliation(env, "2026-10-05T01:05:00.000Z", withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => clock));
  assert.equal(fake.calls.length, 1);
  clock += 300_000;
  await run(env.DB, runRoleReconciliation(env, "2026-10-05T01:10:00.000Z", withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => clock));
  assert.deepEqual(held, new Set([UNMANAGED, config.ranks.get("trial"), config.ranks.get("founding"), CLASS_IDS.warrior, RAID_IDS.tank]));
  database.close();
});

test("a global Discord limit set by another caller pauses the pass before any request", async () => {
  const { database, env } = setup();
  const fake = discord(new Set([UNMANAGED]));
  const clock = Date.parse(NOW);
  const limit = createDiscordGlobalLimit();

  await runPure(Ref.set(limit, Number(process.hrtime.bigint() / 1_000_000n) + 600_000));
  await run(env.DB, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(fake.transport, limit), () => clock));
  assert.equal(fake.calls.length, 0);
  const retryAt = Number(database.prepare("SELECT retry_at FROM member_reconciliation").get()?.retry_at);

  assert.ok(retryAt > clock + 590_000 && retryAt <= clock + 600_000);
  database.close();
});

test("a lease blocks a second worker and allows recovery after expiry", async () => {
  const { database, env } = setup();
  const fake = discord(new Set());
  const clock = Date.parse(NOW);
  database.prepare("UPDATE member_reconciliation SET lease_token = 'other', lease_until = ?").run(clock + 1_000);
  await run(env.DB, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => clock));
  assert.equal(fake.calls.length, 0);
  await run(env.DB, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => clock + 2_000));
  assert.ok(fake.calls.length > 0);
  database.close();
});

test("a missing spec gets one durable DM, and no new reminder after the main changes", async () => {
  const { database, env, sent } = setup();
  database.prepare("UPDATE characters SET spec = ''").run();
  const fake = discord(new Set());
  await runPass(env, fake.transport);
  const reminder = await run(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `member-spec:${MEMBER}` })));
  assert.ok(reminder);
  assert.match(reminder.payload, /\/me character set/u);
  assert.equal(await run(env, processRaidCommandJob(reminder, env, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()))), true);
  database.prepare("UPDATE characters SET first_name = 'Other', class = 'mage', role = 'ranged'").run();
  await runPass(env, fake.transport, "2026-10-05T01:05:00.000Z");
  assert.equal(fake.posts(), 1);
  assert.equal(sent.filter(key => key === `member-spec:${MEMBER}`).length, 1);
  assert.equal(database.prepare("SELECT outcome FROM member_spec_reminders").get()?.outcome, "queued");
  database.close();
});

test("closed DMs are recorded once and do not affect role corrections", async () => {
  const { database, env } = setup();
  database.prepare("UPDATE characters SET spec = ''").run();
  const fake = discord(new Set());
  fake.closeDms();
  await runPass(env, fake.transport);
  await runPass(env, fake.transport, "2026-10-05T01:05:00.000Z");
  assert.equal(fake.calls.filter(call => call.path.endsWith("/users/@me/channels")).length, 1);
  assert.equal(database.prepare("SELECT outcome FROM member_spec_reminders").get()?.outcome, "closed");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'spec-dm:%'").get()?.n, 0);
  database.close();
});

test("a rate limit during a role write keeps the old roles until the missing role can be added", async () => {
  const { database, env, config } = setup();
  const trial = config.ranks.get("trial") ?? "";
  const founding = config.ranks.get("founding") ?? "";
  const held = new Set([trial, CLASS_IDS.warrior ?? "", RAID_IDS.tank ?? "", UNMANAGED]);
  const fake = discord(held);
  let clock = Date.parse(NOW);
  let limited = true;

  const transport: typeof fetch = (input, init) => limited && init?.method === "PUT"
    ? Promise.resolve(Response.json({ retry_after: 600, global: true }, { status: 429 }))
    : fake.transport(input, init);

  await run(env.DB, runRoleReconciliation(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => clock));
  assert.ok(held.has(trial));
  assert.ok(!held.has(founding));
  assert.equal(fake.calls.filter(call => call.method === "DELETE").length, 0);
  limited = false;
  clock += 600_000;
  await run(env.DB, runRoleReconciliation(env, "2026-10-05T01:10:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => clock));
  assert.ok(held.has(founding));
  assert.ok(held.has(trial));
  assert.ok(held.has(UNMANAGED));
  database.close();
});

test("incomplete maps or unmapped member duties prevent role removal", async () => {
  const { database, env, config } = setup();
  assert.equal(managedRoles({ ...env, DISCORD_RANK_ROLE_IDS: '{}' }), null);
  assert.equal(managedRoles({ ...env, DISCORD_GM_ROLE_ID: CLASS_IDS.warrior ?? "" }), null);
  database.prepare("UPDATE members SET duties = '[\"recruitment\"]'").run();
  database.prepare("UPDATE characters SET spec = ''").run();
  const member: ReconcileMember = { id: MEMBER, display_name: "Raider", rank: "trial", founding: 1, duties: '["recruitment"]', crew: null, class: "warrior", role: "tank", spec: "protection", name: "Raider Main" };
  const incomplete = { ...env, DISCORD_DUTY_ROLE_IDS: '{}' };
  assert.equal(desiredManagedRoles(member, { ...config, duties: {} }), null);
  const held = new Set([UNMANAGED]);
  const fake = discord(held);
  await run(incomplete.DB, runRoleReconciliation(incomplete, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(held, new Set([UNMANAGED]));
  assert.equal(database.prepare("SELECT outcome FROM member_spec_reminders").get()?.outcome, "queued");
  database.close();
});

test("an incomplete role map has one log record per day and makes no Discord changes", async () => {
  const { database, env } = setup();
  const fake = discord(new Set());
  const invalid = { ...env, DISCORD_RANK_ROLE_IDS: '{}' };
  await run(invalid.DB, runRoleReconciliation(invalid, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  await run(invalid.DB, runRoleReconciliation(invalid, "2026-10-05T01:05:00.000Z", withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.length, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'role-map:%'").get()?.n, 1);
  database.close();
});

const CREW_ROLES = { onyx: "830000000000000001", amber: "830000000000000002" };

test("the member's crew role is wanted, and the other crew role is not", () => {
  const { database, env } = setup();
  const withCrews = { ...env, DISCORD_CREW_ROLE_IDS: JSON.stringify(CREW_ROLES) };
  const config = managedRoles(withCrews);
  assert.ok(config?.crews);
  const member: ReconcileMember = { id: MEMBER, display_name: "Raider", rank: "trial", founding: 0, duties: "[]", crew: "amber", class: "warrior", role: "tank", spec: "protection", name: "Raider Main" };

  assert.ok(desiredManagedRoles(member, config)?.has(CREW_ROLES.amber));
  assert.equal(desiredManagedRoles(member, config)?.has(CREW_ROLES.onyx), false);
  assert.equal(desiredManagedRoles({ ...member, crew: null }, config)?.has(CREW_ROLES.amber), false);

  database.close();
});

const withCrews = (env: ReturnType<typeof setup>["env"]) => ({ ...env, DISCORD_CREW_ROLE_IDS: JSON.stringify(CREW_ROLES) });

const crewsHeld = (held: Set<string>) => Object.values(CREW_ROLES).filter(role => held.has(role));

const crewRow = (database: ReturnType<typeof setup>["database"]) => database.prepare("SELECT crew, crew_set_at FROM members WHERE id = ?").get(MEMBER);

test("a crew role added by hand in Discord becomes the member's crew and stays", async () => {
  const { database, env } = setup();
  const held = new Set([UNMANAGED, CREW_ROLES.onyx]);
  await runPass(withCrews(env), discord(held).transport);
  assert.deepEqual({ ...crewRow(database) }, { crew: "onyx", crew_set_at: NOW });
  assert.ok(held.has(CREW_ROLES.onyx), "the role is not taken back");
  assert.match(String(database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'crew-sync:%'").get()?.["line"]), /Raider is in the Onyx crew now\. Set in Discord\./u);
  database.close();
});

const priorCrewTime = "2026-09-01T00:00:00Z";

for (const [name, crew, setAt, roles, expected] of [
  ["a crew role switched by hand moves the member to the other crew", "onyx", priorCrewTime, [CREW_ROLES.amber], "amber"],
  ["a crew role removed by hand leaves the member with no crew", "amber", priorCrewTime, [UNMANAGED], null],
  ["a member who holds both crew roles keeps the crew of the record, and the extra role goes", "amber", priorCrewTime, [CREW_ROLES.onyx, CREW_ROLES.amber], "amber"],
  ["a crew that an officer set a minute ago is pushed to Discord, not undone by the old role", "amber", "2026-10-05T00:59:00.000Z", [CREW_ROLES.onyx], "amber"],
] as const) {
  test(name, async t => {
    const { database, env } = setup();
    t.after(() => database.close());
    database.prepare("UPDATE members SET crew = ?, crew_set_at = ? WHERE id = ?").run(crew, setAt, MEMBER);
    const held = new Set<string>(roles);

    await runPass(withCrews(env), discord(held).transport);
    assert.equal(crewRow(database)?.["crew"], expected);
    assert.deepEqual(crewsHeld(held), expected === null ? [] : [CREW_ROLES[expected]]);
  });
}

test("a failed crew role update keeps the officer's crew while the role check pushes it again", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(MEMBER);
  const held = new Set([CREW_ROLES.amber]);
  const crewEnv = withCrews(env);
  const fake = discord(held);

  const refuseOnyx: typeof fetch = (input, init) => String(input).endsWith(`/roles/${CREW_ROLES.onyx}`) && init?.method === "PUT"
    ? Promise.resolve(new Response(null, { status: 403 }))
    : fake.transport(input, init);

  const result = await run(crewEnv, assignCrew(crewEnv, withDiscordGlobalLimit(refuseOnyx, createDiscordGlobalLimit()), {
    actorId: MEMBER, memberId: MEMBER, crew: "onyx", key: "crew-retry", now: "2026-10-05T00:46:00.000Z",
  }));

  assert.deepEqual(result, { kind: "set", name: "Raider", roles: "failed" });

  await runPass(crewEnv, refuseOnyx);
  assert.equal(crewRow(database)?.["crew"], "onyx");
  assert.deepEqual(crewsHeld(held), [CREW_ROLES.amber]);

  await runPass(crewEnv, fake.transport, "2026-10-05T01:15:00.000Z");
  assert.equal(crewRow(database)?.["crew"], "onyx");
  assert.deepEqual(crewsHeld(held), [CREW_ROLES.onyx]);

  held.delete(CREW_ROLES.onyx);
  await runPass(crewEnv, fake.transport, "2026-10-05T01:45:00.000Z");
  assert.equal(crewRow(database)?.["crew"], null);
});

test("a crew sync does not stop the other role fixes in the same pass", async () => {
  const { database, env, config } = setup();
  const held = new Set([CREW_ROLES.onyx]);
  await runPass(withCrews(env), discord(held).transport);
  assert.equal(crewRow(database)?.["crew"], "onyx");
  assert.ok(held.has(CLASS_IDS.warrior ?? ""), "the class role is added in the same pass");
  assert.ok(held.has(config.ranks.get("founding") ?? ""), "the rank role is added in the same pass");
  database.close();
});

test("crew roles are not touched while the map is unset, and a broken or overlapping map stops role removal", async () => {
  const { database, env, config } = setup();
  assert.equal(config.crews, null);
  database.prepare("UPDATE members SET crew = 'onyx' WHERE id = ?").run(MEMBER);
  const held = new Set([UNMANAGED, CREW_ROLES.amber]);
  await runPass(env, discord(held).transport);
  assert.ok(held.has(CREW_ROLES.amber), "no map: a crew role stays as it is");
  assert.equal(held.has(CREW_ROLES.onyx), false);
  assert.equal(managedRoles({ ...env, DISCORD_CREW_ROLE_IDS: "{" }), null);
  assert.equal(managedRoles({ ...env, DISCORD_CREW_ROLE_IDS: JSON.stringify({ onyx: CREW_ROLES.onyx }) }), null);
  assert.equal(managedRoles({ ...env, DISCORD_CREW_ROLE_IDS: JSON.stringify({ onyx: CREW_ROLES.onyx, amber: CREW_ROLES.onyx }) }), null);
  assert.equal(managedRoles({ ...env, DISCORD_CREW_ROLE_IDS: JSON.stringify({ onyx: CREW_ROLES.onyx, amber: CLASS_IDS.warrior }) }), null, "a crew role cannot share an id with a class role");
  database.close();
});

test("the role summary keeps its final count when Discord adds the retry marker", () => {
  for (let width = 8; width <= 40; width++) {
    const rows = Array.from({ length: 60 }, (_, index) => `${"A".repeat(width)} ${index} (+Raider, +Warrior, +Tank)`);
    const content = roleSummary(rows);
    const shown = content.split("\n").filter(line => line.startsWith("• "));

    assert.ok(content.endsWith(`\n+${rows.length - shown.length} more`));
    assert.ok(withHiddenMarker({ content }, "role-reconciled:123").content?.startsWith(content));
  }
});

test("bulk member snapshot reconciles 50 members with 0 per-member GET requests while repairing drift and falling back when missing", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const sent: string[] = [];
  const env = { ...PROD_VARS, ...MEMBER_ROLE_SETTINGS, DB: d1, DISCORD_BOT_TOKEN: "test-token", DISCORD_CREW_ROLE_IDS: undefined, JOBS: { async send(job: { readonly id: string }) { sent.push(job.id); } } };
  const config = managedRoles(env);
  assert.ok(config);

  const raiderRole = config.ranks.get("raider");
  const warriorRole = CLASS_IDS.warrior;
  const tankRole = RAID_IDS.tank;
  const mageRole = CLASS_IDS.mage;
  assert.ok(raiderRole && warriorRole && tankRole && mageRole);

  const memberRoles = new Map<string, Set<string>>();
  const bulkPage: Array<{ readonly user: { readonly id: string; readonly username: string }; readonly roles: readonly string[] }> = [];

  for (let index = 0; index < 50; index += 1) {
    const id = String(500000000000000001n + BigInt(index));
    const drifted = index === 10 || index === 25;
    const held = drifted ? new Set([raiderRole, mageRole, UNMANAGED]) : new Set([raiderRole, warriorRole, tankRole, UNMANAGED]);

    database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, ?, 'raider', 0, '[]', ?)").run(id, `Raider ${index}`, NOW);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Main', 'Warrior', 'protection', 'tank', 1)").run(id, `Raider${index}`);
    memberRoles.set(id, held);
    bulkPage.push({ user: { id, username: `Raider ${index}` }, roles: [...held] });
  }

  const missingId = "500000000000000099";
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Fallback Member', 'raider', 0, '[]', ?)").run(missingId, NOW);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Fallback', 'Main', 'Warrior', 'protection', 'tank', 1)").run(missingId);
  memberRoles.set(missingId, new Set([raiderRole, UNMANAGED]));

  const calls: Array<{ readonly method: string; readonly path: string }> = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: `${url.pathname}${url.search}` });

    if (method === "GET" && url.pathname.endsWith("/members")) {
      return Response.json(bulkPage);
    }

    const parts = url.pathname.split("/");
    const memberIndex = parts.indexOf("members");
    const memberId = memberIndex >= 0 ? (parts[memberIndex + 1] ?? "") : "";
    const held = memberRoles.get(memberId);

    if (method === "GET" && held !== undefined) {
      return Response.json({ roles: [...held] });
    }

    const roleId = parts.at(-1) ?? "";

    if (method === "PUT" && held !== undefined) held.add(roleId);

    if (method === "DELETE" && held !== undefined) held.delete(roleId);

    return new Response(null, { status: 204 });
  };

  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const snapshot = await run(env.DB, fetchServerMemberSnapshot(env, limited));
  assert.ok(snapshot !== null);
  assert.equal(snapshot.size, 50);

  calls.length = 0;
  await run(env.DB, runRoleReconciliation(env, NOW, limited, () => Date.parse(NOW), snapshot));

  const perMemberGets = calls.filter(call => call.method === "GET" && /\/members\/\d+$/u.test(call.path));
  assert.deepEqual(perMemberGets.map(call => call.path.split("/").at(-1)), [missingId], "0 per-member GETs for the 50 bulk-snapshot members, 1 fallback GET for the missing member");
  assert.deepEqual(memberRoles.get("500000000000000011"), new Set([raiderRole, warriorRole, tankRole, UNMANAGED]));
  assert.deepEqual(memberRoles.get("500000000000000026"), new Set([raiderRole, warriorRole, tankRole, UNMANAGED]));
  assert.deepEqual(memberRoles.get(missingId), new Set([raiderRole, warriorRole, tankRole, UNMANAGED]));
  assert.equal(sent.length, 1);
});

test("stale bulk snapshot confirms live Discord crew before importing so a manual Onyx-to-Amber switch is preserved", async t => {
  const { database, env, config } = setup();
  t.after(() => database.close());

  const crewEnv = withCrews(env);
  const trialRole = config.ranks.get("trial");
  const foundingRole = config.ranks.get("founding");
  const raiderRole = config.ranks.get("raider");
  const warriorRole = CLASS_IDS.warrior;
  const tankRole = RAID_IDS.tank;
  assert.ok(trialRole && foundingRole && raiderRole && warriorRole && tankRole);

  const steadyId = "400000000000000009";
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, crew, crew_set_at, joined_at) VALUES (?, 'Steady', 'raider', 0, '[]', 'onyx', '2026-09-01T00:00:00Z', ?)").run(steadyId, NOW);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Steady', 'Main', 'Warrior', 'protection', 'tank', 1)").run(steadyId);

  const liveRoles = new Map<string, Set<string>>([
    [MEMBER, new Set([trialRole, foundingRole, warriorRole, tankRole, CREW_ROLES.onyx, UNMANAGED])],
    [steadyId, new Set([raiderRole, warriorRole, tankRole, CREW_ROLES.onyx, UNMANAGED])],
  ]);

  const calls: Array<{ readonly method: string; readonly path: string }> = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: `${url.pathname}${url.search}` });

    if (method === "GET" && url.pathname.endsWith("/members")) {
      return Response.json([
        { user: { id: MEMBER, username: "raider" }, roles: [...(liveRoles.get(MEMBER) ?? [])] },
        { user: { id: steadyId, username: "steady" }, roles: [...(liveRoles.get(steadyId) ?? [])] },
      ]);
    }

    const parts = url.pathname.split("/");
    const memberIndex = parts.indexOf("members");
    const memberId = memberIndex >= 0 ? (parts[memberIndex + 1] ?? "") : "";
    const held = liveRoles.get(memberId);

    if (method === "GET" && held !== undefined) {
      return Response.json({ roles: [...held] });
    }

    const roleId = parts.at(-1) ?? "";

    if (method === "PUT" && held !== undefined) held.add(roleId);

    if (method === "DELETE" && held !== undefined) held.delete(roleId);

    return new Response(null, { status: 204 });
  };

  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const snapshot = await run(crewEnv.DB, fetchServerMemberSnapshot(crewEnv, limited));
  assert.ok(snapshot !== null);

  liveRoles.set(MEMBER, new Set([trialRole, foundingRole, warriorRole, tankRole, CREW_ROLES.amber, UNMANAGED]));
  calls.length = 0;

  await run(crewEnv.DB, runRoleReconciliation(crewEnv, NOW, limited, () => Date.parse(NOW), snapshot));

  const perMemberGets = calls.filter(call => call.method === "GET" && /\/members\/\d+$/u.test(call.path));
  assert.deepEqual(perMemberGets.map(call => call.path.split("/").at(-1)), [MEMBER], "only the crew-divergent member triggers a live GET; steady-state member incurs 0 GETs");
  assert.equal(crewRow(database)?.["crew"], "amber");
  assert.deepEqual(crewsHeld(liveRoles.get(MEMBER) ?? new Set()), [CREW_ROLES.amber]);

  const fifteenMinutesLater = "2026-10-05T01:15:00.000Z";
  await run(crewEnv.DB, runRoleReconciliation(crewEnv, fifteenMinutesLater, limited, () => Date.parse(fifteenMinutesLater)));

  assert.equal(crewRow(database)?.["crew"], "amber");
  assert.deepEqual(crewsHeld(liveRoles.get(MEMBER) ?? new Set()), [CREW_ROLES.amber]);
});

test("ambiguous two-crew bulk snapshot confirms live Discord roles before taking crew action", async t => {
  const { database, env, config } = setup();
  t.after(() => database.close());

  const crewEnv = withCrews(env);
  const trialRole = config.ranks.get("trial");
  const foundingRole = config.ranks.get("founding");
  const warriorRole = CLASS_IDS.warrior;
  const tankRole = RAID_IDS.tank;
  assert.ok(trialRole && foundingRole && warriorRole && tankRole);

  database.prepare("UPDATE members SET crew = 'onyx', crew_set_at = '2026-09-01T00:00:00Z' WHERE id = ?").run(MEMBER);

  const liveRoles = new Map<string, Set<string>>([
    [MEMBER, new Set([trialRole, foundingRole, warriorRole, tankRole, CREW_ROLES.onyx, CREW_ROLES.amber, UNMANAGED])],
  ]);

  const calls: Array<{ readonly method: string; readonly path: string }> = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: `${url.pathname}${url.search}` });

    if (method === "GET" && url.pathname.endsWith("/members")) {
      return Response.json([
        { user: { id: MEMBER, username: "raider" }, roles: [...(liveRoles.get(MEMBER) ?? [])] },
      ]);
    }

    const parts = url.pathname.split("/");
    const memberIndex = parts.indexOf("members");
    const memberId = memberIndex >= 0 ? (parts[memberIndex + 1] ?? "") : "";
    const held = liveRoles.get(memberId);

    if (method === "GET" && held !== undefined) {
      return Response.json({ roles: [...held] });
    }

    const roleId = parts.at(-1) ?? "";

    if (method === "PUT" && held !== undefined) held.add(roleId);

    if (method === "DELETE" && held !== undefined) held.delete(roleId);

    return new Response(null, { status: 204 });
  };

  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const snapshot = await run(crewEnv.DB, fetchServerMemberSnapshot(crewEnv, limited));
  assert.ok(snapshot !== null);

  liveRoles.set(MEMBER, new Set([trialRole, foundingRole, warriorRole, tankRole, CREW_ROLES.amber, UNMANAGED]));
  calls.length = 0;

  await run(crewEnv.DB, runRoleReconciliation(crewEnv, NOW, limited, () => Date.parse(NOW), snapshot));

  const perMemberGets = calls.filter(call => call.method === "GET" && /\/members\/\d+$/u.test(call.path));
  assert.deepEqual(perMemberGets.map(call => call.path.split("/").at(-1)), [MEMBER], "ambiguous two-crew snapshot must confirm live Discord roles with 1 live GET");
  assert.deepEqual(calls.filter(call => call.method === "DELETE"), [], "live Amber role must not be deleted");
  assert.equal(crewRow(database)?.["crew"], "amber");
  assert.deepEqual(crewsHeld(liveRoles.get(MEMBER) ?? new Set()), [CREW_ROLES.amber]);
});
