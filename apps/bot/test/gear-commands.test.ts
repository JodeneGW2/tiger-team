import { discordCall } from "./discord-call.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { GearStore } from "../src/stores/gear-store.ts";
import { lootRecordStatements } from "../src/stores/gear-store.ts";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { handleGearCommand, processGearCommandJob, runGearCommandMaintenance, type GearCommandEnv, type GearContext } from "../src/gear-commands.ts";
import { run, type WithDb, type WithDbContext } from "./run-effect.ts";
import { beforeFirstBatch } from "./core/addon-fixture.ts";
import type { CommandInput } from "../src/command-context.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-09T21:00:00.000Z";

const ACTOR = "member-1";

const TARGET = "member-2";

const REVIEW_THREAD = "500000000000000001";

function seedMember(database: DatabaseSync, id: string, rank: string, duties = "[]", leftAt: string | null = null): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, id, rank, duties, "2026-01-01T00:00:00.000Z", leftAt);
}

function seedCharacter(database: DatabaseSync, id: number, memberId: string, firstName: string, archivedAt: string | null = null): void {
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at)
    VALUES (?, ?, ?, 'Tester', 'Warrior', 'Protection', 'tank', 1, ?)
  `).run(id, memberId, firstName, archivedAt);
}

function seedRaid(database: DatabaseSync, status = "done", thread: string | null = REVIEW_THREAD): void {
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status, discord_thread)
    VALUES (1, '2026-12-09T12:00:00.000Z', '2026-12-09T13:30:00.000Z', 'Hyjal Summit', 20, ?, ?)
  `).run(status, thread);
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES (1, 'Rage Winterchill', 1, 'progress', 2)").run();
}

function seedBis(database: DatabaseSync): void {
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('bis-protection', 'Approved protection list', 'upload', 'members', 'gear/bis-protection.md', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'hyjal', 1, 'approved', 'bis-protection', ?, ?)").run(ACTOR, NOW);
  database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (1, 'shield', 1, NULL, 'Bulwark of the Ancient Kings', 'https://example.test/bulwark', 'Rage Winterchill')").run();
}

async function replyText(response: Response | null | undefined): Promise<string> {
  assert.ok(response, "the command answered");

  const body = Schema.decodeUnknownSync(commandReplySchema)(await response.json());

  return body.data?.content ?? "";
}

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, ACTOR, "officer", '["loot"]');
  seedMember(database, TARGET, "raider");
  seedCharacter(database, 1, ACTOR, "LootOfficer");
  seedCharacter(database, 2, TARGET, "TargetRaider");
  seedRaid(database);
  seedBis(database);
  const calls: string[] = [];

  const env: WithDb<GearCommandEnv> = {
    DB: d1,
    JOBS: { async send(input) { calls.push(`queue:${input.id}`); } },
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000001",
  };

  return { database, d1, env, calls };
}

function command(name: "gear" | "loot", path: readonly string[], actorId: string, values: ReadonlyMap<string, string | number | boolean>, id = "700000000000000001", channelId: string | null = REVIEW_THREAD): CommandInput {
  return { id, actorId, token: "interaction-token", channelId, name, path, values, users: {} };
}

function context(env: WithDb<GearCommandEnv>, calls: string[]): WithDbContext<GearContext> {
  return {
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);

      if (url.includes("/threads/active")) return Response.json({ threads: [] });

      if (url.endsWith("/threads")) return Response.json({ id: "600000000000000001" });

      if ((init?.method ?? "GET") === "GET" && url.includes("/messages")) return Response.json([]);

      if (url.includes("/messages")) return Response.json({ id: "600000000000000002" });

      return new Response(null, { status: 204 });
    }, createDiscordGlobalLimit()),
    now: NOW,
  };
}

const commandReplySchema = looseStruct({
  data: Schema.optional(looseStruct({ content: Schema.optional(Schema.String) })),
});

const queuedGearJob = Schema.Struct({
  id: Schema.String,
  job_key: Schema.String,
  kind: Schema.Literals(["gear_review_delivery", "gear_deploy_delivery"]),
  payload: Schema.String,
});

async function jobFor(database: DatabaseSync, kind: string): Promise<typeof queuedGearJob.Type> {
  return requireRow(database, "SELECT id, job_key, kind, payload FROM jobs WHERE kind = ?", [kind], queuedGearJob);
}

function jobInput(row: typeof queuedGearJob.Type): Parameters<typeof processGearCommandJob>[0] {
  return {
    ...row,
    state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null,
  };
}

test("the BiS and loot paths save state and queue durable deliveries; the retired gear plan paths do nothing and keep old plan rows", async () => {
  const setup = fixture();
  const ctx = context(setup.env, setup.calls);
  setup.database.prepare("INSERT INTO wishlists (character_id, member_id, item_name, claim, updated_at) VALUES (2, ?, 'Bulwark of the Ancient Kings', 'main', ?)").run(TARGET, NOW);

  for (const path of [["gear", "wishlist", "add"], ["gear", "wishlist", "show"], ["gear", "wishlist", "remove"]]) {
    const reply = await run(ctx.env, handleGearCommand(command("gear", path, TARGET, new Map<string, string | number | boolean>([["item", "Bulwark of the Ancient Kings"], ["boss", "Rage Winterchill"]])), ctx));
    assert.match(await replyText(reply), /doesn't work/u, path.join(" "));
  }

  const candidates = await run(ctx.env, handleGearCommand(command("loot", ["loot", "candidates"], ACTOR, new Map<string, string | number | boolean>([["item", "Bulwark of the Ancient Kings"]]), "700000000000000003", null), ctx));
  assert.match(await replyText(candidates), /not available/u, "the plan-based candidates list is retired");
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries").get()?.["count"], 0);

  const bis = await run(ctx.env, handleGearCommand(command("gear", ["gear", "bis"], TARGET, new Map()), ctx));
  assert.match(await replyText(bis), /Bulwark of the Ancient Kings/);
  assert.equal(setup.database.prepare("SELECT item_id FROM bis_items").get()?.["item_id"], null);

  const recorded = await run(ctx.env, handleGearCommand(command("loot", ["loot", "record"], ACTOR, new Map<string, string | number | boolean>([
    ["item", "Bulwark of the Ancient Kings"], ["member", TARGET], ["boss", "Rage Winterchill"], ["reason", "Main-spec upgrade with the confirmed raid record."], ["raid", "1"],
  ]), "700000000000000004"), ctx));

  assert.match(await replyText(recorded), /queued/);
  const loot = setup.database.prepare("SELECT item_id, item_name, boss, awarded_by, reason FROM loot WHERE interaction_id = ?").get("700000000000000004");
  assert.deepEqual({ ...loot }, { item_id: null, item_name: "Bulwark of the Ancient Kings", boss: "Rage Winterchill", awarded_by: ACTOR, reason: "Main-spec upgrade with the confirmed raid record." });
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM wishlists WHERE member_id = ?").get(TARGET)?.["count"], 1, "a delivery no longer deletes an old plan row");
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries WHERE interaction_id = ?").get("700000000000000004")?.["count"], 1);
  await run(setup.env, processGearCommandJob(jobInput(await jobFor(setup.database, "gear_review_delivery")), setup.env, ctx.transport, () => new Date(NOW)));
  assert.ok(setup.calls.some(call => call === `POST https://discord.com/api/v10/channels/${REVIEW_THREAD}/messages`), "the review thread gets the loot line");
  setup.database.close();
});

test("awards survive missing review threads and replay does not duplicate", async () => {
  const setup = fixture();
  setup.database.prepare("UPDATE raids SET discord_thread = NULL").run();
  const input = { raidId: 1, memberId: TARGET, itemName: "Manual Item", boss: "Rage Winterchill", reason: "Confirmed upgrade", interactionId: "replay-1", now: NOW };
  const first = await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, input)));
  assert.equal(first.outcome, "ok");
  assert.equal(first.created, true);
  assert.equal((await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, input)))).outcome, "already_recorded");
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot WHERE interaction_id = ?").get("replay-1")?.["count"], 1);
  setup.database.close();
});

test("the loot write statement needs the loot duty as a real duty, not as text in broken duties", async () => {
  const setup = fixture();

  const write = (interactionId: string) => setup.d1.batch?.(lootRecordStatements(setup.d1, { member_id: ACTOR }, {
    raidId: 1, memberId: TARGET, characterId: 2, itemName: "Manual Item", boss: "Rage Winterchill", reason: "Confirmed upgrade", interactionId, now: NOW, commitToken: null,
  }));

  const written = () => setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"];

  setup.database.prepare("UPDATE members SET duties = 'not json \"loot\"' WHERE id = ?").run(ACTOR);
  await write("broken-duties");

  assert.equal(written(), 0, "broken duties that contain the word loot record nothing");
  setup.database.prepare("UPDATE members SET duties = '[\"loot\"]' WHERE id = ?").run(ACTOR);
  await write("real-duty");

  assert.equal(written(), 1, "the loot duty records");
  setup.database.close();
});

test("old site update deliveries cannot block recovery of a review when its thread opens", async t => {
  const setup = fixture();
  t.after(() => setup.database.close());
  const env = { ...setup.env };

  const insert = setup.database.prepare(`
    INSERT INTO gear_deliveries (key, interaction_id, kind, actor_id, payload, state, created_at, updated_at)
    VALUES (?, ?, 'deploy', ?, '{}', 'pending', ?, '2025-01-01')
  `);

  for (let index = 0; index < 100; index++) insert.run(`deploy-${index}`, String(index), ACTOR, NOW);
  const values = new Map([["item", "Shield"], ["member", TARGET], ["boss", "Rage Winterchill"], ["reason", "Upgrade"], ["raid", "1"]]);
  const reply = await run(env, handleGearCommand(command("loot", ["loot", "record"], ACTOR, values), context(env, setup.calls)));
  assert.equal(await replyText(reply), "Loot saved. The review is queued.");
  const job = await jobFor(setup.database, "gear_review_delivery");

  setup.database.prepare("UPDATE gear_deliveries SET state = 'waiting' WHERE key = ?").run(job.id);
  setup.database.prepare("UPDATE jobs SET state = 'done', finished_at = ? WHERE id = ?").run(NOW, job.id);
  await run(env, runGearCommandMaintenance(env, NOW));
  assert.equal(setup.database.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id)?.["state"], "enqueued");

});

test("old public site update jobs finish without a request and do not reopen", async () => {
  const setup = fixture();

  for (const state of ["pending", "waiting"]) {
    const key = `gear-loot-deploy:${state}`;
    const job = { id: key, job_key: key, kind: "gear_deploy_delivery" as const, payload: JSON.stringify({ delivery_key: key }) };
    setup.database.prepare("INSERT INTO gear_deliveries (key, interaction_id, kind, actor_id, payload, state, created_at, updated_at) VALUES (?, ?, 'deploy', ?, '{}', ?, ?, ?)").run(key, key, ACTOR, state, NOW, NOW);
    setup.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'gear_deploy_delivery', ?, 'enqueued', 0, ?, ?)").run(key, key, job.payload, NOW, NOW);

    const refuse: typeof fetch = async () => { throw new Error("an old site update must not send a request"); };

    assert.equal(await run(setup.env, processGearCommandJob(jobInput(job), setup.env, withDiscordGlobalLimit(refuse, createDiscordGlobalLimit()), () => new Date(NOW))), true);
    await run(setup.env, runGearCommandMaintenance(setup.env, NOW));
    assert.equal(setup.database.prepare("SELECT state FROM jobs WHERE id = ?").get(key)?.["state"], "done");
  }

  setup.database.close();
});

test("BiS refuses a member who left and reports missing approval for an active member", async () => {
  const setup = fixture();
  seedMember(setup.database, "left", "raider", "[]", "2026-10-01T00:00:00.000Z");
  seedCharacter(setup.database, 4, "left", "LeftRaider");
  setup.database.prepare("DELETE FROM bis_lists").run();
  assert.equal((await run(setup.d1, Effect.flatMap(GearStore, store => store.bis({ member_id: TARGET }, {})))).outcome, "not_approved");
  assert.equal((await run(setup.d1, Effect.flatMap(GearStore, store => store.bis({ member_id: "left" }, {})))).outcome, "not_authorized");
  setup.database.close();
});

test("/officer loot record refuses a live raid and an addon-booked copy, and changes nothing", async () => {
  const setup = fixture();
  const ctx = context(setup.env, setup.calls);

  const record = (item: string, id: string) => run(ctx.env, handleGearCommand(command("loot", ["loot", "record"], ACTOR, new Map<string, string | number | boolean>([
    ["item", item], ["member", TARGET], ["boss", "Rage Winterchill"], ["reason", "Main-spec upgrade with the confirmed raid record."], ["raid", "1"],
  ]), id), ctx));

  const count = () => setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"];

  setup.database.prepare("UPDATE raids SET status = 'live', ends_at = '2026-12-09T22:00:00.000Z' WHERE id = 1").run();
  assert.match(await replyText(await record("Bulwark of the Ancient Kings", "700000000000000010")), /addon books the loot of a raid until it settles/);
  assert.equal(count(), 0);

  setup.database.prepare("UPDATE raids SET status = 'done', ends_at = '2026-12-09T13:30:00.000Z' WHERE id = 1").run();
  setup.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (1, 'settled', ?, ?)").run(NOW, NOW);
  setup.database.prepare("INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, settled_at) VALUES ('slot-1', 1, 1, 5001, 'Bulwark of the Ancient Kings', 'Rage Winterchill', 'delivered', ?)").run(NOW);
  assert.match(await replyText(await record("bulwark of the ancient kings", "700000000000000011")), /already booked this item/);
  assert.equal(count(), 0);
  assert.match(await replyText(await record("Another Shield", "700000000000000012")), /Loot saved/, "a correction of another item is open after the settlement");
  assert.equal(count(), 1);
});

test("must fail: /officer loot record refuses a duplicate copy in D1 until second_copy is true and writes no delivery or job", async () => {
  const setup = fixture();
  const ctx = context(setup.env, setup.calls);

  try {
    const record = (item: string, id: string, secondCopy?: boolean) => {
      const values = new Map<string, string | number | boolean>([
        ["item", item],
        ["member", TARGET],
        ["boss", "Rage Winterchill"],
        ["reason", "Confirmed manual award."],
        ["raid", "1"],
      ]);

      if (secondCopy !== undefined) values.set("second_copy", secondCopy);

      return run(ctx.env, handleGearCommand(command("loot", ["loot", "record"], ACTOR, values, id), ctx));
    };

    assert.match(await replyText(await record("Bulwark of the Ancient Kings", "700000000000000020")), /Loot saved/u);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"], 1);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries").get()?.["count"], 1);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'gear_review_delivery'").get()?.["count"], 1);

    const refused = await replyText(await record("  bulwark of the ancient kings  ", "700000000000000021"));

    assert.match(refused, /second_copy/u);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"], 1);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries").get()?.["count"], 1);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'gear_review_delivery'").get()?.["count"], 1);

    const second = await replyText(await record("Bulwark of the Ancient Kings", "700000000000000022", true));

    assert.match(second, /Loot saved/u);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"], 2);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries").get()?.["count"], 2);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'gear_review_delivery'").get()?.["count"], 2);

    const replayed = await replyText(await record("Bulwark of the Ancient Kings", "700000000000000020"));

    assert.equal(replayed, "Already recorded.");
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"], 2);
  } finally {
    setup.database.close();
  }
});

test("must fail: GearStore.recordLoot enforces duplicate protection in D1 under races and keeps secondCopy scoped only to duplicates", async () => {
  const setup = fixture();

  try {
    const base = { raidId: 1, memberId: TARGET, itemName: "Bulwark of the Ancient Kings", boss: "Rage Winterchill", reason: "Confirmed", now: NOW };

    const racing = beforeFirstBatch(setup.d1, async () => {
      const winner = await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, interactionId: "race-winner" })));

      assert.equal(winner.outcome, "ok");
    });

    const loser = await run(racing, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, itemName: "  bulwark of the ancient kings  ", interactionId: "race-loser" })));

    assert.equal(loser.outcome, "duplicate");
    assert.equal(loser.record, null);
    assert.equal(loser.created, false);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM loot").get()?.["count"], 1);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM gear_deliveries WHERE interaction_id = 'race-loser'").get()?.["count"], 0);
    assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id = 'gear-loot-review:race-loser'").get()?.["count"], 0);

    const replay = await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, interactionId: "race-winner" })));

    assert.equal(replay.outcome, "already_recorded");

    const raceBooked = beforeFirstBatch(setup.d1, () => {
      setup.database.prepare("INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, settled_at) VALUES ('slot-race', 1, 1, 5001, 'Bulwark of the Ancient Kings', 'Rage Winterchill', 'delivered', ?)").run(NOW);
    });

    const bookedBeforeDuplicate = await run(raceBooked, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, interactionId: "race-booked" })));

    assert.equal(bookedBeforeDuplicate.outcome, "addon_booked");

    const bookedWithSecondCopy = await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, interactionId: "booked-second", secondCopy: true })));

    assert.equal(bookedWithSecondCopy.outcome, "addon_booked");

    setup.database.prepare("UPDATE raids SET status = 'live', ends_at = '2026-12-09T22:00:00.000Z' WHERE id = 1").run();
    const liveWithSecondCopy = await run(setup.d1, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: ACTOR }, { ...base, itemName: "Second Shield", interactionId: "live-second", secondCopy: true })));

    assert.equal(liveWithSecondCopy.outcome, "raid_open");
  } finally {
    setup.database.close();
  }
});

test("a loot delivery reads the review thread, then posts the loot line once with no pings", async () => {
  const setup = fixture();
  await run(setup.env, handleGearCommand(command("loot", ["loot", "record"], ACTOR, new Map<string, string | number | boolean>([
    ["item", "Bulwark of the Ancient Kings"], ["member", TARGET], ["boss", "Rage Winterchill"], ["reason", "Main-spec upgrade."], ["raid", "1"],
  ]), "700000000000000004"), context(setup.env, setup.calls)));
  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init));

    return init?.method === "GET" ? Response.json([]) : Response.json({ id: "600000000000000002" });
  };

  assert.equal(await run(setup.env, processGearCommandJob(jobInput(await jobFor(setup.database, "gear_review_delivery")), setup.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
  assert.deepEqual(calls, [
    `GET /api/v10/channels/${REVIEW_THREAD}/messages?limit=25 Bot test-token null`,
    `POST /api/v10/channels/${REVIEW_THREAD}/messages Bot test-token application/json {"content":"Loot recorded · Bulwark of the Ancient Kings · TargetRaider Tester · Rage Winterchill · Main-spec upgrade.<marker>","allowed_mentions":{"parse":[]}}`,
  ]);
  assert.deepEqual(setup.database.prepare("SELECT result_ref FROM gear_deliveries WHERE result_ref IS NOT NULL").all().map(row => ({ ...row })), [{ result_ref: `${REVIEW_THREAD}:600000000000000002` }]);
  setup.database.close();
});
