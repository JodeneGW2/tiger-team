import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { deliverMemberRoles, MemberRoleDeliveryFailed, runMemberRoleSync } from "../src/member-role-sync.ts";
import { memberRoleConfig } from "../src/member-roles.ts";
import { BotLogStore } from "../src/stores/bot-log-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { RoleStore, type RoleDeliveryRow } from "../src/stores/role-store.ts";
import { CLASS_IDS, RAID_IDS, MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPure } from "./run-effect.ts";

const NOW = "2026-10-03T21:00:00.000Z";

const LATER = "2026-10-03T21:10:00.000Z";

const MEMBER = "400000000000000003";

const RANK_ROLE = "830000000000000001";

function setup() {
  const opened = openMigratedDatabase();
  opened.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Raider', 'raider', ?)").run(MEMBER, NOW);
  opened.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Raider', 'Main', 'Warrior', 'protection', 'tank', 1)").run(MEMBER);

  return { ...opened, env: { ...MEMBER_ROLE_SETTINGS, DB: opened.d1, DISCORD_BOT_TOKEN: "test-token" } };
}

function discord() {
  const held = new Set<string>([RANK_ROLE]);
  const calls: string[] = [];
  let failures = 0;

  const transport: typeof fetch = async (url, init) => {
    if (init?.method === "GET") return Response.json({ roles: [...held] });
    const role = String(url).split("/").at(-1) ?? "";
    calls.push(`${init?.method} ${role}`);

    if (failures > 0) {
      failures -= 1;

      return Response.json({ message: "Missing Permissions" }, { status: 403 });
    }

    if (init?.method === "PUT") held.add(role);
    else if (init?.method === "DELETE") held.delete(role);

    return new Response(null, { status: 204 });
  };

  return { held, calls, transport, fail() { failures = 1; } };
}

test("a main character gets one class and raid role; rank roles stay separate", async () => {
  const { database, env } = setup();
  const fake = discord();

  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE, CLASS_IDS["warrior"], RAID_IDS["tank"]]));
  assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 1);
  const count = fake.calls.length;
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.length, count, "a completed row sends no more role changes");
  database.prepare("UPDATE characters SET class = 'priest', role = 'healer' WHERE member_id = ?").run(MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE, CLASS_IDS["priest"], RAID_IDS["healer"]]));
  database.close();
});

test("a Discord refusal stays pending and succeeds after its retry time", async () => {
  const { database, env } = setup();
  const fake = discord();
  fake.fail();

  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT last_error FROM member_role_sync").get()?.["last_error"], "discord_403");
  assert.match(String(database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'role-sync:%'").get()?.line), /Discord refused/u);
  assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 0);
  const count = fake.calls.length;
  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.length, count);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE, CLASS_IDS["warrior"], RAID_IDS["tank"]]));
  database.close();
});

test("main removal, departure, and restoration change only the class and raid roles", async () => {
  const { database, env } = setup();
  const fake = discord();
  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  database.prepare("UPDATE characters SET is_main = 0, archived_at = ? WHERE member_id = ?").run(NOW, MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE]));
  database.prepare("UPDATE characters SET is_main = 1, archived_at = NULL WHERE member_id = ?").run(MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE]));
  database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.held.has(CLASS_IDS["warrior"] ?? ""), true);
  database.close();
});

test("a departed server member needs no role deletion; an active missing member stays pending", async () => {
  const { database, env } = setup();
  const missing: typeof fetch = async () => Response.json({ message: "Unknown Member" }, { status: 404 });
  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(missing, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT last_error FROM member_role_sync").get()?.["last_error"], "member_not_in_server");
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(missing, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT revision = completed_revision AS done FROM member_role_sync").get()?.["done"], 1);
  database.close();
});

test("a changed main during delivery is not marked complete; the next tick removes stale roles", async () => {
  const { database, env } = setup();
  const fake = discord();
  let changed = false;

  const transport: typeof fetch = async (url, init) => {
    const response = await fake.transport(url, init);

    if (init?.method === "PUT" && !changed) {
      changed = true;
      database.prepare("UPDATE characters SET class = 'mage', role = 'ranged' WHERE member_id = ?").run(MEMBER);
    }

    return response;
  };

  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 0);
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE, CLASS_IDS["mage"], RAID_IDS["ranged"]]));
  database.close();
});

test("parallel ticks claim a row once and a dead worker's lease can expire", async () => {
  const { database, env } = setup();
  const fake = discord();
  await Promise.all([run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()))), run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())))]);
  assert.equal(fake.calls.length, 2);
  database.prepare("UPDATE member_role_sync SET completed_revision = 0, lease_token = 'dead', lease_until = ?").run("2026-10-03T20:00:00.000Z");
  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT lease_token FROM member_role_sync").get()?.["lease_token"], null);
  database.close();
});

test("configuration changes remove old role IDs; protected rank IDs are refused", async () => {
  const { database, env } = setup();
  const fake = discord();
  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  const changed = { ...CLASS_IDS, warrior: "810000000000000099" };
  await run(env, runMemberRoleSync({ ...env, DISCORD_CLASS_ROLE_IDS: JSON.stringify(changed) }, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.held, new Set([RANK_ROLE, changed.warrior, RAID_IDS["tank"]]));
  const count = fake.calls.length;
  await run(env, runMemberRoleSync({ ...env, DISCORD_RANK_ROLE_IDS: JSON.stringify({ raider: CLASS_IDS["warrior"] }) }, LATER, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.length, count);
  database.close();
});

test("member GET rejects HTTP 206 partial content instead of decoding roles", async () => {
  const { database, env } = setup();
  let calls = 0;

  const partialGet: typeof fetch = async (_url, init) => {
    calls += 1;

    if (init?.method === "GET") return Response.json({ roles: [RANK_ROLE] }, { status: 206 });

    return new Response(null, { status: 204 });
  };

  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(partialGet, createDiscordGlobalLimit())));
  assert.equal(calls, 1);
  assert.equal(database.prepare("SELECT last_error FROM member_role_sync").get()?.["last_error"], "discord_206");
  assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 0);
  database.close();
});

test("role PUT rejects HTTP 200 and HTTP 206 instead of treating them as success", async () => {
  for (const status of [200, 206]) {
    const { database, env } = setup();

    const transport: typeof fetch = async (_url, init) => {
      if (init?.method === "GET") return Response.json({ roles: [RANK_ROLE] }, { status: 200 });

      return new Response(null, { status });
    };

    await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(database.prepare("SELECT last_error FROM member_role_sync").get()?.["last_error"], `discord_${status}`);
    assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 0);
    database.close();
  }
});

test("role DELETE rejects HTTP 206 instead of treating it as success", async () => {
  const { database, env } = setup();
  const fake = discord();
  await run(env, runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  database.prepare("UPDATE characters SET is_main = 0, archived_at = ? WHERE member_id = ?").run(NOW, MEMBER);

  const partialDelete: typeof fetch = async (_url, init) => {
    if (init?.method === "GET") return Response.json({ roles: [...fake.held] }, { status: 200 });

    return new Response(null, { status: 206 });
  };

  await run(env, runMemberRoleSync(env, LATER, withDiscordGlobalLimit(partialDelete, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT last_error FROM member_role_sync").get()?.["last_error"], "discord_206");
  assert.equal(database.prepare("SELECT completed_revision FROM member_role_sync").get()?.["completed_revision"], 1);
  database.close();
});

test("failed Discord transport preserves MemberRoleDeliveryFailed tag, operation, and cause", async () => {
  const { database, env } = setup();
  const config = memberRoleConfig(env);
  assert.ok(config);

  const delivery: RoleDeliveryRow = {
    member_id: MEMBER,
    desired_class: "warrior",
    desired_role: "tank",
    role_overrides: "[]",
    managed_role_ids: JSON.stringify(config.ids),
    revision: 1,
    attempts: 0,
  };

  const getCause = new TypeError("socket closed during member GET");

  const getFailure = await runPure(
    Effect.flip(
      deliverMemberRoles(
        env,
        config,
        delivery,
        "lease-1",
        withDiscordGlobalLimit(async () => { throw getCause; }, createDiscordGlobalLimit()),
      ).pipe(Effect.provide(RoleStore.layer(env.DB))),
    ),
  );

  assert.ok(getFailure instanceof MemberRoleDeliveryFailed);
  assert.equal(getFailure._tag, "MemberRoleDeliveryFailed");
  assert.equal(getFailure.operation, "getMember");
  assert.equal(getFailure.cause, getCause);

  const putCause = new TypeError("socket closed during role PUT");

  const putFailure = await runPure(
    Effect.flip(
      deliverMemberRoles(
        env,
        config,
        delivery,
        "lease-1",
        withDiscordGlobalLimit(async (_url, init) => {
          if (init?.method === "GET") return Response.json({ roles: [RANK_ROLE] }, { status: 200 });
          throw putCause;
        }, createDiscordGlobalLimit()),
      ).pipe(Effect.provide(Layer.effect(
        RoleStore,
        Effect.map(RoleStore, real => RoleStore.of({
          ...real,
          isDeliveryCurrent: () => Effect.succeed(true),
        })).pipe(Effect.provide(RoleStore.layer(env.DB))),
      ))),
    ),
  );

  assert.ok(putFailure instanceof MemberRoleDeliveryFailed);
  assert.equal(putFailure._tag, "MemberRoleDeliveryFailed");
  assert.equal(putFailure.operation, "addRole");
  assert.equal(putFailure.cause, putCause);
  database.close();
});

test("malformed member JSON and invalid managed role schema preserve tagged decode failures", async () => {
  const { database, env } = setup();
  const config = memberRoleConfig(env);
  assert.ok(config);

  const delivery: RoleDeliveryRow = {
    member_id: MEMBER,
    desired_class: "warrior",
    desired_role: "tank",
    role_overrides: "[]",
    managed_role_ids: JSON.stringify(config.ids),
    revision: 1,
    attempts: 0,
  };

  const jsonFailure = await runPure(
    Effect.flip(
      deliverMemberRoles(
        env,
        config,
        delivery,
        "lease-1",
        withDiscordGlobalLimit(async () => new Response("{not-json", { status: 200 }), createDiscordGlobalLimit()),
      ).pipe(Effect.provide(RoleStore.layer(env.DB))),
    ),
  );

  assert.ok(jsonFailure instanceof MemberRoleDeliveryFailed);
  assert.equal(jsonFailure._tag, "MemberRoleDeliveryFailed");
  assert.equal(jsonFailure.operation, "readMember");
  assert.ok(jsonFailure.cause instanceof SyntaxError);

  const schemaFailure = await runPure(
    Effect.flip(
      deliverMemberRoles(
        env,
        config,
        { ...delivery, managed_role_ids: JSON.stringify(["not-a-snowflake"]) },
        "lease-1",
        withDiscordGlobalLimit(async () => Response.json({ roles: [RANK_ROLE] }, { status: 200 }), createDiscordGlobalLimit()),
      ).pipe(Effect.provide(RoleStore.layer(env.DB))),
    ),
  );

  assert.ok(schemaFailure instanceof MemberRoleDeliveryFailed);
  assert.equal(schemaFailure._tag, "MemberRoleDeliveryFailed");
  assert.equal(schemaFailure.operation, "decodeManagedRoles");
  assert.ok(schemaFailure.cause !== undefined);
  database.close();
});

test("D1Failed from isDeliveryCurrent propagates out of runMemberRoleSync without calling finishDelivery", async () => {
  const { database, env } = setup();
  const fake = discord();
  let finishCalls = 0;
  const d1Cause = new Error("D1 unavailable during isDeliveryCurrent");
  const realRoleStore = RoleStore.layer(env.DB);

  const failingRoleStore = Layer.effect(
    RoleStore,
    Effect.map(RoleStore, real => RoleStore.of({
      ...real,
      isDeliveryCurrent: () => Effect.fail(new D1Failed({ operation: "isDeliveryCurrent", cause: d1Cause })),
      finishDelivery: input => Effect.sync(() => { finishCalls += 1; }).pipe(Effect.andThen(real.finishDelivery(input))),
    })).pipe(Effect.provide(realRoleStore)),
  );

  const failure = await runPure(
    Effect.flip(
      runMemberRoleSync(env, NOW, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())).pipe(
        Effect.provide(Layer.mergeAll(failingRoleStore, BotLogStore.layer(env.DB))),
      ),
    ),
  );

  assert.ok(failure instanceof D1Failed);
  assert.equal(failure.operation, "isDeliveryCurrent");
  assert.equal(failure.cause, d1Cause);
  assert.equal(finishCalls, 0);
  database.close();
});
