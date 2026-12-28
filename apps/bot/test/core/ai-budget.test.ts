import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { ModelUsageStore } from "../../src/stores/model-usage-store.ts";
import { run } from "../run-effect.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

test("one question spends one AI slot across retries and respects member limits", async () => {
  const { database, d1 } = openMigratedDatabase();
  const base = { kind: "preparation_ask", memberId: "member-a", now: "2026-09-22T10:00:00Z", guildLimit: 3, memberLimit: 2 };

  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, requestId: "question-1" }))), true);
  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, requestId: "question-1" }))), true);
  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, requestId: "question-2" }))), true);
  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, requestId: "question-3" }))), false);
  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, memberId: "member-b", requestId: "question-4" }))), true);
  assert.equal(await run(d1, Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ ...base, memberId: "member-c", requestId: "question-5" }))), false);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM ai_reservations").get()?.["count"], 3);
  database.close();
});
