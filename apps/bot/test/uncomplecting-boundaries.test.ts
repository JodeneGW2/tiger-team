import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, DiscordHttpError, DiscordRateLimitError, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { runStepWithRetry, stepFailureDecision } from "../src/agent-admin.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { parseSlashDuties } from "../src/capabilities/officer-members.ts";
import { decideWorkOrder } from "../src/capabilities/work-orders.ts";
import { AdminHttpError, AdminPlanError } from "../src/discord-admin-http.ts";
import { authenticateAddonDevice, issueLinkCode, redeemLinkCode, storeAddonEvents } from "../src/domain/addon-sync.ts";
import { FencedWrite } from "../src/operation-journal.ts";
import { PreparationPayloadError, preparationJobFailure, startPrepDraft } from "../src/preparation-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-09-18T19:10:00.000Z";

test("a step retries only a transient failure and stops on a fence, a lost lease, or a rate limit", () => {
  const wrap = (cause: unknown) => new D1Failed({ operation: "step", cause });

  assert.equal(stepFailureDecision(wrap(new AdminHttpError(503))), "retry");
  assert.equal(stepFailureDecision(wrap(new TypeError("fetch failed"))), "retry");
  assert.equal(stepFailureDecision(wrap(new AdminHttpError(403))), "report");
  assert.equal(stepFailureDecision(wrap(new AdminPlanError("no", "blocked"))), "report");
  assert.equal(stepFailureDecision(wrap("text")), "report");
  assert.equal(stepFailureDecision(wrap(new FencedWrite())), "stop");
  assert.equal(stepFailureDecision(wrap(new LeaseLost())), "stop");
  assert.equal(stepFailureDecision(wrap(new AdminHttpError(429, 1_000))), "stop");
});

test("a step runs the whole attempt again for each try and reports the last failure", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const counted = (cause: Error) => {
    let attempts = 0;

    const attempt = Effect.suspend(() => {
      attempts += 1;

      return Effect.fail(new D1Failed({ operation: "step", cause }));
    });

    return { attempt, attempts: () => attempts };
  };

  const transientError = new AdminHttpError(503);
  const transient = counted(transientError);
  const exhausted = await run(d1, runStepWithRetry(transient.attempt));

  assert.ok("error" in exhausted);
  assert.ok(exhausted.error instanceof D1Failed);
  assert.equal(exhausted.error.operation, "step");
  assert.equal(exhausted.error.cause, transientError);
  assert.equal(transient.attempts(), 3);

  const refusedError = new AdminHttpError(403);
  const refused = counted(refusedError);
  const reported = await run(d1, runStepWithRetry(refused.attempt));

  assert.ok("error" in reported);
  assert.ok(reported.error instanceof D1Failed);
  assert.equal(reported.error.operation, "step");
  assert.equal(reported.error.cause, refusedError);
  assert.equal(refused.attempts(), 1);

  const fenced = counted(new FencedWrite());

  await assert.rejects(run(d1, runStepWithRetry(fenced.attempt)));
  assert.equal(fenced.attempts(), 1);
});

test("only a bad payload or a definite Discord refusal ends a preparation job", () => {
  const wrap = (cause: unknown) => new D1Failed({ operation: "preparation.job", cause });

  assert.equal(preparationJobFailure(wrap(new PreparationPayloadError(new SyntaxError("x")))).kind, "permanent");
  assert.deepEqual(preparationJobFailure(wrap(new DiscordHttpError(403, 50_007))), { kind: "permanent", reason: "Discord request failed with status 403 (code 50007)", status: 403, code: 50_007 });

  for (const cause of [new DiscordHttpError(500, null), new DiscordHttpError(408, null), new DiscordRateLimitError(1_000), new Error("D1_ERROR: internal error"), undefined]) {
    assert.equal(preparationJobFailure(wrap(cause)).kind, "temporary");
  }
});

test("a prep draft stays pending when the queue refuses it or is absent", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Lead', 'officer', '[]', ?)").run(NOW);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 'planned')").run(NOW, NOW);
  const refusing = { send: async () => { throw new Error("queue down"); } };

  assert.equal(await run(d1, startPrepDraft(refusing, { id: "one", raidId: 1, actorId: "lead", now: NOW })), false);
  assert.equal(await run(d1, startPrepDraft(undefined, { id: "two", raidId: 1, actorId: "lead", now: NOW })), false);
  assert.equal(await run(d1, startPrepDraft({ send: async () => {} }, { id: "three", raidId: 1, actorId: "lead", now: NOW })), true);
  assert.deepEqual(database.prepare("SELECT status FROM prep_ai_drafts ORDER BY id").all().map(row => row["status"]), ["pending", "pending", "pending"]);
  assert.deepEqual(database.prepare("SELECT id, state FROM jobs ORDER BY id").all().map(row => [row["id"], row["state"]]), [["prep-draft:one", "created"], ["prep-draft:three", "enqueued"], ["prep-draft:two", "created"]]);
});

async function uploadWithBatchFailures(failures: number, message: string) {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Lead', 'officer', '[]', ?)").run(NOW);
  const issued = await run(d1, issueLinkCode("lead", NOW));

  if (issued.outcome !== "ok") assert.fail("expected link code");
  const redeemed = await run(d1, redeemLinkCode(issued.code, "Synthetic PC", NOW));

  if (redeemed.outcome !== "ok") assert.fail("expected redeem token");
  const authenticated = await run(d1, authenticateAddonDevice(redeemed.token));

  if (authenticated.outcome !== "ok") assert.fail("expected device");
  let batches = 0;

  const failing: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      batches += 1;

      if (batches <= failures) throw new Error(message);
      assert.ok(d1.batch !== undefined);

      return d1.batch(statements);
    },
  };

  const events = [{ seq: 1, kind: "roster", at: Date.parse(NOW) / 1000, members: [] }];
  const upload = run(failing, storeAddonEvents(authenticated.device, "install-synthetic-0001", events, NOW));

  return { upload, batches: () => batches, close: () => database.close() };
}

test("an upload runs again after a chain raid conflict, at most two more times", async () => {
  const recovered = await uploadWithBatchFailures(2, "D1_ERROR: CHECK constraint failed: chain_raid_changed: SQLITE_CONSTRAINT");

  await recovered.upload;
  assert.equal(recovered.batches(), 3);
  recovered.close();

  const exhausted = await uploadWithBatchFailures(3, "chain_raid_changed");

  await assert.rejects(exhausted.upload, { name: "ChainRaidConflict", message: "chain_raid_changed" });
  assert.equal(exhausted.batches(), 3);
  exhausted.close();

  const unrelated = await uploadWithBatchFailures(1, "D1_ERROR: internal error");

  await assert.rejects(unrelated.upload, /internal error/u);
  assert.equal(unrelated.batches(), 1);
  unrelated.close();
});

test("each addon path declares its method, and order paths keep the narrow store program", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const env = { DB: d1, JOBS: { send: async () => {} } };
  const transport = withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport call")), createDiscordGlobalLimit());
  const prepare = (path: string, method: string) => prepareAddonRequest(new Request(`https://bot.test${path}`, { method }), env, NOW, undefined, transport);

  for (const [path, allowed, kind] of [
    ["/api/addon/state", "GET", "effect"],
    ["/api/addon/link/poll", "POST", "effect"],
    ["/api/addon/orders", "POST", "order"],
    ["/api/addon/orders/mine", "GET", "order"],
  ] as const) {
    const wrong = await prepare(path, allowed === "GET" ? "POST" : "PUT");

    assert.equal(wrong.kind, "effect");

    if (wrong.kind !== "effect") continue;
    const response = await run(d1, wrong.effect);

    assert.equal(response?.status, 405, path);
    assert.equal(response?.headers.get("Allow"), allowed, path);

    if (kind === "order") assert.equal((await prepare(path, allowed)).kind, "order", path);
  }

  const unknown = await prepare("/api/addon/nothing", "GET");

  assert.ok(unknown.kind === "effect");
  assert.equal(await run(d1, unknown.effect), null);
});

test("an omitted slash duty option preserves duties and clear empties them", () => {
  const code = (value: string) => value.trim().toLowerCase();

  assert.equal(parseSlashDuties(undefined, code), undefined);
  assert.equal(parseSlashDuties("   ", code), undefined);
  assert.deepEqual(parseSlashDuties("clear", code), []);
  assert.deepEqual(parseSlashDuties("CLEAR", code), []);
  assert.deepEqual(parseSlashDuties("loot, raid_lead", code), ["loot", "raid_lead"]);
});

test("a store refusal becomes one decision for both order callers", () => {
  assert.deepEqual(decideWorkOrder({ outcome: "refused", reason: "key_conflict" }), { kind: "refused", reason: "key_conflict" });
  assert.deepEqual(decideWorkOrder({ outcome: "refused", reason: "recipe_ambiguous" }), { kind: "ambiguous", candidates: [] });
});
