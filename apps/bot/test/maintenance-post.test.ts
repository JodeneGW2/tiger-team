import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { claimRun, claimTrackedRun, readSetting, writeSetting } from "../src/maintenance-post.ts";
import { run } from "./run-effect.ts";

const T = (minute: number) => `2026-12-15T12:${String(minute).padStart(2, "0")}:00.000Z`;

const settingRow = Schema.Struct({ value: Schema.String, updated_at: Schema.String, updated_by: Schema.NullOr(Schema.String) });

test("a run lease admits one run per scheduled time and no second run until the lease ends", async () => {
  const { database, d1 } = openMigratedDatabase();

  assert.equal(await run(d1, claimRun("board_run", T(0))), true);
  assert.equal(await run(d1, claimRun("board_run", T(0))), false, "a second invocation for the same time");
  assert.equal(await run(d1, claimRun("board_run", T(3))), false, "a run that starts inside the lease");
  assert.equal(await run(d1, claimRun("other_run", T(3))), true, "each key has its own lease");
  assert.equal(await run(d1, claimRun("board_run", T(4))), true, "the lease ends after four minutes");
  database.close();
});

test("a maintenance write saves the value and keeps the actor that the row already has", async () => {
  const { database, d1 } = openMigratedDatabase();
  const row = () => requireRow(database, "SELECT value, updated_at, updated_by FROM settings WHERE key = ?", ["news_role"], settingRow);

  assert.equal(await run(d1, readSetting("news_role")), null);
  await run(d1, writeSetting("news_role", "1", T(0)));
  assert.deepEqual(row(), { value: "1", updated_at: T(0), updated_by: "maintenance" });

  database.prepare("UPDATE settings SET updated_by = ? WHERE key = ?").run("officer", "news_role");
  await run(d1, writeSetting("news_role", "2", T(5)));
  assert.deepEqual(row(), { value: "2", updated_at: T(5), updated_by: "officer" });
  assert.equal(await run(d1, readSetting("news_role")), "2");
  database.close();
});

test("a tracked run lease stays fresh on new keys and detects untagged legacy claims across retries and rollbacks", async () => {
  const { database, d1 } = openMigratedDatabase();
  const row = (key: string) => requireRow(database, "SELECT value, updated_at, updated_by FROM settings WHERE key = ?", [key], settingRow);

  assert.equal(await run(d1, claimTrackedRun("fresh_run", T(0))), "fresh");
  assert.equal(await run(d1, claimTrackedRun("fresh_run", T(0))), "busy");
  assert.equal(await run(d1, claimTrackedRun("fresh_run", T(3))), "busy");
  assert.equal(await run(d1, claimTrackedRun("fresh_run", T(4))), "fresh");

  assert.equal(await run(d1, claimRun("fresh_run", T(8))), true, "an older Worker can still claim after lease expiry");
  assert.equal(await run(d1, claimTrackedRun("fresh_run", T(12))), "legacy", "an untagged rollback write turns later claims legacy");

  database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)")
    .run("legacy_run", JSON.stringify({ run: T(0), until: T(4) }), T(0), "officer");
  assert.equal(await run(d1, claimTrackedRun("legacy_run", T(3))), "busy");
  assert.equal(await run(d1, claimTrackedRun("legacy_run", T(4))), "legacy");
  assert.equal(row("legacy_run").updated_by, "officer");
  assert.equal(await run(d1, claimTrackedRun("legacy_run", T(8))), "legacy");
  database.close();
});
