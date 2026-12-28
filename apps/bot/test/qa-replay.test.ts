import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { scenarioFor } from "../scripts/qa-replay.ts";

const decodeScenario = Schema.decodeUnknownSync(scenarioFor);

const tags = {
  incident_source: "tiger-team-quartermaster",
  alert_type: "addon_diagnostics",
  addon_schema: "2",
  addon_category: "secret_value",
  addon_site: "loot_target_guid",
  addon_trigger: "LOOT_OPENED",
  addon_version: "0.14.11",
};

const contexts = { addon: { build: 71139, interface: 16001 } };

const exception = { values: [{ stacktrace: { frames: [{ filename: "ClientAdapter.lua", lineno: 34 }] } }] };

const event = { tags, contexts, exception };

test("the Sentry envelope and event API select only the two historical cases", () => {
  assert.equal(decodeScenario(event), "loot_target_guid");

  const list = Object.entries({ ...tags, addon_site: "cooldown_target", addon_trigger: "UNIT_SPELLCAST_SUCCEEDED" })
    .map(([key, value]) => ({ key, value }));

  const data = { values: [{ stacktrace: { frames: [{ filename: "RaidTools.lua", lineNo: 100, lineno: null }] } }] };
  const entries = [{ type: "exception", data }];
  assert.equal(decodeScenario({ tags: list, contexts, entries, exception: null }), "cooldown_target");
  assert.equal(decodeScenario({ ...event, entries }), "insufficient");
  assert.equal(decodeScenario({ ...event, tags: [...list, ...list] }), "insufficient");
});

test("a new version, trigger, category, site or source file needs a new case", () => {
  for (const change of [{ addon_version: "0.14.12" }, { addon_version: "0.15.0" }, { addon_trigger: "OnClick" },
    { addon_category: "other" }, { addon_site: "../loot_target_guid" }]) {
    assert.equal(decodeScenario({ ...event, tags: { ...tags, ...change } }), "new");
  }

  const frames = [{ filename: "ClientAdapter.lua", lineno: 34 }, { filename: "UI.lua", lineno: 50 }];
  assert.equal(decodeScenario({ ...event, exception: { values: [{ stacktrace: { frames } }] } }), "new");
});

test("missing or malformed evidence cannot select a case", () => {
  for (const key of Object.keys(tags)) {
    for (const value of [undefined, false, "", ["loot_target_guid"]]) {
      assert.equal(decodeScenario({ ...event, tags: { ...tags, [key]: value } }), "insufficient");
    }
  }

  for (const input of [null, {}, { tags, contexts }, { tags, exception }, { ...event, tags: [null] },
    { ...event, contexts: { addon: { build: 1 } } }, { ...event, tags: { ...tags, addon_schema: "1" } }]) {
    assert.equal(decodeScenario(input), "insufficient");
  }
});

test("the CLI rejects oversized and invalid input without printing it", () => {
  for (const input of ["PRIVATE_SENTINEL", JSON.stringify({ ...event, message: "PRIVATE_SENTINEL".repeat(20000) })]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/qa-replay.ts", import.meta.url))], { input, encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_SENTINEL/u);
  }
});
