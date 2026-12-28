import { migrate, migrateBefore } from "./migrations.ts";
import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { run } from "../run-effect.ts";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import type { Actor } from "../../src/stores/jobs-store.ts";
import { getOwnApplicationStatus } from "../../src/domain/application.ts";
import { setSignupGroups } from "../../src/domain/raid-commands.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

test("bindings of one prepared statement stay independent in a batch", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.exec("CREATE TABLE bound_values (value INTEGER)");
  const insert = d1.prepare("INSERT INTO bound_values VALUES (?)");

  await d1.batch([insert.bind(1), insert.bind(2)]);
  assert.deepEqual(database.prepare("SELECT value FROM bound_values ORDER BY rowid").all().map(row => row["value"]), [1, 2]);
});

const actor: Actor = { member_id: "member-1" };

class FailingStatement implements D1PreparedStatement {
  private readonly delegate: D1PreparedStatement;

  public constructor(delegate: D1PreparedStatement) {
    this.delegate = delegate;
  }

  public bind(...values: D1Value[]): D1PreparedStatement {
    return new FailingStatement(this.delegate.bind(...values));
  }

  public async run(): Promise<D1Result> {
    throw new Error("simulated result_ref write failure");
  }

  public async first<T extends object>(): Promise<T | null> {
    throw new Error("simulated result_ref write failure");
  }

  public all<T extends object>(): Promise<{ readonly results: T[] }> {
    return this.delegate.all<T>();
  }
}

class FailingPostingResultDatabase implements D1Database {
  private failNextResultWrite = true;

  private readonly delegate: D1Database;

  public constructor(delegate: D1Database) {
    this.delegate = delegate;
  }

  public prepare(query: string): D1PreparedStatement {
    const statement = this.delegate.prepare(query);

    if (this.failNextResultWrite && query.includes("SET result_ref = ?")) {
      this.failNextResultWrite = false;

      return new FailingStatement(statement);
    }

    return statement;
  }
}

function insertMember(database: DatabaseSync, id: string): void {
  database
    .prepare(
      "INSERT INTO members (id, display_name, joined_at) VALUES (?, ?, ?)",
    )
    .run(id, id, "2026-09-14T00:00:00Z");
}

test("numbered migrations create the complete D1 schema and approved raid tables", () => {
  const { database } = openMigratedDatabase();

  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));

  assert.deepEqual(tables, [
    "absences",
    "addon_awards",
    "addon_calendar_commands",
    "addon_character_crafts",
    "addon_devices",
    "addon_diagnostic_samples",
    "addon_diagnostics",
    "addon_events",
    "addon_install_requests",
    "addon_installs",
    "addon_learned_recipes",
    "addon_link_codes",
    "addon_link_rates",
    "addon_link_requests",
    "addon_raid_settlements",
    "addon_recipe_reagents",
    "addon_reports",
    "addon_seen_characters",
    "addon_strategy_edit_claims",
    "addon_strategy_edits",
    "addon_update_keys",
    "agent_admin_calls",
    "agent_channel_reads",
    "agent_eval_cases",
    "agent_eval_runs",
    "agent_hints",
    "agent_prompts",
    "agent_run_marks",
    "agent_run_reads",
    "agent_run_usage",
    "agent_run_words",
    "ah_sync_state",
    "ai_daily_usage",
    "ai_fallback_hours",
    "ai_glm_calls",
    "ai_reservations",
    "application_drafts",
    "application_human_reviews",
    "application_oauth_states",
    "application_questions",
    "application_receipts",
    "applications",
    "assignments",
    "attendance",
    "audit_outbox",
    "away_log_intents",
    "bis_items",
    "bis_lists",
    "boss_strategies",
    "bot_effects",
    "bot_log_events",
    "bot_loop_requests",
    "bot_messages",
    "bot_requests",
    "bot_run_posts",
    "bot_runs",
    "bounty_campaigns",
    "bounty_invites",
    "bounty_needs",
    "bounty_profiles",
    "bounty_run_members",
    "bounty_runs",
    "channel_posts",
    "character_gear",
    "character_spec_calls",
    "character_talents",
    "characters",
    "discord_admin_effects",
    "discord_admin_lock",
    "discord_admin_requests",
    "discord_admin_steps",
    "discord_admin_undo_effects",
    "dm_channels",
    "dm_notices",
    "event_activity_attempts",
    "event_activity_rates",
    "event_activity_sessions",
    "event_calendar_connections",
    "event_calendar_states",
    "event_calendar_sync",
    "event_index",
    "event_oauth_states",
    "event_repeat_creates",
    "event_roster_launches",
    "event_series",
    "event_sessions",
    "event_signup_presets",
    "forever_news_days",
    "forever_news_posts",
    "funnel_records",
    "gear_deliveries",
    "gif_provider_calls",
    "guild_members_seen",
    "guild_quotes",
    "guild_roster_events",
    "guild_roster_flags",
    "guild_roster_scan",
    "guild_work_order_actions",
    "guild_work_orders",
    "jobs",
    "kb_docs",
    "knowledge_fts",
    "knowledge_fts_config",
    "knowledge_fts_data",
    "knowledge_fts_docsize",
    "knowledge_fts_idx",
    "knowledge_sections",
    "legacy_raid_signup_receipts",
    "live_pull_nights",
    "live_pulls",
    "live_watch",
    "loot",
    "loot_board_revision",
    "loot_incidents",
    "member_command_actions",
    "member_discord_role_overrides",
    "member_goal_checks",
    "member_goal_mutes",
    "member_goals",
    "member_live_groups",
    "member_live_nights",
    "member_live_pulls",
    "member_memory",
    "member_nickname_sets",
    "member_reconciliation",
    "member_reminders",
    "member_role_sync",
    "member_spec_reminders",
    "members",
    "meme_post_ledger",
    "notes",
    "officer_dm_drafts",
    "past_requests_fts",
    "past_requests_fts_config",
    "past_requests_fts_content",
    "past_requests_fts_data",
    "past_requests_fts_docsize",
    "past_requests_fts_idx",
    "patchbot_items",
    "patchbot_sources",
    "patchbot_state",
    "planner_rounds",
    "planner_tool_traces",
    "post_once_attempts",
    "post_once_receipts",
    "prep_ai_drafts",
    "prep_boss_threads",
    "prep_briefs",
    "preparation_actions",
    "preparation_assignment_actions",
    "preparation_assignment_refreshes",
    "profession_forum",
    "profession_forum_pages",
    "profession_plan_entries",
    "profession_plans",
    "profession_tool_calls",
    "qm_accounts",
    "qm_assignments",
    "qm_chain_activation",
    "qm_chain_character_history",
    "qm_chain_copies",
    "qm_chain_copy_states",
    "qm_chain_event_conflicts",
    "qm_chain_events",
    "qm_chain_fact_states",
    "qm_chain_incidents",
    "qm_chain_installs",
    "qm_chain_member_history",
    "qm_chain_member_notices",
    "qm_chain_packages",
    "qm_chain_raid_revision",
    "qm_chain_report_states",
    "qm_chain_reports",
    "qm_chain_versions",
    "qm_chain_write_guard",
    "qm_chains",
    "qm_claims",
    "qm_delivery_receipts",
    "qm_drops",
    "qm_item_review_calls",
    "qm_items",
    "qm_legendary_positions",
    "qm_prized_log",
    "qm_prized_revision",
    "qm_seasons",
    "raid_away_decisions",
    "raid_bench_marks",
    "raid_bosses",
    "raid_command_actions",
    "raid_loot_snapshots",
    "raid_member_responses",
    "raid_roster_proposal_members",
    "raid_roster_proposals",
    "raid_wcl_reports",
    "raid_withdrawals",
    "raids",
    "regression_samples",
    "review_command_actions",
    "review_role_deliveries",
    "reviews",
    "roster_calendar_receipts",
    "seat_targets",
    "server_snapshots",
    "settings",
    "signup_nudges",
    "signups",
    "survey_answers",
    "survey_campaigns",
    "survey_forum_pages",
    "survey_forum_threads",
    "survey_recipients",
    "survey_responses",
    "trial_review_scores",
    "trial_reviews",
    "wcl_budget", "wcl_query_calls",
    "wcl_report_cache",
    "wcl_search_pages",
    "wcl_token",
    "web_search_requests",
    "wishlists",
  ]);

  const seatTargets = database
    .prepare(
      "SELECT role, raid_seats, reserve_seats FROM seat_targets ORDER BY role",
    )
    .all();

  assert.deepEqual(seatTargets.map((row) => ({ ...row })), [
    { role: "healer", raid_seats: 5, reserve_seats: 2 },
    { role: "melee", raid_seats: 8, reserve_seats: 2 },
    { role: "ranged", raid_seats: 5, reserve_seats: 1 },
    { role: "tank", raid_seats: 2, reserve_seats: 1 },
  ]);

  database.close();
});

test("composite ownership foreign keys reject another member's character", () => {
  const { database } = openMigratedDatabase();
  insertMember(database, "member-1");
  insertMember(database, "member-2");
  database
    .prepare(
      "INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(7, "member-1", "Kaelthar", "Stoneward", "warrior", "protection", "tank");
  database
    .prepare(
      "INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (?, ?, ?, ?, ?)",
    )
    .run(3, "2026-09-15T01:30:00Z", "2026-09-15T03:30:00Z", "Molten Core", 20);

  assert.throws(
    () =>
      database
        .prepare(
          "INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(3, "member-2", 7, "in", "2026-09-14T00:00:00Z"),
    /FOREIGN KEY/,
  );
  assert.throws(
    () =>
      database
        .prepare(
          "INSERT INTO attendance (raid_id, member_id, character_id, status, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(3, "member-2", 7, "present", "member-2", "2026-09-15T03:30:00Z"),
    /FOREIGN KEY/,
  );
  assert.throws(
    () =>
      database
        .prepare(
          "INSERT INTO wishlists (character_id, member_id, item_name, slot, claim, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(7, "member-2", "Bulwark", "shield", "main", "2026-09-14T00:00:00Z"),
    /FOREIGN KEY/,
  );

  database.close();
});

test("application status is actor-first and returns the latest owned application", async () => {
  const { database, d1 } = openMigratedDatabase();
  database
    .prepare(
      "INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      1,
      actor.member_id,
      "Older",
      "{}",
      "followup",
      "fallback",
      "posting-v1",
      "declined",
      "2026-09-10T00:00:00Z",
    );
  database
    .prepare(
      "INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      2,
      actor.member_id,
      "Newer",
      "{}",
      "followup",
      "generated",
      "posting-v1",
      "open",
      "2026-09-12T00:00:00Z",
      "thread-2",
    );
  database
    .prepare(
      "INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      3,
      "member-2",
      "Other",
      "{}",
      "followup",
      "fallback",
      "posting-v1",
      "open",
      "2026-09-13T00:00:00Z",
    );

  const status = await run(d1, getOwnApplicationStatus(actor));
  assert.deepEqual(status, {
    id: 2,
    status: "open",
    created_at: "2026-09-12T00:00:00Z",
    decided_at: null,
    thread_id: "thread-2",
  });

  database.close();
});

test("job ledger fences live posts and rejects writes from a stale attempt", async () => {
  const { database, d1 } = openMigratedDatabase();
  const dataDb: D1Database = new FailingPostingResultDatabase(d1);

  const first = await run(dataDb, Effect.flatMap(JobsStore, store => store.create(actor, {
    id: "job-1",
    job_key: "apply_created:42",
    kind: "apply_created",
    payload: '{"application_id":42}',
    now: "2026-09-14T01:00:00Z",
  })));

  assert.equal(first.created, true);
  assert.equal(first.job.state, "created");

  const duplicate = await run(dataDb, Effect.flatMap(JobsStore, store => store.create(actor, {
    id: "job-2",
    job_key: "apply_created:42",
    kind: "apply_created",
    payload: '{"application_id":42,"retry":true}',
    now: "2026-09-14T01:01:00Z",
  })));

  assert.equal(duplicate.created, false);
  assert.equal(duplicate.job.id, "job-1");
  assert.equal(duplicate.job.payload, '{"application_id":42}');

  const enqueued = await run(dataDb, Effect.flatMap(JobsStore, store => store.markEnqueued(actor, {
    id: "job-1",
    now: "2026-09-14T01:02:00Z",
  })));

  assert.equal(enqueued?.state, "enqueued");

  const claimed = await run(dataDb, Effect.flatMap(JobsStore, store => store.claim(actor, {
    id: "job-1",
    now: "2026-09-14T01:03:00Z",
  })));

  assert.equal(claimed?.state, "running");
  assert.equal(claimed?.attempts, 1);
  assert.equal(
    await run(dataDb, Effect.flatMap(JobsStore, store => store.claim(actor, {
      id: "job-1",
      now: "2026-09-14T01:04:00Z",
    }))),
    null,
  );

  const posting = await run(dataDb, Effect.flatMap(JobsStore, store => store.startPosting(actor, {
    id: "job-1",
    attempt: 1,
    now: "2026-09-14T01:05:00Z",
  })));

  assert.equal(posting?.state, "posting");
  assert.equal(posting?.result_ref, null);
  assert.equal(
    await run(dataDb, Effect.flatMap(JobsStore, store => store.claim(actor, {
      id: "job-1",
      now: "2026-09-14T01:10:00Z",
    }))),
    null,
  );

  const resultRef = "channel-1:message-1";
  await assert.rejects(
    run(dataDb, Effect.flatMap(JobsStore, store => store.setPostingResult(actor, {
      id: "job-1",
      attempt: 1,
      result_ref: resultRef,
      now: "2026-09-14T01:06:00Z",
    }))),
    /simulated result_ref write failure/,
  );

  const recovered = await run(dataDb, Effect.flatMap(JobsStore, store => store.claim(actor, {
    id: "job-1",
    now: "2026-09-14T01:21:00Z",
  })));

  assert.equal(recovered?.state, "running");
  assert.equal(recovered?.attempts, 2);
  assert.equal(
    await run(dataDb, Effect.flatMap(JobsStore, store => store.setPostingResult(actor, {
      id: "job-1",
      attempt: 1,
      result_ref: resultRef,
      now: "2026-09-14T01:21:30Z",
    }))),
    null,
  );
  assert.equal(
    await run(dataDb, Effect.flatMap(JobsStore, store => store.complete(actor, {
      id: "job-1",
      attempt: 1,
      now: "2026-09-14T01:21:30Z",
    }))),
    null,
  );

  const recoveryPosting = await run(dataDb, Effect.flatMap(JobsStore, store => store.startPosting(actor, {
    id: "job-1",
    attempt: 2,
    now: "2026-09-14T01:22:00Z",
  })));

  assert.equal(recoveryPosting?.state, "posting");

  const posted = await run(dataDb, Effect.flatMap(JobsStore, store => store.setPostingResult(actor, {
    id: "job-1",
    attempt: 2,
    result_ref: resultRef,
    now: "2026-09-14T01:22:01Z",
  })));

  assert.equal(posted?.state, "posting");
  assert.equal(posted?.result_ref, "channel-1:message-1");

  const done = await run(dataDb, Effect.flatMap(JobsStore, store => store.complete(actor, {
    id: "job-1",
    attempt: 2,
    now: "2026-09-14T01:22:02Z",
  })));

  assert.equal(done?.state, "done");
  assert.equal(done?.result_ref, "channel-1:message-1");
  assert.equal(
    await run(dataDb, Effect.flatMap(JobsStore, store => store.claim(actor, {
      id: "job-1",
      now: "2026-09-14T01:23:00Z",
    }))),
    null,
  );

  database.close();
});

test("daily AI budgets cap concurrent reservations and reset by UTC day", async () => {
  const { database, d1 } = openMigratedDatabase();

  const reservations = await Promise.all(
    Array.from({ length: 5 }, () =>
      run(d1, Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(actor, {
        kind: "summarize",
        now: "2026-09-14T23:59:00Z",
        limit: 3,
      }))),
    ),
  );

  assert.equal(reservations.filter(Boolean).length, 3);

  const budget = database
    .prepare("SELECT kind, attempts FROM jobs WHERE id = ?")
    .get("ai-budget:2026-09-14:summarize");

  assert.equal(budget?.kind, "ai_budget");
  assert.equal(budget?.attempts, 3);
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(actor, {
      kind: "summarize",
      now: "2026-09-15T00:00:00Z",
      limit: 3,
    }))),
    true,
  );
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(actor, {
      kind: "followup",
      now: "2026-09-14T23:59:00Z",
      limit: 3,
    }))),
    true,
  );

  database.close();
});

test("a failed job with a fixed key can be reopened once its backoff has passed", async () => {
  const { database, d1 } = openMigratedDatabase();

  const created = await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, {
    id: "job-fixed",
    job_key: "application:7:cleanup:declined",
    kind: "application_cleanup",
    payload: '{"application_id":7}',
    now: "2026-09-14T01:00:00Z",
  })));

  const claimed = await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: created.job.id, now: "2026-09-14T01:01:00Z" })));

  assert.ok(claimed);
  assert.ok(await run(d1, Effect.flatMap(JobsStore, store => store.fail(actor, {
    id: claimed.id,
    attempt: claimed.attempts,
    error: "gave up",
    now: "2026-09-14T01:02:00Z",
  }))));

  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reopen(actor, { id: claimed.id, now: "2026-09-14T01:30:00Z", notBefore: "2026-09-14T00:30:00Z" }))),
    null,
  );

  const reopened = await run(d1, Effect.flatMap(JobsStore, store => store.reopen(actor, {
    id: claimed.id,
    now: "2026-09-14T02:30:00Z",
    notBefore: "2026-09-14T01:30:00Z",
  })));

  assert.equal(reopened?.state, "created");
  assert.equal(reopened?.attempts, 0);
  assert.equal(reopened?.error, null);

  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reopen(actor, { id: claimed.id, now: "2026-09-14T03:00:00Z", notBefore: "2026-09-14T02:00:00Z" }))),
    null,
  );

  database.close();
});

test("migration 112 keeps the action records of migration 111 as successes and lets a refusal name an order that is not there", () => {
  const database = new DatabaseSync(":memory:");

  database.exec("PRAGMA foreign_keys = ON");

  const target = "112_guild_work_order_first_outcome.sql";
  migrateBefore(database, target);
  database.exec("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('600000000000000001', 'A', 'raider', '[]', '2026-01-01T00:00:00Z')");
  database.exec(`INSERT INTO guild_work_orders (id, request_key, requester_id, profession, recipe_key, recipe_name, quantity, materials, state, created_at, updated_at, expires_at)
    VALUES ('wo_${"a".repeat(32)}', 'addon:1:key', '600000000000000001', 'tailoring', '1', 'Bag', 1, 'have', 'open', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-08T00:00:00Z')`);
  database.exec(`INSERT INTO guild_work_order_actions (member_id, command_id, action, order_id, token, created_at)
    VALUES ('600000000000000001', 'cmd-old-0001', 'claim', 'wo_${"a".repeat(32)}', 't', '2026-01-01T00:00:00Z')`);

  migrate(database, [target]);

  assert.deepEqual(
    database.prepare("SELECT command_id, outcome, reason, response FROM guild_work_order_actions").all().map(row => ({ ...row })),
    [{ command_id: "cmd-old-0001", outcome: "ok", reason: null, response: null }],
  );
  database.exec(`INSERT INTO guild_work_order_actions (member_id, command_id, action, order_id, outcome, reason, token, created_at)
    VALUES ('600000000000000001', 'cmd-new-0001', 'cancel', 'wo_${"0".repeat(32)}', 'refused', 'unknown_order', 't', '2026-01-01T00:00:00Z')`);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM guild_work_order_actions").get()?.n, 2);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_guild_work_order_actions_created'").get()?.n, 1);
  database.close();
});

test("migration 126 keeps a planned raid group of 1 to 8 on a signup, and setSignupGroups sets or clears it", async () => {
  const { database, d1 } = openMigratedDatabase();

  insertMember(database, "member-1");
  insertMember(database, "member-2");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (3, '2026-09-15T01:30:00Z', '2026-09-15T03:30:00Z', 'Molten Core', 20)").run();

  for (const id of ["member-1", "member-2"]) {
    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (3, ?, NULL, 'in', '2026-09-14T00:00:00Z')").run(id);
  }

  const groups = () => database.prepare("SELECT member_id, raid_group FROM signups ORDER BY member_id").all().map(row => [row.member_id, row.raid_group]);

  assert.deepEqual(groups(), [["member-1", null], ["member-2", null]], "a signup has no group until one is saved");
  assert.throws(() => database.prepare("UPDATE signups SET raid_group = 0").run(), /CHECK/);
  assert.throws(() => database.prepare("UPDATE signups SET raid_group = 9").run(), /CHECK/);
  assert.throws(() => database.prepare("UPDATE signups SET raid_group = 1.5").run(), /CHECK/, "a fraction is not a group");
  assert.throws(() => database.prepare("UPDATE signups SET raid_group = 2.5").run(), /CHECK/);

  assert.deepEqual(await run(d1, setSignupGroups(3, [{ memberId: "member-1", group: 1 }, { memberId: "member-2", group: 8 }])), { outcome: "saved", updated: 2 });
  assert.deepEqual(groups(), [["member-1", 1], ["member-2", 8]]);
  assert.deepEqual(await run(d1, setSignupGroups(3, [{ memberId: "member-1", group: 1 }])), { outcome: "unchanged", updated: 0 }, "the same group changes nothing");
  assert.deepEqual(await run(d1, setSignupGroups(3, [{ memberId: "member-2", group: null }, { memberId: "nobody", group: 2 }])), { outcome: "stale" }, "an ineligible target rejects the whole update");
  assert.deepEqual(groups(), [["member-1", 1], ["member-2", 8]]);
  assert.deepEqual(await run(d1, setSignupGroups(3, [{ memberId: "member-2", group: null }])), { outcome: "saved", updated: 1 });
  assert.deepEqual(groups(), [["member-1", 1], ["member-2", null]]);
  await assert.rejects(run(d1, setSignupGroups(3, [{ memberId: "member-1", group: 2 }, { memberId: "member-2", group: 9 }])), RangeError);
  await assert.rejects(run(d1, setSignupGroups(3, [{ memberId: "member-2", group: 1.5 }])), RangeError);
  await assert.rejects(run(d1, setSignupGroups(3, [{ memberId: "member-1", group: 1 }, { memberId: "member-1", group: 2 }])), RangeError);
  assert.deepEqual(groups(), [["member-1", 1], ["member-2", null]], "a bad group changes nothing");
  assert.deepEqual(await run(d1, setSignupGroups(4, [{ memberId: "member-1", group: 5 }])), { outcome: "stale" }, "another raid is not touched");

  const noBatch: D1Database = {
    prepare: query => d1.prepare(query),
    batch: () => Promise.reject(new Error("batch must not run for an empty list")),
  };

  assert.deepEqual(await run(noBatch, setSignupGroups(3, [])), { outcome: "unchanged", updated: 0 }, "an empty list returns unchanged without a batch");

  database.close();
});

test("migration 145 preserves a prior survey opt-out and enables untouched preferences", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "145_survey_campaigns.sql";
  migrateBefore(database, target);

  for (const id of ["answered", "invited", "on", "untouched"]) {
    database.prepare("INSERT INTO members (id, display_name, joined_at, survey_optin) VALUES (?, ?, '2026-01-01', ?)").run(id, id, id === "on" ? 1 : 0);
  }

  database.exec("INSERT INTO survey_responses VALUES ('2026-09', 'answered', 3, 4, 5, NULL, '2026-09-21')");
  database.exec("INSERT INTO jobs (id, job_key, kind, state, payload, created_at, updated_at) VALUES ('survey:2026-10:invited', 'invite', 'raid_command_post', 'done', '{}', '2026-10-20', '2026-10-20')");
  migrate(database, [target]);
  assert.deepEqual(database.prepare("SELECT id FROM members WHERE survey_optout = 1 ORDER BY id").all().map(row => row["id"]), ["answered", "invited"]);
});

test("migration 153 keeps old boss strategies unbound, and ties a draft only to a real raid and roster proposal", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());
  database.exec("PRAGMA foreign_keys = ON");

  const target = "153_boss_strategy_roster.sql";
  migrateBefore(database, target);
  database.exec("INSERT INTO members (id, display_name, joined_at) VALUES ('lead', 'lead', '2026-01-01')");
  database.exec("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (1, '2026-12-09T01:30:00Z', '2026-12-09T03:30:00Z', 'Karazhan', 10)");
  database.exec("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('p1', 1, 'lead', 'draft', '2026-12-20T00:00:00Z', '2026-12-08T00:00:00Z')");
  const insert = "INSERT INTO boss_strategies (night, boss, boss_key, status, content, thread_id, drafted_by, created_at";

  database.exec(`${insert}) VALUES ('wednesday', 'Kael', 'kael', 'draft', '{}', 't', 'lead', '2026-12-08')`);
  migrate(database, [target]);

  assert.deepEqual(database.prepare("SELECT raid_id, roster_proposal_id FROM boss_strategies").all().map(row => ({ ...row })), [{ raid_id: null, roster_proposal_id: null }]);
  database.exec(`${insert}, raid_id, roster_proposal_id) VALUES ('wednesday', 'Kael', 'kael', 'draft', '{}', 't', 'lead', '2026-12-08', 1, 'p1')`);
  assert.throws(() => database.exec(`${insert}, raid_id) VALUES ('wednesday', 'Kael', 'kael', 'draft', '{}', 't', 'lead', '2026-12-08', 99)`), /FOREIGN KEY/u);
  assert.throws(() => database.exec(`${insert}, raid_id, roster_proposal_id) VALUES ('wednesday', 'Kael', 'kael', 'draft', '{}', 't', 'lead', '2026-12-08', 1, 'nope')`), /FOREIGN KEY/u);
  database.exec(`${insert}) VALUES ('wednesday', 'Old Worker', 'old worker', 'draft', '{}', 't', 'lead', '2026-12-08')`);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM boss_strategies WHERE raid_id IS NULL").get()?.["n"], 2, "a write of an old Worker leaves the columns empty");
});

test("reserveDispatch claims one caller atomically and releaseDispatch fences by attempt and timestamp", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, {
    id: "job-dispatch",
    job_key: "application:1:join-grant",
    kind: "application_join_grant",
    payload: '{"application_id":1}',
    now: "2026-09-18T00:00:00Z",
  })));

  await assert.rejects(
    run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:00:00Z", stale_after_ms: 0 }))),
    /stale_after_ms must be a positive number/u,
  );

  const winners = (await Promise.all([
    run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:01:00Z" }))),
    run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:01:00Z" }))),
    run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:01:00Z" }))),
  ])).filter(row => row !== null);

  assert.equal(winners.length, 1);
  assert.equal(winners[0]?.state, "enqueued");
  assert.equal(winners[0]?.updated_at, "2026-09-18T00:01:00Z");

  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.releaseDispatch(actor, {
      id: "job-dispatch",
      attempt: 0,
      reserved_at: "2026-09-18T00:00:59Z",
      updated_at: "2026-09-18T00:00:00Z",
    }))),
    null,
    "mismatched reserved_at does not release",
  );
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.releaseDispatch(actor, {
      id: "job-dispatch",
      attempt: 1,
      reserved_at: "2026-09-18T00:01:00Z",
      updated_at: "2026-09-18T00:00:00Z",
    }))),
    null,
    "mismatched attempt does not release",
  );

  const released = await run(d1, Effect.flatMap(JobsStore, store => store.releaseDispatch(actor, {
    id: "job-dispatch",
    attempt: 0,
    reserved_at: "2026-09-18T00:01:00Z",
    updated_at: "2026-09-18T00:00:00Z",
  })));

  assert.equal(released?.state, "created");
  assert.equal(released?.updated_at, "2026-09-18T00:00:00Z");

  const reReserved = await run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:02:00Z" })));
  assert.equal(reReserved?.state, "enqueued");

  const staleTaken = await run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:17:00Z" })));
  assert.equal(staleTaken?.updated_at, "2026-09-18T00:17:00Z");
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.releaseDispatch(actor, {
      id: "job-dispatch",
      attempt: 0,
      reserved_at: "2026-09-18T00:02:00Z",
      updated_at: "2026-09-18T00:00:00Z",
    }))),
    null,
    "earlier reservation cannot release a newer reservation",
  );

  const claimed = await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: "job-dispatch", now: "2026-09-18T00:17:01Z" })));
  assert.equal(claimed?.state, "running");
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T00:25:00Z" }))),
    null,
    "fresh running job is not re-reserved",
  );
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.releaseDispatch(actor, {
      id: "job-dispatch",
      attempt: 0,
      reserved_at: "2026-09-18T00:17:00Z",
      updated_at: "2026-09-18T00:00:00Z",
    }))),
    null,
    "claimed running job is not released",
  );

  const done = await run(d1, Effect.flatMap(JobsStore, store => store.complete(actor, { id: "job-dispatch", attempt: 1, now: "2026-09-18T00:17:02Z" })));
  assert.equal(done?.state, "done");
  assert.equal(
    await run(d1, Effect.flatMap(JobsStore, store => store.reserveDispatch(actor, { id: "job-dispatch", now: "2026-09-18T01:00:00Z" }))),
    null,
    "done job is never reserved",
  );
});

test("onClaim reports only acquired claims on that handle and preserves batch", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const observed: string[] = [];
  const onClaim = (job: { readonly id: string; readonly attempts: number }) => { observed.push(`${job.id}:${job.attempts}`); };

  const now = "2026-09-18T00:00:00Z";

  await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, { id: "job-1", job_key: "job-1", kind: "raid_reminder", payload: "{}", now })));
  await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, { id: "job-2", job_key: "job-2", kind: "raid_reminder", payload: "{}", now })));

  assert.equal((await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: "job-1", now }))))?.attempts, 1);
  assert.deepEqual(observed, []);

  assert.equal(await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: "job-1", now }, onClaim))), null);
  assert.deepEqual(observed, []);

  assert.equal((await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: "job-2", now }, onClaim))))?.attempts, 1);
  assert.deepEqual(observed, ["job-2:1"]);

  const failingEvents: string[] = [];

  const failingBase: D1Database = {
    prepare(query: string): D1PreparedStatement {
      const statement = d1.prepare(query);

      if (/^\s*UPDATE\s+jobs\b/iu.test(query)) return new FailingStatement(statement);

      return statement;
    },
  };

  await assert.rejects(
    run(failingBase, Effect.flatMap(JobsStore, store => store.claim(actor, { id: "job-2", now: "2026-09-18T01:00:00Z" }, (job) => { failingEvents.push(job.id); }))),
    /simulated result_ref write failure/u,
  );
  assert.deepEqual(failingEvents, []);
});

test("listExpiredAtLimit applies minAttempts, lease buckets, exclusions, and validation", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const now = "2026-09-18T01:00:00.000Z";
  const nowMs = Date.parse(now);
  const ago = (ms: number) => new Date(nowMs - ms).toISOString();

  await assert.rejects(run(d1, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(actor, { now, minAttempts: 0, defaultStaleAfterMs: 60_000 }))), /minAttempts/u);
  await assert.rejects(run(d1, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(actor, { now, minAttempts: 6, defaultStaleAfterMs: 0 }))), /defaultStaleAfterMs/u);
  await assert.rejects(
    run(d1, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(actor, { now, minAttempts: 6, defaultStaleAfterMs: 60_000, leaseBuckets: [{ kinds: ["a"], stale_after_ms: -1 }] }))),
    /stale_after_ms/u,
  );

  const insert = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, ?, '{}', ?, ?, ?, ?)
  `);

  insert.run("short-exp", "short-exp", "discord_admin_apply", "running", 6, ago(300_000), ago(120_000));
  insert.run("short-live", "short-live", "discord_admin_apply", "running", 6, ago(300_000), ago(119_000));
  insert.run("zero-bucket", "zero-bucket", "bot_request_run", "running", 6, ago(10_000), ago(1_000));
  insert.run("default-exp", "default-exp", "raid_reminder", "posting", 6, ago(950_000), ago(900_000));
  insert.run("default-live", "default-live", "raid_reminder", "running", 6, ago(950_000), ago(899_000));
  insert.run("below-limit", "below-limit", "raid_reminder", "running", 5, ago(950_000), ago(950_000));
  insert.run("excluded", "excluded", "preparation_post", "posting", 6, ago(950_000), ago(950_000));
  insert.run("done-job", "done-job", "raid_reminder", "done", 6, ago(950_000), ago(950_000));

  const found = await run(d1, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(actor, {
    now,
    minAttempts: 6,
    defaultStaleAfterMs: 900_000,
    leaseBuckets: [
      { kinds: ["discord_admin_apply"], stale_after_ms: 120_000 },
      { kinds: ["bot_request_run"], stale_after_ms: 0 },
    ],
    excludeKinds: ["preparation_post"],
  })));

  assert.deepEqual(found.map((job) => job.id), ["default-exp", "short-exp", "zero-bucket"]);
});

test("migration 178 keeps old reminders and accepts writes from the previous Worker", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "178_reminder_zone_source.sql";
  migrateBefore(database, target);

  const insert = `INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at)
    VALUES (?, 'member', 'request', ?, 'channel', 'request', 'raid', '2026-11-09T19:00:00Z', 'Europe/Berlin', '2026-11-09T18:00:00Z')`;

  database.prepare(insert).run("before", "a");
  const before = database.prepare("SELECT * FROM member_reminders").get();

  migrate(database, [target]);
  database.prepare(insert).run("after", "b");
  assert.deepEqual({ ...database.prepare("SELECT * FROM member_reminders WHERE id = 'before'").get() }, { ...before, zone_source: null });
  assert.equal(database.prepare("SELECT zone_source FROM member_reminders WHERE id = 'after'").get()?.zone_source, null);
  assert.throws(() => database.exec("UPDATE member_reminders SET zone_source = 'unknown'"), /CHECK constraint failed/u);
});

test("migration 179 keeps old cancellations and accepts cancels from the previous Worker", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "179_reminder_cancel_call.sql";
  migrateBefore(database, target);

  const insert = `INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at)
    VALUES (?, 'member', 'request', ?, 'channel', 'request', 'raid', '2026-11-09T19:00:00Z', 'Europe/Berlin', '2026-11-09T18:00:00Z')`;

  const olderCancel = "UPDATE member_reminders SET status = 'cancelled', finished_at = '2026-11-09T18:05:00Z' WHERE id = ? AND member_id = 'member' AND status = 'open'";

  database.prepare(insert).run("before", "a");
  database.prepare(olderCancel).run("before");
  const before = database.prepare("SELECT * FROM member_reminders").get();

  migrate(database, [target]);
  database.prepare(insert).run("after", "b");
  assert.equal(database.prepare(olderCancel).run("after").changes, 1);
  assert.deepEqual({ ...database.prepare("SELECT * FROM member_reminders WHERE id = 'before'").get() }, { ...before, cancel_request_id: null, cancel_call_id: null });
  assert.deepEqual({ ...database.prepare("SELECT status, cancel_request_id, cancel_call_id FROM member_reminders WHERE id = 'after'").get() }, { status: "cancelled", cancel_request_id: null, cancel_call_id: null });
});

test("migration 180 keeps old trial reviews and role deliveries and accepts writes from the previous Worker", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "180_trial_review_delivery.sql";
  migrateBefore(database, target);

  const at = "2026-11-10T18:00:00Z";
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('recruiter', 'Recruiter', 'officer', '["recruitment"]', '${at}'),
      ('trial-old', 'Trial Old', 'raider', '[]', '${at}'),
      ('trial-old-thread', 'Trial Old Thread', 'raider', '[]', '${at}'),
      ('trial-open', 'Trial Open', 'trial', '[]', '${at}'),
      ('trial-new', 'Trial New', 'trial', '[]', '${at}');
  `);

  const insertReview = `INSERT INTO trial_reviews (id, member_id, status, decision, extension_nights, thread_id, decided_by, decided_at, created_at, updated_at)
    VALUES (?, ?, 'decided', 'raider', 0, ?, 'recruiter', '${at}', '${at}', '${at}')`;

  const insertDelivery = `INSERT INTO review_role_deliveries (trial_review_id, member_id, decision, state, attempts, updated_at)
    VALUES (?, ?, 'raider', ?, 5, '${at}')`;

  database.prepare(insertReview).run(1, "trial-old", null);
  database.prepare(insertReview).run(2, "trial-old-thread", "500000000000000001");
  database.prepare(`INSERT INTO trial_reviews (id, member_id, status, extension_nights, thread_id, created_at, updated_at)
    VALUES (3, 'trial-open', 'open', 0, '500000000000000002', '${at}', '${at}')`).run();
  database.prepare(insertDelivery).run(1, "trial-old", "failed");
  const reviewBefore = database.prepare("SELECT * FROM trial_reviews WHERE id = 1").get();
  const threadedBefore = database.prepare("SELECT * FROM trial_reviews WHERE id = 2").get();
  const deliveryBefore = database.prepare("SELECT * FROM review_role_deliveries WHERE trial_review_id = 1").get();

  migrate(database, [target]);
  database.prepare(insertReview).run(4, "trial-new", "500000000000000003");
  database.prepare(insertDelivery).run(4, "trial-new", "pending");

  const changesBefore = Number(database.prepare("SELECT total_changes() AS n").get()?.["n"]);
  database.prepare(`UPDATE trial_reviews
    SET status = 'decided', decision = 'raider', decided_by = 'recruiter', decided_at = '${at}', extension_nights = 0, updated_at = '${at}'
    WHERE id = 3 AND status = 'open'`).run();
  const changesAfter = Number(database.prepare("SELECT total_changes() AS n").get()?.["n"]);
  assert.equal(changesAfter - changesBefore, 1);

  assert.deepEqual({ ...database.prepare("SELECT * FROM trial_reviews WHERE id = 1").get() }, {
    ...reviewBefore,
    decision_notice_state: null,
    decision_notice_ref: null,
    decision_notice_attempts: 0,
    decision_notice_next_attempt_at: null,
    decision_notice_alerted_at: null,
    decision_outcome_state: "done",
  });
  assert.deepEqual({ ...database.prepare("SELECT * FROM trial_reviews WHERE id = 2").get() }, {
    ...threadedBefore,
    decision_notice_state: "done",
    decision_notice_ref: null,
    decision_notice_attempts: 0,
    decision_notice_next_attempt_at: null,
    decision_notice_alerted_at: null,
    decision_outcome_state: "done",
  });
  assert.deepEqual(
    { ...database.prepare("SELECT decision_notice_state, decision_outcome_state FROM trial_reviews WHERE id = 3").get() },
    { decision_notice_state: "pending", decision_outcome_state: "pending" },
  );
  assert.deepEqual(
    { ...database.prepare("SELECT decision_notice_state, decision_outcome_state FROM trial_reviews WHERE id = 4").get() },
    { decision_notice_state: "pending", decision_outcome_state: "pending" },
  );
  assert.deepEqual({ ...database.prepare("SELECT * FROM review_role_deliveries WHERE trial_review_id = 1").get() }, {
    ...deliveryBefore,
    next_attempt_at: null,
    stopped_at: null,
    stop_reason: null,
    alerted_at: null,
  });
  assert.throws(() => database.exec("UPDATE trial_reviews SET decision_notice_state = 'unknown'"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE trial_reviews SET decision_outcome_state = 'unknown'"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE trial_reviews SET decision_outcome_state = NULL"), /NOT NULL constraint failed/u);
  assert.throws(() => database.exec("UPDATE trial_reviews SET decision_notice_ref = ' '"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE trial_reviews SET decision_notice_alerted_at = ' '"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE review_role_deliveries SET state = 'unknown'"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE review_role_deliveries SET next_attempt_at = ' '"), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE review_role_deliveries SET stopped_at = ' ' WHERE trial_review_id = 1"), /CHECK constraint failed/u);
  assert.throws(() => database.exec(`UPDATE review_role_deliveries SET stopped_at = '${at}' WHERE trial_review_id = 4`), /CHECK constraint failed/u);
  assert.throws(() => database.exec("UPDATE review_role_deliveries SET alerted_at = ' '"), /CHECK constraint failed/u);
  database.exec(`UPDATE review_role_deliveries SET state = 'stopped', stopped_at = '${at}', stop_reason = 'operator' WHERE trial_review_id = 1`);
  assert.equal(database.prepare("SELECT state FROM review_role_deliveries WHERE trial_review_id = 1").get()?.["state"], "stopped");
});

test("migration 181 removes the changelog legacy cutoff snapshot without altering bot_changelog_run or scan progress", t => {

  const runUpgrade = (seed?: (database: DatabaseSync) => void): DatabaseSync => {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());

    const target = "181_changelog_legacy_attempts.sql";
    migrateBefore(database, target);
    seed?.(database);
    migrate(database, [target]);

    return database;
  };

  const fresh = runUpgrade();
  assert.equal(fresh.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key LIKE 'changelog:%'").get()?.n, 0);
  assert.equal(fresh.prepare("SELECT 1 FROM settings WHERE key = 'post_once_legacy_cutoff:changelog'").get(), undefined);

  const initialRun = JSON.stringify({ run: "2026-12-16T05:55:00.000Z", until: "2026-12-16T05:59:00.000Z" });

  const upgraded = runUpgrade(database => {
    database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog_run', ?, ?, 'maintenance')")
      .run(initialRun, "2026-12-16T05:55:00.000Z");
    database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('post_once_legacy_cutoff:changelog', ?, ?, 'migration-169')")
      .run("2026-12-16T05:55:00.000Z", "2026-12-16T05:56:00.000Z");
    database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog:1.0.0', '300000000000000009:700000000000000001', ?, 'maintenance')")
      .run("2026-10-26T12:00:00Z");
    database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin, updated_at) VALUES ('changelog:1.1.0', '300000000000000009', NULL, '700', '650', 'legacy', ?)")
      .run("2026-12-16T05:00:00Z");
    database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('raid-tools-guide', '*', 'legacy', ?)")
      .run("2026-12-16T05:00:00Z");
  });

  assert.equal(upgraded.prepare("SELECT 1 FROM settings WHERE key = 'post_once_legacy_cutoff:changelog'").get(), undefined);
  assert.equal(upgraded.prepare("SELECT value FROM settings WHERE key = 'bot_changelog_run'").get()?.value, initialRun);
  assert.equal(upgraded.prepare("SELECT value FROM settings WHERE key = 'bot_changelog:1.0.0'").get()?.value, "300000000000000009:700000000000000001");
  assert.equal(upgraded.prepare("SELECT 1 FROM post_once_attempts WHERE job_key = 'changelog:1.0.0'").get(), undefined);
  assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key LIKE 'changelog:%' AND channel_id = '*'").get()?.n, 0);
  assert.deepEqual(
    { ...upgraded.prepare("SELECT scan_after, scan_match_id, origin FROM post_once_attempts WHERE job_key = 'changelog:1.1.0' AND channel_id = '300000000000000009'").get() },
    { scan_after: "700", scan_match_id: "650", origin: "legacy" },
  );
  assert.deepEqual(
    { ...upgraded.prepare("SELECT channel_id, origin FROM post_once_attempts WHERE job_key = 'raid-tools-guide'").get() },
    { channel_id: "*", origin: "legacy" },
  );

  const nextRun = JSON.stringify({ run: "2026-12-16T06:00:00.000Z", until: "2026-12-16T06:04:00.000Z" });

  const claim = upgraded.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog_run', ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE json_extract(settings.value, '$.run') <> json_extract(excluded.value, '$.run')
      AND json_extract(settings.value, '$.until') <= json_extract(excluded.value, '$.run')
  `).run(nextRun, "2026-12-16T06:00:00.000Z");

  assert.equal(claim.changes, 1, "4711e306 claimRun update reports exactly one change with no trigger write inflation");
});

test("migration 182 backfills NULL operation journal states and rejects future NULL states", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "182_backfill_operation_journal_state.sql";
  migrateBefore(database, target);

  database.exec(`
    INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day)
    VALUES ('500000000000000001', '700000000000000001', 'Officer', '300000000000000001', 'test', '2026-10-20T00:00:00Z', '2026-10-20');
    INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at)
    VALUES ('500000000000000001', '700000000000000001', '300000000000000001', '{}', '2026-10-20T00:00:00Z', '2026-10-21T00:00:00Z');
  `);

  const insertLegacy = database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done) VALUES ('500000000000000001', ?, 0, '{}', ?)");
  const insertCurrent = database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES ('500000000000000001', ?, 0, '{}', ?, ?, ?, ?, ?)");

  insertLegacy.run(0, 1);
  insertLegacy.run(1, 0);
  insertCurrent.run(2, 0, "prepared", "tok-a", "500000000000000001.2.0", "2026-10-26T00:00:00Z");
  insertCurrent.run(3, 1, "applied", "tok-b", "500000000000000001.3.0", "2026-10-26T00:00:00Z");
  insertCurrent.run(4, 0, "uncertain", "tok-c", "500000000000000001.4.0", "2026-10-26T00:00:00Z");

  migrate(database, [target]);

  const rows = database.prepare("SELECT step, done, state, fence, operation_id, updated_at FROM discord_admin_effects ORDER BY step").all().map(row => ({ ...row }));

  assert.deepEqual(rows, [
    { step: 0, done: 1, state: "applied", fence: null, operation_id: null, updated_at: null },
    { step: 1, done: 0, state: "sending", fence: null, operation_id: null, updated_at: null },
    { step: 2, done: 0, state: "prepared", fence: "tok-a", operation_id: "500000000000000001.2.0", updated_at: "2026-10-26T00:00:00Z" },
    { step: 3, done: 1, state: "applied", fence: "tok-b", operation_id: "500000000000000001.3.0", updated_at: "2026-10-26T00:00:00Z" },
    { step: 4, done: 0, state: "uncertain", fence: "tok-c", operation_id: "500000000000000001.4.0", updated_at: "2026-10-26T00:00:00Z" },
  ]);

  insertCurrent.run(5, 0, "prepared", "tok-d", "500000000000000001.5.0", "2026-12-17T00:00:00Z");
  assert.throws(() => insertLegacy.run(6, 0), /NOT NULL constraint failed/u);
  assert.throws(() => insertCurrent.run(7, 0, "unknown", null, null, null), /CHECK constraint failed/u);
});

test("migration 183 backfills audit_outbox rows for finished pre-outbox admin requests", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "183_backfill_audit_outbox.sql";
  migrateBefore(database, target);

  const requester = "700000000000000001";
  const channel = "300000000000000001";
  const dmChannel = "300000000000000002";
  const targetChannel = "820000000000000001";
  const targetRole = "920000000000000001";
  const secret = "Quiet Project Phoenix";
  const doneAt = "2026-10-20T01:00:00Z";

  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(dmChannel, requester, doneAt);

  const seedRequest = (input: {
    id: string;
    channelId?: string;
    state: string;
    operation: unknown;
    completedAt?: string | null;
    logJobId?: string | null;
    undoOf?: string | null;
    result?: string | null;
  }) => {
    database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-20')")
      .run(input.id, requester, input.channelId ?? channel, doneAt);
    database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, completed_at, log_job_id, undo_of, result) VALUES (?, ?, ?, ?, ?, '2026-10-21T01:00:00Z', ?, ?, ?, ?, ?)")
      .run(input.id, requester, input.channelId ?? channel, JSON.stringify(input.operation), doneAt, input.state, input.completedAt === undefined ? doneAt : input.completedAt, input.logJobId ?? null, input.undoOf ?? null, input.result ?? null);
  };

  seedRequest({
    id: "500000000000000001",
    state: "applied",
    operation: { kind: "operations", steps: [{ operation: { kind: "channel_rename", channel: "prep", name: secret }, channels: [{ id: targetChannel, name: "prep" }], roles: [], members: [] }] },
  });
  database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES ('500000000000000001', 0, 'done')").run();

  seedRequest({
    id: "500000000000000002",
    state: "failed",
    result: `Refused for ${secret}`,
    operation: {
      kind: "operations",
      steps: [
        { operation: { kind: "channel_topic", channel: "prep", topic: secret }, channels: [{ id: targetChannel, name: "prep" }], roles: [], members: [] },
        { operation: { kind: "role_update", role: "Raider", name: secret, color: 1 }, channels: [], roles: [{ id: targetRole, name: "Raider" }], members: [] },
      ],
    },
  });
  database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES ('500000000000000002', 0, 'done')").run();

  seedRequest({
    id: "500000000000000003",
    state: "failed",
    operation: { kind: "operations", steps: [{ operation: { kind: "guild_settings", name: secret, afk_channel: null }, channels: [], roles: [], members: [] }] },
  });
  database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state) VALUES ('500000000000000003', 0, 0, '{}', 0, 'sending')").run();

  seedRequest({
    id: "500000000000000004",
    state: "applied",
    undoOf: "500000000000000001",
    operation: {
      kind: "operations",
      steps: [
        { operation: { kind: "channel_rename", channel: "prep", name: "a" }, channels: [], roles: [], members: [] },
        { operation: { kind: "channel_topic", channel: "prep", topic: "b" }, channels: [], roles: [], members: [] },
      ],
    },
  });
  database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES ('500000000000000004', 0, 'done'), ('500000000000000004', 1, 'done')").run();
  database.prepare("INSERT INTO discord_admin_undo_effects (message_id, step, action, state) VALUES ('500000000000000004', 0, 0, 'done')").run();

  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('discord-admin-log:500000000000000005', 'discord-admin-log:500000000000000005', 'discord_admin_log', '{}', 'done', ?, ?)").run(doneAt, doneAt);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at, finished_at) VALUES ('discord-admin-log:500000000000000005:post', 'discord-admin-log:500000000000000005:post', 'raid_command_post', '{}', 'done', 1, '300000000000000099:900000000000000005', ?, ?, ?)").run(doneAt, doneAt, doneAt);
  seedRequest({
    id: "500000000000000005",
    state: "applied",
    logJobId: "discord-admin-log:500000000000000005",
    operation: { kind: "operations", steps: [{ operation: { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" }, channels: [], roles: [], members: [], owner: { kind: "rank" } }] },
  });
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES ('discord-admin-log:500000000000000006', 'discord-admin-log:500000000000000006', 'discord_admin_log', '{}', 'created', ?, ?)").run(doneAt, doneAt);
  seedRequest({
    id: "500000000000000006",
    channelId: dmChannel,
    state: "applied",
    logJobId: "discord-admin-log:500000000000000006",
    operation: { kind: "operations", steps: [{ operation: { kind: "channel_delete", channel: "old" }, channels: [], roles: [], members: [] }] },
  });

  seedRequest({
    id: "500000000000000007",
    state: "applied",
    completedAt: null,
    operation: { kind: "operations", steps: [{ operation: { kind: "channel_delete", channel: "old" }, channels: [], roles: [], members: [] }] },
  });
  seedRequest({
    id: "500000000000000008",
    state: "pending",
    completedAt: null,
    operation: { kind: "operations", steps: [{ operation: { kind: "channel_delete", channel: "old" }, channels: [], roles: [], members: [] }] },
  });
  seedRequest({
    id: "500000000000000009",
    state: "applied",
    operation: { kind: "operations", steps: [{ operation: { kind: "channel_delete", channel: "old" }, channels: [], roles: [], members: [] }] },
  });
  database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES ('500000000000000009:0:change', '500000000000000009', 0, 'change', 'applied', '500000000000000009.0', 'existing', ?)").run(doneAt);

  migrate(database, [target]);

  const rows = database.prepare("SELECT id, request_id, step, kind, result, line, job_id, delivered_at FROM audit_outbox ORDER BY request_id, step").all().map(row => ({ ...row }));
  const byId = (id: string) => rows.find(row => row.id === id);

  assert.equal(rows.length, 9);
  assert.ok(rows.every(row => !String(row.line).includes(secret)), "no free-text payload reaches audit_outbox");
  assert.equal(byId("500000000000000001:0:change")?.delivered_at, null);
  assert.equal(byId("500000000000000001:0:change")?.line, `<@${requester}> | Rename channel | Applied: Discord settings saved. | Code settings_saved | Operation 500000000000000001.0 | Targets ${targetChannel} | Undo not available`);
  assert.equal(byId("500000000000000002:0:change")?.result, "applied");
  assert.equal(byId("500000000000000002:1:change")?.result, "failed");
  assert.match(String(byId("500000000000000002:1:change")?.line), /Update role \(name, color\) \| Failed: See the reply in the request thread\. Later changes did not run\. \| Code see_reply \|/u);
  assert.equal(byId("500000000000000003:0:change")?.result, "uncertain");
  assert.match(String(byId("500000000000000003:0:change")?.line), /Change server settings \(name, afk channel\) \| Uncertain: See the reply in the request thread\. The result is not known\. Check Discord\. Later changes did not run\. \| Code see_reply \|/u);
  assert.equal(byId("500000000000000004:0:undo")?.result, "applied");
  assert.match(String(byId("500000000000000004:0:undo")?.line), /Undo: Rename channel \| Undo finished: Old values restored\. \| Code undone \|/u);
  assert.equal(byId("500000000000000004:1:undo")?.result, "skipped");
  assert.match(String(byId("500000000000000004:1:undo")?.line), /Undo: Set channel topic \| Undo skipped: Undo skipped this step\. \| Code undo_skipped \|/u);
  assert.equal(byId("500000000000000005:0:change")?.delivered_at, doneAt);
  assert.equal(byId("500000000000000005:0:change")?.job_id, "discord-admin-log:500000000000000005:post");
  assert.match(String(byId("500000000000000005:0:change")?.line), /Set member rank \| Applied: Role choices saved\. Discord will match on the next role check\. \| Code role_choices_saved \|/u);
  assert.equal(byId("500000000000000006:0:change")?.delivered_at, null);
  assert.match(String(byId("500000000000000006:0:change")?.line), /Request came from a DM\./u);
  assert.equal(rows.some(row => row.request_id === "500000000000000007" || row.request_id === "500000000000000008"), false);
  assert.equal(byId("500000000000000009:0:change")?.line, "existing");
});

test("migration 183 classifies legacy admin requests strictly by legacy post receipt and parent claim state", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "183_backfill_audit_outbox.sql";
  migrateBefore(database, target);

  const requester = "700000000000000001";
  const channel = "300000000000000001";
  const doneAt = "2026-10-20T01:00:00Z";
  const postedAt = "2026-10-20T01:02:00Z";
  const operation = JSON.stringify({ kind: "operations", steps: [{ operation: { kind: "channel_delete", channel: "old" }, channels: [], roles: [], members: [] }] });

  const seed = (id: string, logJobId: string | null = `discord-admin-log:${id}`) => {
    database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-20')")
      .run(id, requester, channel, doneAt);
    database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, completed_at, log_job_id) VALUES (?, ?, ?, ?, ?, '2026-10-21T01:00:00Z', 'applied', ?, ?)")
      .run(id, requester, channel, operation, doneAt, doneAt, logJobId);
  };

  const insertJob = database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at, finished_at) VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)");

  seed("600000000000000001");
  insertJob.run("discord-admin-log:600000000000000001", "discord-admin-log:600000000000000001", "discord_admin_log", "done", 1, null, doneAt, doneAt, doneAt);
  insertJob.run("discord-admin-log:600000000000000001:post", "discord-admin-log:600000000000000001:post", "raid_command_post", "done", 1, "300000000000000099:900000000000000001", doneAt, postedAt, postedAt);

  seed("600000000000000002");
  insertJob.run("discord-admin-log:600000000000000002", "discord-admin-log:600000000000000002", "discord_admin_log", "done", 1, null, doneAt, doneAt, doneAt);
  insertJob.run("discord-admin-log:600000000000000002:post", "discord-admin-log:600000000000000002:post", "raid_command_post", "posting", 1, "300000000000000099:900000000000000002", doneAt, postedAt, null);

  seed("600000000000000003");
  insertJob.run("discord-admin-log:600000000000000003", "discord-admin-log:600000000000000003", "discord_admin_log", "running", 1, null, doneAt, doneAt, null);
  insertJob.run("discord-admin-log:600000000000000003:post", "discord-admin-log:600000000000000003:post", "raid_command_post", "created", 0, null, doneAt, doneAt, null);

  seed("600000000000000004");
  insertJob.run("discord-admin-log:600000000000000004", "discord-admin-log:600000000000000004", "discord_admin_log", "running", 1, null, doneAt, doneAt, null);

  seed("600000000000000005");
  insertJob.run("discord-admin-log:600000000000000005", "discord-admin-log:600000000000000005", "discord_admin_log", "done", 1, null, doneAt, doneAt, doneAt);
  insertJob.run("discord-admin-log:600000000000000005:post", "discord-admin-log:600000000000000005:post", "raid_command_post", "failed", 1, null, doneAt, doneAt, doneAt);

  seed("600000000000000006");
  insertJob.run("discord-admin-log:600000000000000006", "discord-admin-log:600000000000000006", "discord_admin_log", "done", 1, null, doneAt, doneAt, doneAt);
  insertJob.run("discord-admin-log:600000000000000006:post", "discord-admin-log:600000000000000006:post", "raid_command_post", "done", 1, null, doneAt, doneAt, doneAt);

  seed("600000000000000007");
  insertJob.run("discord-admin-log:600000000000000007", "discord-admin-log:600000000000000007", "discord_admin_log", "done", 1, null, doneAt, doneAt, doneAt);

  seed("600000000000000008", null);
  insertJob.run("discord-admin-log:600000000000000008", "discord-admin-log:600000000000000008", "discord_admin_log", "running", 1, null, doneAt, doneAt, null);

  seed("600000000000000009", null);
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('discord-admin-log:600000000000000009:post', '*', 'legacy', ?)").run(doneAt);

  seed("600000000000000010");

  seed("600000000000000011");
  insertJob.run("discord-admin-log:600000000000000011", "discord-admin-log:600000000000000011", "discord_admin_log", "enqueued", 0, null, doneAt, doneAt, null);

  seed("600000000000000012");
  insertJob.run("discord-admin-log:600000000000000012", "discord-admin-log:600000000000000012", "discord_admin_log", "created", 1, null, doneAt, doneAt, null);

  seed("600000000000000013");
  insertJob.run("discord-admin-log:600000000000000013", "discord-admin-log:600000000000000013", "discord_admin_log", "failed", 1, null, doneAt, doneAt, doneAt);

  migrate(database, [target]);

  const rows = database.prepare("SELECT request_id, job_id, delivered_at FROM audit_outbox ORDER BY request_id").all().map(row => ({ ...row }));
  assert.deepEqual(rows, [
    { request_id: "600000000000000001", job_id: "discord-admin-log:600000000000000001:post", delivered_at: postedAt },
    { request_id: "600000000000000002", job_id: "discord-admin-log:600000000000000002:post", delivered_at: postedAt },
    { request_id: "600000000000000011", job_id: null, delivered_at: null },
  ]);
});

test("migration 184 adds raid scope to legacy live pull jobs and clears job-id message refs", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());

  const target = "184_normalize_live_pulls_legacy_rows.sql";
  migrateBefore(database, target);

  const now = "2026-12-10T00:00:00Z";
  const insertJob = database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'created', ?, ?)");

  insertJob.run("legacy-pull", "legacy-pull", "live_pull_analysis", '{"report":"AbCdEfGh12345678","fight":2}', now, now);
  insertJob.run("legacy-night", "legacy-night", "live_pull_analysis", '{"night":7}', now, now);
  insertJob.run("member-pull", "member-pull", "live_pull_analysis", '{"report":"AbCdEfGh12345678","fight":3,"scope":"member"}', now, now);
  insertJob.run("member-night", "member-night", "live_pull_analysis", '{"night":"evt-1","scope":"member"}', now, now);
  insertJob.run("null-scope", "null-scope", "live_pull_analysis", '{"report":"AbCdEfGh12345678","fight":4,"scope":null}', now, now);
  insertJob.run("other-kind", "other-kind", "discord_admin_log", '{"report":"AbCdEfGh12345678","fight":5}', now, now);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-10T01:00:00Z', '2026-12-10T04:00:00Z', 'Hyjal Summit', 25, 'planned')").run();
  const insertPull = database.prepare("INSERT INTO live_pulls (report_code, fight, raid_id, boss, pull_number, state, message_ref, created_at, updated_at) VALUES ('AbCdEfGh12345678', ?, 1, 'Rage Winterchill', ?, 'posted', ?, ?, ?)");

  insertPull.run(1, 1, "live-pull:AbCdEfGh12345678:1", now, now);
  insertPull.run(2, 2, "123456789012345678:987654321098765432", now, now);
  insertPull.run(3, 3, "123456789012345678:987654321098765433 123456789012345678:987654321098765434", now, now);
  insertPull.run(4, 4, null, now, now);

  migrate(database, [target]);

  const payload = (id: string) => JSON.parse(String(database.prepare("SELECT payload FROM jobs WHERE id = ?").get(id)?.payload));

  assert.deepEqual(payload("legacy-pull"), { report: "AbCdEfGh12345678", fight: 2, scope: "raid" });
  assert.deepEqual(payload("legacy-night"), { night: 7, scope: "raid" });
  assert.deepEqual(payload("member-pull"), { report: "AbCdEfGh12345678", fight: 3, scope: "member" });
  assert.deepEqual(payload("member-night"), { night: "evt-1", scope: "member" });
  assert.deepEqual(payload("null-scope"), { report: "AbCdEfGh12345678", fight: 4, scope: null });
  assert.deepEqual(payload("other-kind"), { report: "AbCdEfGh12345678", fight: 5 });

  const refs = database.prepare("SELECT fight, message_ref FROM live_pulls ORDER BY fight").all().map(row => ({ ...row }));

  assert.deepEqual(refs, [
    { fight: 1, message_ref: null },
    { fight: 2, message_ref: "123456789012345678:987654321098765432" },
    { fight: 3, message_ref: "123456789012345678:987654321098765433 123456789012345678:987654321098765434" },
    { fight: 4, message_ref: null },
  ]);
});

test("migration 185 keeps existing loot items, accepts legacy updates, and enforces receipt checks", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => database.close());
  database.exec("PRAGMA foreign_keys = ON");

  const target = "185_qm_item_review_calls.sql";
  migrateBefore(database, target);

  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'Leader', 'gm', '[]', '2026-11-01T00:00:00Z');
    INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown', 4, 'ordinary');
  `);
  const before = database.prepare("SELECT * FROM qm_items WHERE item_id = 7001").get();

  migrate(database, [target]);
  assert.deepEqual({ ...database.prepare("SELECT * FROM qm_items WHERE item_id = 7001").get() }, { ...before });
  assert.equal(database.prepare("UPDATE qm_items SET status = 'prized' WHERE item_id = 7001").run().changes, 1);

  const insertReceipt = database.prepare("INSERT INTO qm_item_review_calls (member_id, kind, call_key, result_json, created_at) VALUES (?, ?, ?, ?, ?)");
  insertReceipt.run("gm", "review", "agent-1", '{"changed":1,"missing":0,"revision":1}', "2026-11-09T18:00:00Z");
  insertReceipt.run("gm", "season", "agent-1", '{"changed":1,"missing":0,"raidIds":[],"closed":false}', "2026-11-09T18:00:00Z");
  assert.throws(() => insertReceipt.run("gm", "review", "agent-1", '{"changed":1,"missing":0,"revision":2}', "2026-11-09T18:01:00Z"), /UNIQUE constraint failed/u);
  assert.throws(() => insertReceipt.run("gm", "other", "agent-2", "{}", "2026-11-09T18:00:00Z"), /CHECK constraint failed/u);
  assert.throws(() => insertReceipt.run("gm", "review", "   ", "{}", "2026-11-09T18:00:00Z"), /CHECK constraint failed/u);
  assert.throws(() => insertReceipt.run("gm", "review", "agent-3", "{bad", "2026-11-09T18:00:00Z"), /CHECK constraint failed/u);
});
