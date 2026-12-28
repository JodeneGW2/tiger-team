import { TestDatabase, TestStoresLayer, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { AdminCallStore } from "../../src/stores/admin-call-store.ts";
import { AgentRequestStore } from "../../src/stores/agent-request-store.ts";
import { AgentRunQuotaStore } from "../../src/stores/agent-run-quota-store.ts";
import { RunStore } from "../../src/stores/run-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("U54 stores", suite => {
  suite.effect("rolls back forgetRunReads and saveCachedRunRead batches on last-statement trigger abort", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const quota = yield* AgentRunQuotaStore;

      const at = Date.parse(NOW);
      database.prepare("INSERT INTO agent_run_reads (request_id, key, body, read_at) VALUES ('r1', 'channels', '[]', ?)").run(at);
      database.exec("CREATE TRIGGER abort_reads_delete BEFORE DELETE ON agent_run_reads BEGIN SELECT RAISE(ABORT, 'abort delete'); END");

      const forgetAttempt = yield* Effect.exit(quota.forgetRunReads("r1", JSON.stringify(["channels"]), JSON.stringify(["channels"]), at));
      expectD1Failure(forgetAttempt, "agent-run-quota.forgetRunReads");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM agent_run_marks WHERE request_id = 'r1'").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM agent_run_reads WHERE request_id = 'r1'").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_reads_delete");

      const old = at - 7_200_000;
      database.prepare("INSERT INTO agent_run_reads (request_id, key, body, read_at) VALUES ('old', 'roles', '[]', ?)").run(old);
      database.prepare("INSERT INTO agent_run_marks (request_id, key, marked_seq, marked_at) VALUES ('old', 'roles', 1, ?)").run(old);
      database.exec("CREATE TRIGGER abort_reads_insert BEFORE INSERT ON agent_run_reads BEGIN SELECT RAISE(ABORT, 'abort insert'); END");

      const saveAttempt = yield* Effect.exit(quota.saveCachedRunRead({
        run: "r1",
        key: "roles",
        body: "[]",
        at,
        expireBefore: at - 3_600_000,
        expectedSeq: 0,
      }));

      expectD1Failure(saveAttempt, "agent-run-quota.saveCachedRunRead");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM agent_run_reads WHERE request_id = 'old'").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM agent_run_marks WHERE request_id = 'old'").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_reads_insert");
    }));

  suite.effect("supports RunStore.setToolNow, AdminCallStore.hasCall, and maps synchronous prepare failures", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const runs = yield* RunStore;
      const adminCalls = yield* AdminCallStore;

      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES ('r1', 'runner', 'k1', 'running', 'w1', ?, ?)").run(NOW, NOW);
      yield* runs.setToolNow("r1", "w1", "Checking roster");
      assert.strictEqual(yield* runs.readToolNow("r1"), "Checking roster");
      yield* runs.setToolNow("r1", "w2", "Taken over");
      assert.strictEqual(yield* runs.readToolNow("r1"), "Checking roster");
      database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = 'r1'").run();
      yield* runs.setToolNow("r1", "w1", "After the end");
      assert.strictEqual(yield* runs.readToolNow("r1"), "Checking roster");
      database.prepare("UPDATE bot_runs SET state = 'running' WHERE run_id = 'r1'").run();

      assert.strictEqual(yield* adminCalls.hasCall("r1", "c1"), false);
      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES ('r1', '400000000000000001', 'Off', '300000000000000001', 'check', ?, '2026-12-13', 'gated', 'answer')").run(NOW);
      database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state) VALUES ('r1', '400000000000000001', '300000000000000001', 'channel_update', ?, ?, 'pending')").run(NOW, NOW);
      database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, created_at) VALUES ('r1', 'c1', 0, 1, ?)").run(NOW);
      assert.strictEqual(yield* adminCalls.hasCall("r1", "c1"), true);

      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const quotaExit = yield* Effect.exit(Effect.flatMap(AgentRunQuotaStore, store => store.listPrivateWords("r1")).pipe(Effect.provide(AgentRunQuotaStore.layer(broken))));
      assert.strictEqual(expectD1Failure(quotaExit, "agent-run-quota.listPrivateWords").cause, fault);

      const reqExit = yield* Effect.exit(Effect.flatMap(AgentRequestStore, store => store.readSavedPrompt("r1")).pipe(Effect.provide(AgentRequestStore.layer(broken))));
      assert.strictEqual(expectD1Failure(reqExit, "agent-request.readSavedPrompt").cause, fault);
    }));
});
