import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);

if (args.length === 0) {
  process.stderr.write("usage: run-filtered-node-test.mjs <node --test args...>\n");
  process.exit(2);
}

const counterSource = `
import { resolve } from "node:path";

export default async function* (source) {
  let passed = 0;
  let skipped = 0;
  let todo = 0;
  let sawSummary = false;

  for await (const event of source) {
    if (event.type === "test:summary") {
      sawSummary = true;
      continue;
    }

    if (event.type !== "test:pass") continue;
    const data = event.data;

    if (data.details?.type !== "test") continue;

    if (!data.entryFile && typeof data.file === "string" && resolve(data.name) === resolve(data.file)) continue;

    if (data.todo !== undefined && data.todo !== false) todo += 1;
    else if (data.skip !== undefined && data.skip !== false) skipped += 1;
    else passed += 1;
  }

  yield JSON.stringify({ passed, skipped, todo, sawSummary });
}
`.trim();

const counterUrl = `data:text/javascript;base64,${Buffer.from(counterSource, "utf8").toString("base64")}`;

const workDir = mkdtempSync(path.join(tmpdir(), "filtered-node-test-"));

const countPath = path.join(workDir, "count.json");

function runTests() {
  const run = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      `--test-reporter=${counterUrl}`,
      `--test-reporter-destination=${countPath}`,
      ...args,
    ],
    { stdio: "inherit" },
  );

  if (run.error) throw run.error;

  if (run.status !== 0) return run.status ?? 1;

  if (!existsSync(countPath)) {
    process.stderr.write("Filtered node --test run did not produce a test summary.\n");

    return 1;
  }

  const summary = JSON.parse(readFileSync(countPath, "utf8"));

  if (!summary.sawSummary || summary.passed < 1) {
    process.stderr.write(`Filtered node --test matched zero passing tests (passed=${summary.passed}, skipped=${summary.skipped}, todo=${summary.todo}).\n`);

    return 1;
  }

  return 0;
}

try {
  process.exitCode = runTests();
} finally {
  rmSync(workDir, { force: true, recursive: true });
}
