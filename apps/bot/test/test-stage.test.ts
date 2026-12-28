import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { requireTestStage } from "../test-stage.ts";

test("canonical test stages cannot alias each other or production names", () => {
  const names = ["pr-1", "req-42", "ci-main", "e2e-local-123abc"];

  for (const name of names) assert.equal(requireTestStage(name), name);
});

test("test stages refuse production, normalization aliases, and long names", () => {
  for (const name of ["", "prod", "production", "Prod", "PROD", " prod ", "pr-01", "req-0", "PR-1", "pr_1", "pr/1", "ci_main", "ci-main-", "e2e-a--b", "e2e-A", "e2e-a_", "e2e-" + "a".repeat(29)]) {
    assert.throws(() => requireTestStage(name), /Test stage refused/u);
  }
});

test("the offline CLI refuses unsafe cleanup targets without Alchemy or credentials", () => {
  for (const stage of ["prod", "PROD", "pr_1", ""]) {
    const result = spawnSync(process.execPath, ["apps/bot/scripts/check-test-stage.ts"], {
      cwd: new URL("../../../", import.meta.url),
      env: { STAGE: stage },
      encoding: "utf8",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Test stage refused/u);
  }
});
