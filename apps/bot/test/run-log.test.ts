import assert from "node:assert/strict";
import { test } from "node:test";
import { runLine } from "../src/run-log.ts";

test("a delivery log drops private extra fields and cannot replace the verified run ID", () => {
  const event = { event: "bot_run_delivery", outcome: "retry", reason: "store_failed", error: "database:locked",
    question: "private", channel: 42, run_id: "replacement", message: "posted" } as const;

  assert.deepEqual(JSON.parse(runLine("700000000000000100", event)), {
    event: "bot_run_delivery", run_id: "700000000000000100", outcome: "retry", reason: "store_failed", error: "database:locked",
  });
});

test("a run log never prints a raw failure message or an invalid run ID", () => {
  const line = runLine("private", { event: "bot_run_queue_failed", error: "private" });
  assert.deepEqual(JSON.parse(line), { event: "bot_run_queue_failed", run_id: "invalid", error: "unknown" });
});
