import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

type JsonLeaf = string | number | boolean | null;

type JsonEntry = JsonLeaf | readonly JsonEntry[] | { readonly [key: string]: JsonEntry };

export interface GardenCheckOutcome {
  readonly ok: boolean;
  readonly detail: string;
}

export interface GardenCheckResult extends GardenCheckOutcome {
  readonly id: string;
  readonly durationMs: number;
}

export interface GardenCheckSpec {
  readonly id: string;
  readonly run: (root: string) => GardenCheckOutcome;
}

export interface GardenReport {
  readonly ok: boolean;
  readonly results: readonly GardenCheckResult[];
  readonly totalMs: number;
}

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const BASELINE_PATH = "tools/oxlint/tiger/baseline.json";

const AGENT_TOOL_ACCESS_DOC = "docs/agent-tool-access.md";

const CAPABILITIES_SCRIPT = "tools/capabilities/capabilities.ts";

const INFRA_CONTRACT_SCRIPT = "tools/infra-contract/check.ts";

const ARCHITECTURE_SCRIPT = "tools/architecture/check.ts";

function isJsonRecord(value: JsonEntry | undefined): value is { readonly [key: string]: JsonEntry } {
  return value !== null && value !== undefined && Object.prototype.toString.call(value) === "[object Object]";
}

export function runCommandCheck(
  root: string,
  command: string,
  args: readonly string[],
): GardenCheckOutcome {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error !== undefined) {
    return {
      ok: false,
      detail: `${command} ${args.join(" ")} failed to start: ${result.error.message}`,
    };
  }

  const parts: string[] = [];
  const stdoutTrimmed = (result.stdout ?? "").trim();
  const stderrTrimmed = (result.stderr ?? "").trim();

  if (stdoutTrimmed.length > 0) parts.push(stdoutTrimmed);

  if (stderrTrimmed.length > 0) parts.push(stderrTrimmed);

  const combined = parts.join("\n");

  if (result.status !== 0) {
    return {
      ok: false,
      detail: combined.length > 0 ? combined : `${command} ${args.join(" ")} exited with status ${String(result.status)}`,
    };
  }

  const lines = combined.split("\n").filter((line) => line.trim().length > 0);

  return {
    ok: true,
    detail: lines.at(-1) ?? "ok",
  };
}

function checkInfraContract(root: string): GardenCheckOutcome {
  const types = runCommandCheck(root, "npm", ["run", "types", "--workspace", "@tiger/agent"]);

  if (!types.ok) {
    return {
      ok: false,
      detail: `Failed to generate agent Worker types before infra-contract check:\n${types.detail}`,
    };
  }

  return runCommandCheck(root, process.execPath, [join(root, INFRA_CONTRACT_SCRIPT)]);
}

export function checkZeroDebtBaseline(root: string): GardenCheckOutcome {
  const baselineFile = join(root, BASELINE_PATH);

  if (!existsSync(baselineFile)) {
    return {
      ok: false,
      detail: `Missing lint baseline at ${BASELINE_PATH}. Fix: restore ${BASELINE_PATH} with all rules at 0.`,
    };
  }

  let parsed: JsonEntry;

  try {
    parsed = JSON.parse(readFileSync(baselineFile, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      detail: `Invalid JSON in ${BASELINE_PATH} (${message}). Fix: repair ${BASELINE_PATH} with all rules at 0.`,
    };
  }

  if (!isJsonRecord(parsed) || parsed.version !== 1 || !isJsonRecord(parsed.rules)) {
    return {
      ok: false,
      detail: `Malformed ${BASELINE_PATH} (expected version 1 and rules object). Fix: restore the valid zero-debt baseline structure.`,
    };
  }

  const ruleEntries = Object.entries(parsed.rules);
  const violations: string[] = [];

  for (const [rule, fileMap] of ruleEntries) {
    if (!isJsonRecord(fileMap)) {
      violations.push(`${rule}: expected file map, got ${String(fileMap)}`);
      continue;
    }

    for (const [file, count] of Object.entries(fileMap)) {
      if (!Number.isInteger(count) || count !== 0) {
        violations.push(`${rule} -> ${file}: ${String(count)}`);
      }
    }
  }

  if (violations.length > 0) {
    const suffix = violations.length === 1 ? "entry" : "entries";

    return {
      ok: false,
      detail: [
        `Non-zero baseline debt in ${BASELINE_PATH} (${violations.length} ${suffix}):`,
        ...violations.map((item) => `  - ${item}`),
        `Fix: resolve the underlying lint violations and keep every rule in ${BASELINE_PATH} at 0.`,
      ].join("\n"),
    };
  }

  return {
    ok: true,
    detail: `baseline ok (${ruleEntries.length} rules at 0)`,
  };
}

export function checkAgentToolAccessFreshness(
  root: string,
  expectedOutput?: Buffer,
): GardenCheckOutcome {
  const docFile = join(root, AGENT_TOOL_ACCESS_DOC);

  if (!existsSync(docFile)) {
    return {
      ok: false,
      detail: `Missing ${AGENT_TOOL_ACCESS_DOC}. Fix: run \`node ${CAPABILITIES_SCRIPT} reference > ${AGENT_TOOL_ACCESS_DOC}\`.`,
    };
  }

  let generated: Buffer;

  if (expectedOutput !== undefined) {
    generated = expectedOutput;
  } else {
    const run = spawnSync(process.execPath, [join(root, CAPABILITIES_SCRIPT), "reference"], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
    });

    if (run.error !== undefined) {
      return {
        ok: false,
        detail: `Failed to run ${CAPABILITIES_SCRIPT} reference: ${run.error.message}`,
      };
    }

    if (run.status !== 0) {
      const stderrText = run.stderr.toString("utf8").trim();

      return {
        ok: false,
        detail: stderrText.length > 0
          ? stderrText
          : `${CAPABILITIES_SCRIPT} reference exited with status ${String(run.status)}`,
      };
    }

    generated = run.stdout;
  }

  const committed = readFileSync(docFile);

  if (Buffer.compare(committed, generated) !== 0) {
    return {
      ok: false,
      detail: `${AGENT_TOOL_ACCESS_DOC} is out of date. Fix: run \`node ${CAPABILITIES_SCRIPT} reference > ${AGENT_TOOL_ACCESS_DOC}\`.`,
    };
  }

  return {
    ok: true,
    detail: `${AGENT_TOOL_ACCESS_DOC} matches capabilities reference`,
  };
}

export const DEFAULT_GARDEN_CHECKS: readonly GardenCheckSpec[] = [
  {
    id: "check:docs",
    run: (root) => runCommandCheck(root, "npm", ["run", "check:docs"]),
  },
  {
    id: "check:resolved",
    run: (root) => runCommandCheck(root, "npm", ["run", "check:resolved"]),
  },
  {
    id: "infra-contract",
    run: checkInfraContract,
  },
  {
    id: "architecture",
    run: (root) => runCommandCheck(root, process.execPath, [join(root, ARCHITECTURE_SCRIPT)]),
  },
  {
    id: "baseline-zero-debt",
    run: checkZeroDebtBaseline,
  },
  {
    id: "agent-tool-access-freshness",
    run: (root) => checkAgentToolAccessFreshness(root),
  },
  {
    id: "public-hygiene",
    run: (root) => runCommandCheck(root, "npm", ["run", "check:public-hygiene"]),
  },
];

export function runGardenChecks(
  root: string = DEFAULT_ROOT,
  checks: readonly GardenCheckSpec[] = DEFAULT_GARDEN_CHECKS,
): GardenReport {
  const started = performance.now();
  const results: GardenCheckResult[] = [];

  for (const check of checks) {
    const checkStarted = performance.now();
    const outcome = check.run(root);
    const durationMs = Math.round(performance.now() - checkStarted);

    results.push({
      id: check.id,
      ok: outcome.ok,
      durationMs,
      detail: outcome.detail,
    });
  }

  const totalMs = Math.round(performance.now() - started);

  return {
    ok: results.every((item) => item.ok),
    results,
    totalMs,
  };
}

export function formatGardenReport(report: GardenReport): string {
  const lines: string[] = [];

  for (const item of report.results) {
    if (item.ok) {
      lines.push(`[PASS] ${item.id} (${item.durationMs}ms): ${item.detail}`);
    } else {
      lines.push(`[FAIL] ${item.id} (${item.durationMs}ms)`);

      for (const detailLine of item.detail.split("\n")) {
        lines.push(`  ${detailLine}`);
      }
    }
  }

  const passed = report.results.filter((item) => item.ok).length;
  const total = report.results.length;

  if (report.ok) {
    lines.push(`garden:check ok (${passed}/${total} checks passed in ${report.totalMs}ms)`);
  } else {
    lines.push(`garden:check failed (${total - passed}/${total} checks failed in ${report.totalMs}ms)`);
  }

  return `${lines.join("\n")}\n`;
}

export function runCli(
  root: string = DEFAULT_ROOT,
  checks: readonly GardenCheckSpec[] = DEFAULT_GARDEN_CHECKS,
): number {
  const report = runGardenChecks(root, checks);
  const output = formatGardenReport(report);

  if (report.ok) {
    process.stdout.write(output);

    return 0;
  }

  process.stderr.write(output);

  return 1;
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  process.exitCode = runCli();
}
