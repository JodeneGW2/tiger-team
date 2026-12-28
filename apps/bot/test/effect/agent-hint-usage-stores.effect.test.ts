import { TestDatabase, TestStoresLayer, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { AgentHintBatchRequired, AgentHintStore } from "../../src/stores/agent-hint-store.ts";
import { AgentUsageStore } from "../../src/stores/agent-usage-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("U52 stores", suite => {
  suite.effect("rolls back saveRouteDecision batch on last-statement trigger abort and reports missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const hints = yield* AgentHintStore;

      database.exec("CREATE TRIGGER abort_route_last BEFORE INSERT ON agent_hints WHEN NEW.kind = 'route' BEGIN SELECT RAISE(ABORT, 'abort route'); END");

      const attempt = yield* Effect.exit(hints.saveRouteDecision({
        requestId: "r1",
        model: "typesafe/jev",
        verdict: "complex",
        score: 0.9,
        action: "opus",
        now: NOW,
        hints: [
          { kind: "skill", verdict: "raid-log", score: 0.9 },
          { kind: "card", verdict: "suggest", score: 0.8 },
        ],
      }));

      expectD1Failure(attempt, "agent-hint.saveRouteDecision");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM agent_hints WHERE request_id = 'r1'").get()?.["n"], 0);
      database.exec("DROP TRIGGER abort_route_last");

      const noBatchLayer = AgentHintStore.layer({ prepare: query => d1.prepare(query) });

      const noBatch = yield* Effect.exit(Effect.flatMap(AgentHintStore, store => store.saveRouteDecision({
        requestId: "r2",
        model: "typesafe/jev",
        verdict: "complex",
        score: 0.9,
        action: "opus",
        now: NOW,
        hints: [{ kind: "card", verdict: "suggest", score: 0.8 }],
      })).pipe(Effect.provide(noBatchLayer)));

      const failure = expectD1Failure(noBatch, "agent-hint.saveRouteDecision");
      assert.ok(failure.cause instanceof AgentHintBatchRequired);
      assert.strictEqual(failure.cause.message, "D1 batch is required for route hints");
    }));

  suite.effect("maps synchronous D1 prepare failures across AgentHintStore and AgentUsageStore", () =>
    Effect.gen(function* () {
      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const hintExit = yield* Effect.exit(Effect.flatMap(AgentHintStore, store => store.readRouteHints("r1")).pipe(Effect.provide(AgentHintStore.layer(broken))));
      assert.strictEqual(expectD1Failure(hintExit, "agent-hint.readRouteHints").cause, fault);

      const usageExit = yield* Effect.exit(Effect.flatMap(AgentUsageStore, store => store.readEvalScores()).pipe(Effect.provide(AgentUsageStore.layer(broken))));
      assert.strictEqual(expectD1Failure(usageExit, "agent-usage.readEvalScores").cause, fault);
    }));
});
