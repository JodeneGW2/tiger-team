import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { problems } from "./verdicts.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const coherence = join(here, "node_modules/@posthog/coherence/dist");

const trial = mkdtempSync(join(tmpdir(), "coherence-verdicts-"));

after(() => rmSync(trial, { recursive: true, force: true }));

function write(path, text) {
  mkdirSync(dirname(join(trial, path)), { recursive: true });
  writeFileSync(join(trial, path), text);
}

const qa = { name: "QA scope", form: "chokepoint", verdict: "pass", grade: "visibility-choked" };

const pass = name => ({ name, form: "totality oracle", verdict: "pass", mode: "batched", reason: `1 test under "${name}" passed in one invocation` });

const expected = ["apps/bot: Loot (totality oracle)", "apps/bot: QA scope (chokepoint)"];

const good = () => [{ project: "apps/bot", invariants: [pass("Loot")] }, { project: "apps/bot", invariants: [{ ...qa }] }];

test("a full passing report has no problems", () => {
  assert.deepEqual(problems(good(), expected), []);
});

test("a report that is not a project list fails", () => {
  for (const report of [undefined, {}, [{ project: "apps/bot" }]]) assert.deepEqual(problems(report, expected), ["Coherence did not return a project report. Run this check in a Git checkout."]);
});

test("a missing, unexpected or repeated rule fails, and so does an unsorted rule list", () => {
  const report = good();

  report[0].invariants = [pass("Sync"), pass("Sync")];

  assert.deepEqual(problems(report, [...expected].reverse()), [
    "Keep tools/coherence/rules.txt sorted, with each rule once.",
    "Missing rule: apps/bot: Loot (totality oracle)",
    "Unexpected rule: apps/bot: Sync (totality oracle)",
    "Duplicate rule: apps/bot: Sync (totality oracle) appears 2 times"
  ]);
});

test("the QA schema must stay private even when every rule passes", () => {
  const report = good();

  report[1].invariants[0].grade = "open";

  assert.deepEqual(problems(report, expected), ["QA scope failed. Keep qaSchema private to addon-diagnostics.ts."]);
});

test("Coherence proof: a failed, skipped, missing or repeated test title fails the check", () => {
  const env = { ...process.env, COHERENCE_TELEMETRY: "0", COHERENCE_NO_UPDATE_CHECK: "1", COHERENCE_NO_WARM_UP: "1", DO_NOT_TRACK: "1" };

  delete env.NODE_TEST_CONTEXT;

  const rules = [["Passes", "a test that passes"], ["Fails", "a test that fails"], ["Skips", "a test that is skipped"], ["Missing", "a test that nobody wrote"], ["Twice", "a test with a repeated title"]];

  write("coherence.config.json", JSON.stringify({ projects: ["empty", "proof"], telemetry: false }));
  write("empty/coherence.config.json", JSON.stringify({ telemetry: false }));
  write("proof/coherence.config.json", JSON.stringify({
    telemetry: false,
    testJson: ["node", "--test", `--test-reporter=${coherence}/enforcement/node-test-reporter.js`, "--test-reporter-destination={out}", "--test-name-pattern={filter}", "proof.test.mjs"]
  }));
  write("proof/Proof.spec.md", "# Proof\n\nEach rule names one test.\n\n## invariants\n" + rules.map(([name, via]) => `- ${name}: The test proves the rule.\n  over: one test\n  via: ${via}\n  because: Only a passing test is proof.\n  kinds: none\n`).join(""));
  write("proof/proof.test.mjs", [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'test("a test that passes", () => {});',
    'test("a test that fails", () => assert.fail("expected"));',
    'test.skip("a test that is skipped", () => {});',
    'test("a test with a repeated title", () => {});',
    'test("a test with a repeated title", () => {});'
  ].join("\n"));
  execFileSync("git", ["init", "-q"], { cwd: trial });

  const run = spawnSync(process.execPath, [`${coherence}/cli.js`, "run", "--no-server", "--fail-on-not-run", "--json"], { cwd: trial, env, encoding: "utf8" });

  assert.notEqual(run.status, 0, "Coherence passed a failed run");

  const found = problems(JSON.parse(run.stdout), rules.map(([name]) => `proof: ${name} (totality oracle)`).sort());

  assert.equal(found.length, 5, found.join("\n"));
  assert.match(found[0], /^proof: Fails \(totality oracle\): fail: 1 of 1 tests under "a test that fails" failed/u);
  assert.match(found[1], /^proof: Skips \(totality oracle\): not run: 1 of 1 tests under "a test that is skipped" were skipped/u);
  assert.match(found[2], /^proof: Missing \(totality oracle\): fail: no test ran under the name "a test that nobody wrote"/u);
  assert.match(found[3], /^proof: Twice \(totality oracle\): 2 tests under "a test with a repeated title" passed.*Give the rule one exact test title\.$/u);
  assert.match(found[4], /^QA scope failed/u);

  write("proof/Proof.spec.md", "# Proof\n\nA test.\n\n## invariants\n- Broken: Check.\n  protects: foo\n");

  const spec = spawnSync(process.execPath, [`${coherence}/cli.js`, "spec", "--check"], { cwd: join(trial, "proof"), env, encoding: "utf8" });

  assert.notEqual(spec.status, 0, "a malformed rule passed the spec check");
});

test("Lua runner: only the exact passing title in a passing suite counts, and each suite runs once per check", () => {
  const lua = (title, cache) => spawnSync("sh", [join(here, "lua-test.sh"), "example.lua", title], { cwd: trial, encoding: "utf8", env: { ...process.env, COHERENCE_LUA_CACHE: cache ?? "" } });

  write("example.lua", 'local f = io.open("runs", "a") f:write("x") f:close()\nprint("PASS ready check extended")\n');

  const partial = lua("ready check");

  assert.notEqual(partial.status, 0, "a partial title passed");
  assert.match(partial.stderr, /No passing test named ready check/u);
  assert.equal(lua("ready check extended").status, 0);

  const cache = mkdtempSync(join(trial, "cache-"));

  writeFileSync(join(trial, "runs"), "");
  assert.equal(lua("ready check extended", cache).status, 0);
  assert.notEqual(lua("ready check", cache).status, 0, "a partial title passed from the saved output");
  assert.equal(lua("ready check extended", cache).status, 0);
  assert.equal(readFileSync(join(trial, "runs"), "utf8"), "x", "the suite ran more than once in one check");

  appendFileSync(join(trial, "example.lua"), 'error("failed after the named test")\n');

  const failed = lua("ready check extended");

  assert.notEqual(failed.status, 0, "a failed suite passed");
  assert.match(failed.stderr, /failed after the named test/u);

  const saved = mkdtempSync(join(trial, "cache-"));

  assert.notEqual(lua("ready check extended", saved).status, 0, "a failed suite passed");
  assert.notEqual(lua("ready check extended", saved).status, 0, "a failed suite passed from the saved output");
});
