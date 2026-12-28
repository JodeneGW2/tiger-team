import assert from "node:assert/strict";
import { test } from "node:test";
import { openBefore } from "./migration.ts";

const MIGRATION_177 = "177_event_repeat_creates.sql";

const HASH_A = "a".repeat(64);

const HASH_B = "b".repeat(64);

const ID_0 = "0123456789abcdef";

const ID_1 = "1123456789abcdef";

const IDS_TWO = JSON.stringify([ID_0, ID_1]);

const INSERT_SQL = `INSERT INTO event_repeat_creates (
  id, creator_id, channel_id, key_digest, input_digest, input_json,
  occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
  scan_index, first_starts_at, status, reconcile_due_at, revision, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

test("migration 177 preserves prior event rows, requires no members row, and supports prior Worker writes", t => {
  const { database, sql } = openBefore(MIGRATION_177, "176_attendance_member_status.sql");

  t.after(() => database.close());

  database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, 'published', ?)")
    .run("fedcba9876543210", "300000000000000004", "2026-11-10T01:00:00.000Z", "2026-11-01T12:00:00.000Z");
  database.prepare("INSERT INTO event_series (id, creator_id, input_json, until_date, next_index, status, created_at, updated_at) VALUES (?, ?, '{}', NULL, 2, 'active', ?, ?)")
    .run("abcdef0123456789", "400000000000000002", "2026-11-01T12:00:00.000Z", "2026-11-01T12:00:00.000Z");

  database.exec(sql);

  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_repeat_creates").get()?.["n"], 0, "no backfill row is inserted");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_index").get()?.["n"], 1, "existing event_index row stays intact");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_series").get()?.["n"], 1, "existing event_series row stays intact");

  const indexes = database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'event_repeat_creates' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(row => String(row["name"]));

  assert.deepEqual(indexes, [
    "idx_event_repeat_creates_due",
    "idx_event_repeat_creates_status_start",
    "idx_event_repeat_creates_terminal_updated",
  ]);

  database.prepare(INSERT_SQL).run(
    ID_0, "400000000000000099", "300000000000000004", HASH_A, HASH_B, '{"title":"Town Hall"}',
    IDS_TWO, "uu", 2, 0, 0, 0, "2026-11-10T01:00:00.000Z", "pending", 1_793_642_400_000, 1,
    "2026-11-02T18:00:00.000Z", "2026-11-02T18:00:00.000Z",
  );
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_repeat_creates").get()?.["n"], 1, "guild owner without members row can be stored");

  database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, 'published', ?)")
    .run("1020304050607080", "300000000000000004", "2026-11-17T01:00:00.000Z", "2026-11-03T12:00:00.000Z");
  database.prepare("UPDATE event_series SET next_index = 3 WHERE id = ?").run("abcdef0123456789");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_repeat_creates").get()?.["n"], 1, "preserved repeat row stays readable across rollback");
});

test("migration 177 enforces active, terminal, count, digest, and state constraints", t => {
  const { database, sql } = openBefore(MIGRATION_177, "176_attendance_member_status.sql");

  t.after(() => database.close());
  database.exec(sql);

  const insert = database.prepare(INSERT_SQL);

  const ids52 = Array.from({ length: 52 }, (_, i) => i.toString(16).padStart(16, "0"));
  const ids53 = [...ids52, (52).toString(16).padStart(16, "0")];
  const now = "2026-11-02T18:00:00.000Z";

  const add = ({
    id = ID_0, key = HASH_A, input = "{}", ids = IDS_TWO, states = "uu", total = 2, saved = 0,
    missing = 0, status = "pending", due = 100,
  }: {
    id?: string; key?: string; input?: string | null; ids?: string; states?: string; total?: number;
    saved?: number; missing?: number; status?: string; due?: number | null;
  }) => insert.run(
    id, "400000000000000002", "300000000000000004", key, HASH_B, input, ids, states, total,
    saved, missing, 0, "2026-11-10T01:00:00.000Z", status, due, 1, now, now,
  );

  assert.throws(() => add({ input: null }), /CHECK/u);
  assert.throws(() => add({ status: "retry_required", due: null }), /CHECK/u);
  assert.throws(() => add({ states: "ss", saved: 2, status: "completed", due: null }), /CHECK/u);
  assert.throws(() => add({ input: null, states: "sm", saved: 1, missing: 1, status: "expired" }), /CHECK/u);
  assert.throws(() => add({ ids: JSON.stringify([ID_0]), states: "u", total: 1 }), /CHECK/u);
  assert.throws(() => add({ states: "uuu" }), /CHECK/u);
  assert.throws(() => add({ states: "ux" }), /CHECK/u);
  assert.throws(() => add({ key: "raw-idempotency-key" }), /CHECK/u);
  assert.throws(() => add({ states: "sm", saved: 2, missing: 1 }), /CHECK/u);
  assert.throws(() => add({ id: "0".repeat(16), ids: JSON.stringify(ids53), states: "u".repeat(53), total: 53 }), /CHECK/u);

  add({ id: "0".repeat(16), ids: JSON.stringify(ids52), states: "u".repeat(52), total: 52 });
  assert.equal(database.prepare("SELECT total_count FROM event_repeat_creates WHERE id = ?").get("0".repeat(16))?.["total_count"], 52);

  insert.run(
    ID_0, "400000000000000002", "300000000000000004", HASH_A, HASH_B, null,
    IDS_TWO, "ss", 2, 2, 0, 0, "2026-11-10T01:00:00.000Z", "completed", null, 2, "2026-11-02T18:00:00.000Z", "2026-11-02T18:01:00.000Z",
  );
  assert.equal(database.prepare("SELECT status FROM event_repeat_creates WHERE id = ?").get(ID_0)?.["status"], "completed");

  const defaultLease = database.prepare("SELECT owner_confirmed, lease_owner, lease_until FROM event_repeat_creates WHERE id = ?").get("0".repeat(16));

  assert.equal(defaultLease?.["owner_confirmed"], 0);
  assert.throws(() => database.prepare("UPDATE event_repeat_creates SET owner_confirmed = 2 WHERE id = ?").run("0".repeat(16)), /CHECK/u);
  assert.equal(defaultLease?.["lease_owner"], null, "lease_owner defaults to null");
  assert.equal(defaultLease?.["lease_until"], null, "lease_until defaults to null");

  const updateLease = database.prepare("UPDATE event_repeat_creates SET lease_owner = ?, lease_until = ? WHERE id = ?");

  assert.throws(() => updateLease.run("owner-1", null, "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run(null, 500, "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run("", 500, "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run(" owner-1 ", 500, "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run("x".repeat(65), 500, "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run("owner-1", "not-a-number", "0".repeat(16)), /CHECK/u);
  assert.throws(() => updateLease.run("owner-1", 500.5, "0".repeat(16)), /CHECK/u);

  assert.throws(() => updateLease.run("owner-1", 500, ID_0), /CHECK/u);
  insert.run(
    "2223456789abcdef", "400000000000000002", "300000000000000004", HASH_A, HASH_B, null,
    JSON.stringify(["2223456789abcdef", ID_1]), "sm", 2, 1, 1, 0, "2026-11-10T01:00:00.000Z", "dismissed", null, 2, "2026-11-02T18:00:00.000Z", "2026-11-02T18:01:00.000Z",
  );
  assert.throws(() => updateLease.run("owner-1", 500, "2223456789abcdef"), /CHECK/u);

  updateLease.run("owner-1", 1_793_642_445_000, "0".repeat(16));
  const leased = database.prepare("SELECT lease_owner, lease_until FROM event_repeat_creates WHERE id = ?").get("0".repeat(16));

  assert.equal(leased?.["lease_owner"], "owner-1");
  assert.equal(leased?.["lease_until"], 1_793_642_445_000);
  updateLease.run(null, null, "0".repeat(16));

  insert.run(
    "3323456789abcdef", "400000000000000002", "300000000000000004", HASH_A, HASH_B, null,
    JSON.stringify(["3323456789abcdef", ID_1]), "sc", 2, 1, 0, 0, "2026-11-10T01:00:00.000Z", "conflict", null, 2, "2026-11-02T18:00:00.000Z", "2026-11-02T18:01:00.000Z",
  );
  updateLease.run("owner-conflict", 1_793_642_445_000, "3323456789abcdef");
  assert.equal(database.prepare("SELECT lease_owner FROM event_repeat_creates WHERE id = ?").get("3323456789abcdef")?.["lease_owner"], "owner-conflict");
});
