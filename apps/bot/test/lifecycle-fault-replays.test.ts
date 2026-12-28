import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { AdminStore } from "../src/stores/admin-store.ts";
import { JobsStore, type Actor } from "../src/stores/jobs-store.ts";
import { PreparationStore } from "../src/stores/preparation-store.ts";
import { runLayer } from "./run-effect.ts";

const OFFICER = "400000000000000001";

const CHANNEL = "820000000000000000";

const REQUEST = "500000000000000001";

const ACTOR: Actor = { member_id: OFFICER };

const NOW = "2026-10-05T02:00:00.000Z";

const LATER = "2026-10-05T02:15:00.000Z";

const AFTER = "2026-10-05T02:30:00.000Z";

const EXPIRES = "2026-10-06T02:00:00.000Z";

const LEASE_MS = 120_000;

function seedAdminRequest() {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Officer', 'officer', 0, '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
  database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, EXPIRES);
  database.prepare("UPDATE discord_admin_lock SET token = 'tok-1', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);

  return { database, d1 };
}

function readAdminState(database: ReturnType<typeof openMigratedDatabase>["database"]): string | null {
  const row = database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);

  return row === undefined ? null : String(row["state"]);
}

function seedJob(id: string) {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_reminder', '{}', 'created', 0, ?, ?)").run(id, id, NOW, NOW);

  return { database, d1 };
}

function readJobState(database: ReturnType<typeof openMigratedDatabase>["database"], id: string): string | null {
  const row = database.prepare("SELECT state FROM jobs WHERE id = ?").get(id);

  return row === undefined ? null : String(row["state"]);
}

describe("lifecycle fault replays", () => {
  it("fault 1: settleApplied returns not_applied and keeps failed after a maintenance fail", async t => {
    const { database, d1 } = seedAdminRequest();
    t.after(() => { database.close(); });

    const failed = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleFailed({
        messageId: REQUEST,
        result: "Queue delivery limit reached; some settings may have changed.",
        now: NOW,
        entries: [],
        markFailures: true,
      })));

    assert.equal(failed, "completed");
    assert.equal(readAdminState(database), "failed");

    const applied = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleApplied({
        messageId: REQUEST,
        result: "Discord settings saved.",
        now: LATER,
        entries: [],
      })));

    assert.equal(applied, "not_applied");
    assert.equal(readAdminState(database), "failed");

    const appliedWithWriter = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleApplied({
        messageId: REQUEST,
        result: "Discord settings saved.",
        now: AFTER,
        entries: [],
        writer: { token: "tok-1" },
      })));

    assert.equal(appliedWithWriter, "not_applied");
    assert.equal(readAdminState(database), "failed");
  });

  it("fault 1: settleFailed returns not_applied and keeps applied after settleApplied", async t => {
    const { database, d1 } = seedAdminRequest();
    t.after(() => { database.close(); });

    const applied = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleApplied({
        messageId: REQUEST,
        result: "Discord settings saved.",
        now: NOW,
        entries: [],
      })));

    assert.equal(applied, "completed");
    assert.equal(readAdminState(database), "applied");

    const failed = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleFailed({
        messageId: REQUEST,
        result: "Stopped.",
        now: LATER,
        entries: [],
        markFailures: true,
      })));

    assert.equal(failed, "not_applied");
    assert.equal(readAdminState(database), "applied");

    const failedWithWriter = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, store =>
      store.settleFailed({
        messageId: REQUEST,
        result: "Stopped.",
        now: AFTER,
        entries: [],
        writer: { token: "tok-1" },
        markFailures: true,
      })));

    assert.equal(failedWithWriter, "not_applied");
    assert.equal(readAdminState(database), "applied");
  });

  it("fault 3: stale consumer from before reopen reset is refused after a second cycle reclaims attempt 1", async t => {
    const id = "job-aba-reopen";
    const { database, d1 } = seedJob(id);
    t.after(() => { database.close(); });

    const first = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: NOW, stale_after_ms: LEASE_MS })));

    assert.equal(first?.attempts, 1);

    const second = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: LATER, stale_after_ms: LEASE_MS })));

    assert.equal(second?.attempts, 2);

    const done = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.complete(ACTOR, { id, attempt: 2, now: LATER })));

    assert.equal(done?.state, "done");

    await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store => store.resetDone(id, LATER)));

    const reclaimed = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: AFTER, stale_after_ms: LEASE_MS })));

    assert.equal(reclaimed?.attempts, 1);

    const staleWrite = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.complete(ACTOR, { id, attempt: 1, now: AFTER })));

    assert.equal(staleWrite, null);
    assert.equal(readJobState(database, id), "running");

    const liveWrite = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.complete(ACTOR, { id, attempt: reclaimed === null ? 0 : reclaimed.lease, now: AFTER })));

    assert.equal(liveWrite?.state, "done");
    assert.equal(readJobState(database, id), "done");
  });

  it("fault 3 (discard): stale first worker is refused after discard and a new first claim of the same key", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const key = "preparation:post:brief:1";

    const claim = (payload: string) => runLayer(PreparationStore.layer(d1), Effect.flatMap(PreparationStore, store =>
      store.claimPost(ACTOR, { key, payload, now: NOW, leaseMs: LEASE_MS })));

    const first = await claim("{}");

    assert.equal(first.job.lease, 1);

    const discarded = await runLayer(PreparationStore.layer(d1), Effect.flatMap(PreparationStore, store =>
      store.discardPost(ACTOR, { id: first.job.id, attempt: first.job.lease })));

    assert.equal(discarded, true);

    const second = await claim('{"again":true}');

    assert.equal(second.claimed, true);
    assert.equal(second.job.lease, 1);

    const staleWrite = await runLayer(PreparationStore.layer(d1), Effect.flatMap(PreparationStore, store =>
      store.updatePostState(ACTOR, { id: first.job.id, attempt: first.job.lease, fromState: "running", toState: "posting", payload: "{}", now: LATER })));

    assert.equal(staleWrite, null);
    assert.equal(readJobState(database, second.job.id), "running");
  });

  it("fault 3 (defer): stale consumer is refused after another consumer claims and defers back to attempt 1", async t => {
    const id = "job-aba-defer";
    const { database, d1 } = seedJob(id);
    t.after(() => { database.close(); });

    const first = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: NOW, stale_after_ms: LEASE_MS })));

    assert.equal(first?.attempts, 1);

    const second = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: LATER, stale_after_ms: LEASE_MS })));

    assert.equal(second?.attempts, 2);

    await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.deferRunningWithWakeAt({ id, attempt: 2, now: LATER, wakeAt: AFTER })));

    assert.equal(readJobState(database, id), "enqueued");

    const staleFail = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.fail(ACTOR, { id, attempt: 1, now: AFTER, error: "terminal" })));

    assert.equal(staleFail, null);
    assert.equal(readJobState(database, id), "enqueued");

    const reclaimed = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: AFTER, stale_after_ms: LEASE_MS })));

    assert.equal(reclaimed?.attempts, 2);
    assert.equal(reclaimed?.lease, 3);
    assert.equal(await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.complete(ACTOR, { id, attempt: 2, now: AFTER }))), null);

    const liveComplete = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.complete(ACTOR, { id, attempt: reclaimed === null ? 0 : reclaimed.lease, now: AFTER })));

    assert.equal(liveComplete?.state, "done");
  });

  it("fault 3 (defer owner): the worker that deferred a job cannot fail it before the next claim", async t => {
    const id = "job-defer-owner";
    const { database, d1 } = seedJob(id);
    t.after(() => { database.close(); });

    const claimed = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: NOW, stale_after_ms: LEASE_MS })));

    assert.equal(claimed?.lease, 1);

    await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.deferRunningWithWakeAt({ id, attempt: 1, now: NOW, wakeAt: AFTER })));

    assert.equal(readJobState(database, id), "enqueued");

    const ownFail = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.fail(ACTOR, { id, attempt: 1, now: LATER, error: "late" })));

    assert.equal(ownFail, null);
    assert.equal(readJobState(database, id), "enqueued");

    const unclaimedFail = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.fail(ACTOR, { id, attempt: 1, now: AFTER, error: "undelivered", stale_after_ms: LEASE_MS })));

    assert.equal(unclaimedFail?.state, "failed");
  });

  it("fault 3 (reopen after expired fail): stale consumer from before reopen cannot fail reopened created job", async t => {
    const id = "job-aba-expired-reopen";
    const { database, d1 } = seedJob(id);
    t.after(() => { database.close(); });

    const first = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.claim(ACTOR, { id, now: NOW, stale_after_ms: LEASE_MS })));

    assert.equal(first?.attempts, 1);

    const expiredFail = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.fail(ACTOR, { id, attempt: first === null ? 0 : first.lease, now: LATER, error: "limit", stale_after_ms: LEASE_MS })));

    assert.equal(expiredFail?.state, "failed");

    const reopened = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.reopen(ACTOR, { id, now: AFTER, notBefore: AFTER, keepAttempts: true })));

    assert.equal(reopened?.state, "created");

    const staleFail = await runLayer(JobsStore.layer(d1), Effect.flatMap(JobsStore, store =>
      store.fail(ACTOR, { id, attempt: first === null ? 0 : first.lease, now: AFTER, error: "terminal" })));

    assert.equal(staleFail, null);
    assert.equal(readJobState(database, id), "created");
  });
});
