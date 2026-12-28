import assert from "node:assert/strict";
import { test } from "node:test";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runFoundingRanks } from "../src/founding-ranks.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-10-05T12:00:00.000Z";

function setup() {
  const opened = openMigratedDatabase();
  const { database } = opened;

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('gm', 'GM', 'gm', ?)").run(NOW);

  const rows = [
    ["alder", "trial", 1, 1, null, null],
    ["bramble", "trial", 1, 1, null, null],
    ["cedar", "member", 1, 1, null, null],
    ["linden", "member", 1, 1, null, null],
    ["rowan", "founding", 1, 1, null, null],
    ["friend", "member", 0, 1, null, null],
    ["trial", "trial", 0, 1, null, null],
    ["reserve", "reserve", 1, 1, null, null],
    ["officer", "officer", 1, 1, null, null],
    ["raider", "raider", 1, 1, null, null],
    ["alt", "trial", 1, 0, null, null],
    ["archived", "trial", 1, 1, NOW, null],
    ["left", "trial", 1, 1, null, NOW],
  ] as const;

  for (const [id, rank, founding, isMain, archived, left] of rows) {
    database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at, left_at, duties) VALUES (?, ?, ?, ?, ?, ?, '[\"logistics\"]')").run(id, id, rank, founding, NOW, left);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, 'Main', 'warrior', 'protection', 'tank', ?, ?)").run(id, id, isMain, archived);
  }

  database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('no-main', 'No Main', 'member', 1, ?)").run(NOW);

  return { ...opened, env: { DB: opened.d1, DISCORD_BOT_LOG_CHANNEL_ID: "600000000000000001" } };
}

test("the one-time pass promotes only active founders with an active main and records the GM", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  await Promise.all([run(env, runFoundingRanks(env, NOW)), run(env, runFoundingRanks(env, NOW))]);
  const changed = database.prepare("SELECT id, rank, founding, duties, rank_set_by, rank_set_at FROM members WHERE rank_set_at IS NOT NULL ORDER BY id").all();
  assert.deepEqual(changed.map(row => ({ ...row })), ["alder", "bramble", "cedar", "linden", "rowan"].map(id => ({
    id, rank: "raider", founding: 1, duties: '["logistics"]', rank_set_by: "gm", rank_set_at: NOW,
  })));
  const notices = database.prepare("SELECT payload FROM jobs WHERE kind = 'raid_command_post' ORDER BY id").all();
  assert.equal(notices.length, 5);

  for (const row of notices) {
    const payload = JSON.parse(String(row.payload));
    assert.equal(payload.channel_id, env.DISCORD_BOT_LOG_CHANNEL_ID);
    assert.match(payload.message.content, /^\w+ Main \((trial|member|founding) -> Raider; Founding Member kept\)\.$/u);
    assert.deepEqual(payload.message.allowed_mentions, { parse: [] });
  }

  assert.equal(database.prepare("SELECT state FROM jobs WHERE kind = 'founding_ranks'").get()?.state, "done");
  database.prepare("UPDATE members SET rank = 'trial' WHERE id = 'alder'").run();
  await run(env, runFoundingRanks(env, "2026-10-06T12:00:00.000Z"));
  assert.equal(database.prepare("SELECT rank FROM members WHERE id = 'alder'").get()?.rank, "trial");
  assert.equal(database.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 6);
});

test("a failed pass rolls back ranks, notices, and the ledger so it can retry", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  database.exec("CREATE TRIGGER fail_promotion BEFORE UPDATE OF rank ON members BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  await assert.rejects(run(env, runFoundingRanks(env, NOW)), /test failure/u);
  assert.equal(database.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
  assert.equal(database.prepare("SELECT count(*) AS n FROM members WHERE rank_set_at IS NOT NULL").get()?.n, 0);
  database.exec("DROP TRIGGER fail_promotion");
  await run(env, runFoundingRanks(env, NOW));
  assert.equal(database.prepare("SELECT count(*) AS n FROM members WHERE rank_set_at IS NOT NULL").get()?.n, 5);
});

test("the pass needs a bot-log channel and an active GM before it records completion", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const counted = countD1(env.DB);
  assert.deepEqual((await counted.measure(() => run(counted, runFoundingRanks({}, NOW)))).counts, { statements: 0, batches: 0 });
  assert.equal(database.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gm'").run(NOW);
  await assert.rejects(run(env, runFoundingRanks(env, NOW)), /one active GM/u);
  assert.equal(database.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
});
