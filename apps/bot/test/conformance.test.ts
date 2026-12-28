import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as Schema from "effect/Schema";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const SPOCK_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "spock");

const REMINDER_CANCEL_SPEC = "spec/ReminderCancel.spock";

const RUNTIME_SOURCE_DIRS = [
  "apps/bot/src",
  "apps/agent/src",
  "apps/relay/src",
  "apps/site/src",
  "packages/capability/src",
  "packages/core/src",
  "packages/ui/src",
] as const;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".astro"]);

const FORBIDDEN_IMPORT_PATTERNS = [
  /\b(?:from|import)\s*["']((?:spock-cli|ratstack|@tiger\/conformance)(?:\/[^"']*)?|[^"']*tools\/conformance(?:\/[^"']*)?)["']/gu,
  /\b(?:import|require)\s*\(\s*["']((?:spock-cli|ratstack|@tiger\/conformance)(?:\/[^"']*)?|[^"']*tools\/conformance(?:\/[^"']*)?)["']\s*\)/gu,
] as const;

const outcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ok") }),
  Schema.Struct({ kind: Schema.Literal("invariant"), name: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("step_property"), name: Schema.String }),
]);

const reportSchema = Schema.Struct({
  version: Schema.Literal(1),
  spec: Schema.String,
  model: Schema.String,
  outcome: outcomeSchema,
  distinct: Schema.Natural,
  generated: Schema.Natural,
  depth: Schema.Natural,
  unchecked: Schema.Array(Schema.String),
  trace: Schema.Array(Schema.Struct({ action: Schema.NullOr(Schema.String) })),
  expected: Schema.String,
  expectation_matched: Schema.Boolean,
  passed: Schema.Boolean,
});

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(reportSchema));

type SpockReport = typeof reportSchema.Type;

const proveReportSchema = Schema.Struct({
  version: Schema.Literal(1),
  spec: Schema.String,
  model: Schema.String,
  outcome: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("proved") }),
    Schema.Struct({ kind: Schema.Literal("failed") }),
  ]),
  obligations: Schema.Natural,
  proved: Schema.Natural,
  failed: Schema.Natural,
  unknown: Schema.Natural,
  unchecked: Schema.Array(Schema.String),
  expected: Schema.String,
  expectation_matched: Schema.Boolean,
  passed: Schema.Boolean,
});

const decodeProveReport = Schema.decodeUnknownSync(Schema.fromJsonString(proveReportSchema));

interface ExpectedModel {
  readonly kind: "ok" | "invariant" | "step_property";
  readonly name?: string;
}

const EXPECTED_MODELS = new Map<string, ExpectedModel>([
  ["safe", { kind: "ok" }],
  ["no_owner_check", { kind: "invariant", name: "State::owner_only_cancel" }],
  ["no_open_check", { kind: "step_property", name: "State::closed_stays_closed" }],
  ["no_attempt_check_on_cancel", { kind: "invariant", name: "State::cancelled_never_posted" }],
  ["no_receipt_check_on_cancel", { kind: "invariant", name: "State::cancelled_never_posted" }],
  ["no_open_check_on_attempt", { kind: "invariant", name: "State::cancelled_never_posted" }],
  ["no_cancel_call_recorded", { kind: "invariant", name: "State::refused_is_truthful" }],
  ["no_confirm_read", { kind: "invariant", name: "State::refused_is_truthful" }],
  ["no_confirm_call_match", { kind: "invariant", name: "State::confirmed_is_truthful" }],
  ["no_confirm_owner_check", { kind: "invariant", name: "State::confirmed_is_truthful" }],
  ["no_single_reminder_per_call", { kind: "invariant", name: "State::one_call_at_most_one_reminder" }],
  ["lost_reply_coerced_to_refused", { kind: "invariant", name: "State::refused_is_truthful" }],
  ["failed_update_coerced_to_refused", { kind: "invariant", name: "State::refused_is_truthful" }],
  ["failed_update_coerced_to_confirmed", { kind: "invariant", name: "State::confirmed_is_truthful" }],
  ["witness_retry_after_loss", { kind: "invariant", name: "State::no_recovery_yet" }],
  ["witness_retry_after_failed_update", { kind: "invariant", name: "State::no_retry_after_fail_yet" }],
]);

const EXPECTED_SAFE_DISTINCT = 38941;

const EXPECTED_SAFE_DEPTH = 10;

const EXPECTED_SAFE_INVARIANTS = [
  "State::cancelled_never_posted",
  "State::confirmed_is_truthful",
  "State::one_call_at_most_one_reminder",
  "State::owner_only_cancel",
  "State::refused_is_truthful",
  "State::stored_matches_actual",
] as const;

const EXPECTED_SAFE_INDUCTIVE = [
  "State::cancelled_has_no_delivery",
  "State::cancelled_never_posted",
  "State::confirmed_is_truthful",
  "State::one_call_at_most_one_reminder",
  "State::owner_only_cancel",
  "State::pending_implies_update_missed",
  "State::refused_is_truthful",
  "State::stored_matches_actual",
] as const;

const EXPECTED_SAFE_STEP_PROPERTIES = [
  "State::closed_stays_closed",
] as const;

interface LoweredModelProperties {
  readonly invariants: string[];
  readonly inductive: string[];
  readonly stepProperties: string[];
}

function parseJsonReports<T>(raw: string, decode: (chunk: string) => T): T[] {
  const reports: T[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }

      continue;
    }

    if (ch === "\"") {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) start = index;
      depth += 1;
      continue;
    }

    if (ch === "}") {
      depth -= 1;
      assert.ok(depth >= 0, `unexpected closing brace at offset ${index}`);

      if (depth === 0) {
        const chunk = raw.slice(start, index + 1);
        reports.push(decode(chunk));
        start = -1;
      }

      continue;
    }

    if (depth === 0 && ch !== undefined && ch.trim() !== "") {
      assert.fail(`unexpected token outside JSON object at offset ${index}: ${ch}`);
    }
  }

  assert.equal(inString, false, "unterminated JSON string in Spock output");
  assert.equal(depth, 0, "unterminated JSON object in Spock output");

  return reports;
}

function readPropertyNames(lines: readonly string[], field: string, fnNames: readonly string[]): string[] {
  if (lines.includes(`        ${field}: [],`)) return [];

  const start = lines.indexOf(`        ${field}: [`);
  assert.ok(start !== -1, `missing ${field} section in Spock lowered IR`);

  const end = lines.indexOf("        ],", start + 1);
  assert.ok(end !== -1, `unterminated ${field} section in Spock lowered IR`);

  const names: string[] = [];

  for (let index = start + 1; index < end; index += 3) {
    assert.equal(lines[index], "            FnId(", `unexpected ${field} entry in Spock lowered IR`);
    const match = /^                (\d+),$/u.exec(lines[index + 1] ?? "");
    assert.ok(match?.[1] !== undefined, `unexpected FnId value in ${field}`);
    assert.equal(lines[index + 2], "            ),", `unterminated FnId entry in ${field}`);

    const fnName = fnNames[Number(match[1])];
    assert.ok(fnName !== undefined, `unknown FnId(${match[1]}) in ${field}`);
    names.push(fnName);
  }

  return names;
}

function readModelProperties(model: string): LoweredModelProperties {
  const ir = execFileSync(
    SPOCK_BIN,
    ["x", "ir", REMINDER_CANCEL_SPEC, "--model", model, "--no-cache"],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );

  const lines = ir.split(/\r?\n/u);
  const fnsStart = lines.indexOf("    fns: [");
  assert.ok(fnsStart !== -1, "missing fns section in Spock lowered IR");

  const fnsEnd = lines.indexOf("    ],", fnsStart + 1);
  assert.ok(fnsEnd !== -1, "unterminated fns section in Spock lowered IR");

  const fnNames: string[] = [];

  for (let index = fnsStart + 1; index < fnsEnd; index += 1) {
    if (lines[index] !== "        Function {") continue;

    const nameLine = lines[index + 1] ?? "";
    const match = /^            name: "([^"]+)",$/u.exec(nameLine);
    assert.ok(match?.[1] !== undefined, `unexpected Function header in Spock lowered IR: ${nameLine}`);
    fnNames.push(match[1]);
  }

  const modelStart = lines.indexOf("    model: Model {");
  assert.ok(modelStart !== -1, "missing model section in Spock lowered IR");

  const modelEnd = lines.indexOf("    },", modelStart + 1);
  assert.ok(modelEnd !== -1, "unterminated model section in Spock lowered IR");

  const modelLines = lines.slice(modelStart + 1, modelEnd);
  assert.ok(modelLines.includes(`        name: "${model}",`), `lowered IR model mismatch for ${model}`);

  return {
    invariants: readPropertyNames(modelLines, "invariants", fnNames),
    inductive: readPropertyNames(modelLines, "inductive", fnNames),
    stepProperties: readPropertyNames(modelLines, "step_properties", fnNames),
  };
}

function findForbiddenImports(source: string): string[] {
  return FORBIDDEN_IMPORT_PATTERNS.flatMap(pattern => Array.from(source.matchAll(pattern), match => match[1] ?? ""));
}

test("Spock explores ReminderCancel completely with matching expectations and zero unchecked claims", () => {
  const stdout = execFileSync(
    SPOCK_BIN,
    ["check", REMINDER_CANCEL_SPEC, "--exact", "--no-gpu", "--no-cache", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  const reports: SpockReport[] = parseJsonReports(stdout, decodeReport);
  const seen = new Set<string>();

  for (const report of reports) {
    assert.equal(report.spec, REMINDER_CANCEL_SPEC, report.model);
    assert.equal(seen.has(report.model), false, `duplicate report for ${report.model}`);
    seen.add(report.model);

    const expected = EXPECTED_MODELS.get(report.model);
    assert.ok(expected !== undefined, `unexpected Spock model: ${report.model}`);
    assert.equal(report.expectation_matched, true, `${report.model} expectation_matched`);
    assert.equal(report.passed, true, `${report.model} passed`);
    assert.ok(report.distinct > 0, `${report.model} explored at least one distinct state`);
    assert.deepEqual(report.unchecked, [], `${report.model} has no unchecked claims`);
    assert.equal(report.outcome.kind, expected.kind, `${report.model} outcome kind`);

    if (expected.kind === "ok") {
      assert.deepEqual(report.trace, [], `${report.model} has no counterexample trace`);

      if (report.model === "safe") {
        assert.equal(report.distinct, EXPECTED_SAFE_DISTINCT, `${report.model} distinct state count`);
        assert.equal(report.depth, EXPECTED_SAFE_DEPTH, `${report.model} exploration depth`);
      }

      const checked = readModelProperties(report.model);
      assert.deepEqual([...checked.invariants].sort(), EXPECTED_SAFE_INVARIANTS, `${report.model} invariants`);
      assert.deepEqual([...checked.inductive].sort(), EXPECTED_SAFE_INDUCTIVE, `${report.model} inductive invariants`);
      assert.deepEqual([...checked.stepProperties].sort(), EXPECTED_SAFE_STEP_PROPERTIES, `${report.model} step properties`);
    } else {
      assert.ok(report.outcome.kind !== "ok");
      assert.equal(report.outcome.name, expected.name, `${report.model} violated property name`);
      assert.ok(report.trace.length >= 2, `${report.model} produced a counterexample trace`);
    }
  }

  assert.deepEqual([...seen].sort(), [...EXPECTED_MODELS.keys()].sort(), "exact set of models checked");
});

test("Spock exits with code 12 on a weakened model when --ignore-expect is passed", () => {
  const result = spawnSync(
    SPOCK_BIN,
    ["check", REMINDER_CANCEL_SPEC, "--model", "no_owner_check", "--exact", "--no-gpu", "--no-cache", "--ignore-expect", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  assert.equal(result.error, undefined);
  assert.equal(result.status, 12, `expected invariant-violation exit 12, got ${String(result.status)}: ${result.stderr}`);

  const reports = parseJsonReports(result.stdout, decodeReport);
  assert.equal(reports.length, 1);

  const report = reports[0];
  assert.ok(report !== undefined);
  assert.equal(report.model, "no_owner_check");
  assert.deepEqual(report.outcome, { kind: "invariant", name: "State::owner_only_cancel" });
  assert.equal(report.expectation_matched, true);
  assert.equal(report.passed, false);
});

test("Spock proves ReminderCancel safe by induction with zero failed, unknown, or unchecked obligations", () => {
  const stdout = execFileSync(
    SPOCK_BIN,
    ["prove", REMINDER_CANCEL_SPEC, "--model", "safe", "--no-cache", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  const reports = parseJsonReports(stdout, decodeProveReport);
  assert.equal(reports.length, 1);

  const report = reports[0];
  assert.ok(report !== undefined);
  assert.equal(report.spec, REMINDER_CANCEL_SPEC);
  assert.equal(report.model, "safe");
  assert.deepEqual(report.outcome, { kind: "proved" });
  assert.ok(report.obligations > 0, "proof must discharge at least one obligation");
  assert.equal(report.proved, report.obligations);
  assert.equal(report.failed, 0);
  assert.equal(report.unknown, 0);
  assert.deepEqual(report.unchecked, []);
  assert.equal(report.expectation_matched, true);
  assert.equal(report.passed, true);

  const failed = spawnSync(
    SPOCK_BIN,
    ["prove", REMINDER_CANCEL_SPEC, "--model", "no_attempt_check_on_cancel", "--no-cache", "--triage-depth", "0", "--ignore-expect", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  assert.equal(failed.error, undefined);
  assert.equal(failed.status, 12, `expected failed inductive obligation exit 12, got ${String(failed.status)}: ${failed.stderr}`);

  const failedReports = parseJsonReports(failed.stdout, decodeProveReport);
  assert.equal(failedReports.length, 1);
  assert.deepEqual(failedReports[0]?.outcome, { kind: "failed" });
  assert.ok((failedReports[0]?.failed ?? 0) > 0);
  assert.equal(failedReports[0]?.passed, false);
});

test("Worker and shared runtime sources never import spock-cli, ratstack, or vendored conformance code", () => {
  assert.deepEqual(findForbiddenImports("import { pinActions } from \"spock-cli/pin-actions.mjs\";"), ["spock-cli/pin-actions.mjs"]);
  assert.deepEqual(findForbiddenImports("import(\"ratstack/conformance\");"), ["ratstack/conformance"]);
  assert.deepEqual(findForbiddenImports("const cli = require(\"spock-cli\");"), ["spock-cli"]);
  assert.deepEqual(findForbiddenImports("import \"ratstack\";"), ["ratstack"]);
  assert.deepEqual(findForbiddenImports("import { verifyAuthorityVectors } from \"../../../tools/conformance/src/conformance.ts\";"), ["../../../tools/conformance/src/conformance.ts"]);
  assert.deepEqual(findForbiddenImports("export * from \"../../../tools/conformance/src/verdict.ts\";"), ["../../../tools/conformance/src/verdict.ts"]);
  assert.deepEqual(findForbiddenImports("import(\"../tools/conformance/src/conformance.ts\");"), ["../tools/conformance/src/conformance.ts"]);
  assert.deepEqual(findForbiddenImports("import { x } from \"@tiger/conformance\";"), ["@tiger/conformance"]);
  assert.deepEqual(findForbiddenImports("import * as Effect from \"effect/Effect\";"), []);

  const violations: string[] = [];

  for (const relativeDir of RUNTIME_SOURCE_DIRS) {
    const files = readdirSync(path.join(REPO_ROOT, relativeDir), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)))
      .map(entry => path.join(entry.parentPath, entry.name));

    assert.ok(files.length > 0, `expected source files in ${relativeDir}`);

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const hits = findForbiddenImports(source);

      for (const pkg of hits) {
        violations.push(`${path.relative(REPO_ROOT, file)}: ${pkg}`);
      }
    }
  }

  assert.deepEqual(violations, [], "runtime sources must not import checker packages");
});
